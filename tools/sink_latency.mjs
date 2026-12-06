#!/usr/bin/env node
// Empirical end-to-end latency of the Akash -> Solana Sink bridge.
// Reads the newest Minted transfers from akashnet-2, derives each Solana status
// PDA, finds the mint transaction and compares block times.
// Usage: node sink_latency.mjs [--n 10] [--rpc https://rpc.akashnet.net:443]
import { setting } from "./env.mjs"; // first: loads .env
import { createHash } from "node:crypto";
import { fromBech32 } from "@cosmjs/encoding";
import { Comet38Client, HttpClient } from "@cosmjs/tendermint-rpc";
import { QueryClient } from "@cosmjs/stargate";
import { Connection, PublicKey } from "@solana/web3.js";
import {
  QueryTransfersRequest,
  QueryTransfersResponse,
  Sink_Status,
} from "@akashnetwork/chain-sdk/private-types/akash.v1";

const args = process.argv.slice(2);
const arg = (n, d) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : d; };
const N = Number(arg("--n", "10"));
const RPC = arg("--rpc", setting("AKASH_RPC"));
const SOLANA_RPC = arg("--solana", setting("SOLANA_RPC"));
const PROGRAM = new PublicKey(setting("SINK_PROGRAM_ID"));
const CHAIN_ID = setting("AKASH_CHAIN_ID");

const statusPda = (owner, height, sequence) => {
  const { data: ownerRaw, prefix } = fromBech32(owner, 1023);
  if (prefix !== "akash") throw new Error("bad owner prefix");
  const heightLe = Buffer.alloc(8);
  heightLe.writeBigUInt64LE(BigInt(height));
  const seqLe = Buffer.alloc(8);
  seqLe.writeBigUInt64LE(BigInt(sequence));
  const nonce = createHash("sha256").update(Buffer.from(ownerRaw)).digest();
  return PublicKey.findProgramAddressSync(
    [Buffer.from("transfer"), nonce, heightLe, seqLe],
    PROGRAM,
  )[0];
};

const comet = Comet38Client.create(new HttpClient(RPC, 15000));
const query = new QueryClient(comet);
const status = await comet.status();
if (status.nodeInfo.network !== CHAIN_ID) throw new Error("wrong chain");
const info = await comet.abciInfo();
const height = Math.min(status.syncInfo.latestBlockHeight, info.lastBlockHeight ?? 0);

// Newest transfers, newest first (history walk reversed).
const reply = await query.queryAbci(
  "/akash.sink.v1.Query/Transfers",
  QueryTransfersRequest.encode(
    QueryTransfersRequest.fromPartial({
      pagination: { limit: BigInt(60), reverse: true },
    }),
  ).finish(),
  height,
);
const page = QueryTransfersResponse.decode(reply.value);
const minted = page.transfers
  .filter(t => t.status === Sink_Status.STATUS_MINTED)
  .slice(0, N);

console.log(`height=${height} returned=${page.transfers.length} minted=${minted.length}`);

const sol = new Connection(SOLANA_RPC, "confirmed");
const blockTimeCache = new Map();
const akashBlockTime = async h => {
  if (!blockTimeCache.has(h)) {
    const b = await comet.block(Number(h));
    blockTimeCache.set(h, Math.floor(b.block.header.time.getTime() / 1000));
  }
  return blockTimeCache.get(h);
};

const rows = [];
for (const t of minted) {
  const id = `${t.id.owner}/${t.id.height}/${t.id.sequence}`;
  const pda = statusPda(t.id.owner, t.id.height, t.id.sequence);
  let solTime = null, sig = null, err = null;
  try {
    const sigs = await sol.getSignaturesForAddress(pda, { limit: 5 });
    if (sigs.length) {
      const withTime = sigs.find(s => s.blockTime != null);
      if (withTime) {
        solTime = withTime.blockTime;
        sig = withTime.signature;
      }
    }
  } catch (e) { err = String(e).slice(0, 100); }
  const akTime = await akashBlockTime(t.id.height);
  const latency = solTime != null ? solTime - akTime : null;
  const amount = t.data?.amount?.amount;
  rows.push({ id, amountUakt: amount, akTime, solTime, latencySec: latency, sig, err });
  console.log(JSON.stringify(rows.at(-1)));
}

const lat = rows.filter(r => r.latencySec != null).map(r => r.latencySec).sort((a, b) => a - b);
if (lat.length) {
  const sum = lat.reduce((a, b) => a + b, 0);
  console.log("\n== latency summary (seconds) ==");
  console.log(`n=${lat.length} min=${lat[0]} median=${lat[Math.floor(lat.length / 2)]} mean=${(sum / lat.length).toFixed(1)} max=${lat.at(-1)}`);
}
comet.disconnect();
