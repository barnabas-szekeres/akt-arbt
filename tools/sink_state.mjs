#!/usr/bin/env node
// Live Akash Sink state reader — read-only ABCI queries against akashnet-2.
// Usage: node sink_state.mjs [rpc-url]
import { setting } from "./env.mjs"; // first: loads .env
import { Comet38Client, HttpClient } from "@cosmjs/tendermint-rpc";
import { QueryClient } from "@cosmjs/stargate";
import {
  QueryReportersRequest,
  QueryStateResponse,
  QueryReportersResponse,
  Sink_QueryParamsResponse,
} from "@akashnetwork/chain-sdk/private-types/akash.v1";

const url = process.argv[2] ?? setting("AKASH_RPC");
const CHAIN_ID = setting("AKASH_CHAIN_ID");

function plain(v) {
  if (v === null || v === undefined) return v;
  if (typeof v === "bigint") return v.toString();
  if (Array.isArray(v)) return v.map(plain);
  if (v instanceof Uint8Array) return Buffer.from(v).toString("base64");
  if (typeof v === "object") {
    const out = {};
    for (const [k, val] of Object.entries(v)) {
      if (typeof val === "function") continue;
      out[k] = plain(val);
    }
    return out;
  }
  return v;
}

function coin(c) {
  if (!c) return null;
  return { denom: c.denom, amount: String(c.amount) };
}

const client = Comet38Client.create(new HttpClient(url, 15000));
const query = new QueryClient(client);

const status = await client.status();
if (status.nodeInfo.network !== CHAIN_ID) throw new Error("wrong chain: " + status.nodeInfo.network);
const info = await client.abciInfo();
const height = Math.min(status.syncInfo.latestBlockHeight, info.lastBlockHeight ?? 0);

const [stateReply, paramsReply, reportersReply] = await Promise.all([
  query.queryAbci("/akash.sink.v1.Query/State", new Uint8Array(), height),
  query.queryAbci("/akash.sink.v1.Query/Params", new Uint8Array(), height),
  query.queryAbci(
    "/akash.sink.v1.Query/Reporters",
    QueryReportersRequest.encode({ version: 0n }).finish(),
    height,
  ),
]);

const state = QueryStateResponse.decode(stateReply.value);
const { params } = Sink_QueryParamsResponse.decode(paramsReply.value);
const { reporters } = QueryReportersResponse.decode(reportersReply.value);

const report = {
  queriedAt: new Date().toISOString(),
  height,
  params: {
    enabled: params.enabled,
    refundsEnabled: params.refundsEnabled,
    minAmountPerTransfer: coin(params.minAmountPerTransfer),
    maxAmountPerTransfer: coin(params.maxAmountPerTransfer),
    maxEpochAmountPerAccount: coin(params.maxEpochAmountPerAccount),
    maxTransferAmountPerEpoch: coin(params.maxTransferAmountPerEpoch),
    maxEpochRefund: coin(params.maxEpochRefund),
    reporterChallengePeriod: String(params.reporterChallengePeriod ?? ""),
    allowedDestinationVaults: params.allowedDestinationVaults ?? [],
    reporters: params.reporters ?? [],
    reportersThreshold: plain(params.reportersThreshold),
  },
  state: {
    epoch: String(state.epoch ?? ""),
    totals: plain(state.totals ?? {}),
    sendUsage: plain(state.sendUsage ?? {}),
    refundUsage: plain(state.refundUsage ?? {}),
    refundHead: state.refundHead ? plain(state.refundHead) : null,
  },
  policy: reporters.length ? plain(reporters[0]) : null,
};

console.log(JSON.stringify(report, null, 2));
client.disconnect();
