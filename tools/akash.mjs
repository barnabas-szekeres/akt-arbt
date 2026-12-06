// Akash side of the arbitrage cycle: x/sink state, wallet queries, and the MsgSink deposit.
//
// Deposit rule: the akash CLI is used only to build and sign (offline, with a fixed account
// sequence and a timeout height, through stdin/stdout so no signed transaction ever touches
// the disk). The bot computes the tx hash itself, the caller persists it, and only then are
// the bytes broadcast through the RPC client. Whether the deposit happened is decided by
// looking the hash up on chain, never by the broadcast call's return value.

import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { fromHex } from "@cosmjs/encoding";
import { Comet38Client, HttpClient } from "@cosmjs/tendermint-rpc";
import { QueryClient, StargateClient } from "@cosmjs/stargate";
import {
  Hold,
  QueryAccountRequest,
  QueryAccountResponse,
  QueryStateResponse,
  QueryTransferRequest,
  QueryTransferResponse,
  Sink_QueryParamsResponse,
  Sink_Status,
} from "@akashnetwork/chain-sdk/private-types/akash.v1";
import { parseTransferCreatedEvent, txHashFromBase64 } from "./sink_layout.mjs";

export const DEPOSIT_GAS = "200000"; // measured MsgSink usage on mainnet: 119k-136k
export const DEPOSIT_GAS_PRICE = "0.05uakt";

const enumName = (enumObj, value, fallback) => (typeof enumObj?.[value] === "string" ? enumObj[value] : fallback);

export function createAkashClient({ rpc, rest, bin, keyName, keyringBackend, chainId, home = null, fetchImpl = fetch }) {
  if (!chainId) throw new Error("createAkashClient: chainId is required");
  let comet = null;
  let stargate = null;
  let query = null;

  function clients() {
    if (!comet) {
      comet = Comet38Client.create(new HttpClient(rpc, 15_000));
      stargate = StargateClient.create(comet);
      query = new QueryClient(comet);
    }
    return { comet, stargate, query };
  }

  function cli(args, input = undefined) {
    if (!existsSync(bin)) {
      throw new Error(`Akash CLI not found at ${bin}. See README section 4.1 for how to install it.`);
    }
    const full = home ? [...args, "--home", home] : args;
    try {
      return execFileSync(bin, full, { encoding: "utf8", input, timeout: 30_000, stdio: ["pipe", "pipe", "pipe"] });
    } catch (e) {
      const detail = String(e.stderr || e.message).trim().split("\n").slice(-3).join(" ");
      throw new Error(`akash ${args.slice(0, 3).join(" ")} failed: ${detail}`);
    }
  }

  async function restJson(path, init = {}) {
    const res = await fetchImpl(`${rest}${path}`, { ...init, signal: AbortSignal.timeout(12_000) });
    return { status: res.status, json: await res.json().catch(() => null) };
  }

  const client = {
    getKeyAddress() {
      const out = cli(["keys", "show", keyName, "--keyring-backend", keyringBackend, "-a"]).trim();
      if (!out.startsWith("akash1")) throw new Error(`Invalid Akash address for key ${keyName}: ${out}`);
      return out;
    },

    async getHeight() {
      return clients().stargate.getHeight();
    },

    async getBalanceUakt(address) {
      const coin = await clients().stargate.getBalance(address, "uakt");
      return BigInt(coin.amount);
    },

    /** { accountNumber: bigint, sequence: number } */
    async getAccount(address) {
      return clients().stargate.getSequence(address);
    },

    /** x/sink params, epoch quotas and the wallet balance, all read from the same node and height. */
    async getSinkAndWalletState(owner) {
      const { comet: c, query: q, stargate: s } = clients();
      const status = await c.status();
      if (status.nodeInfo.network !== chainId) {
        throw new Error(`Akash RPC ${rpc} serves chain "${status.nodeInfo.network}", expected "${chainId}"`);
      }
      if (status.syncInfo.catchingUp) throw new Error("Akash RPC node is catching up");
      const height = status.syncInfo.latestBlockHeight;

      const [stateReply, paramsReply, acctReply, balance] = await Promise.all([
        q.queryAbci("/akash.sink.v1.Query/State", new Uint8Array()),
        q.queryAbci("/akash.sink.v1.Query/Params", new Uint8Array()),
        q.queryAbci("/akash.sink.v1.Query/Account", QueryAccountRequest.encode({ owner }).finish()),
        s.getBalance(owner, "uakt"),
      ]);
      const state = QueryStateResponse.decode(stateReply.value);
      const { params } = Sink_QueryParamsResponse.decode(paramsReply.value);
      const acct = QueryAccountResponse.decode(acctReply.value);

      const coin = (c2) => BigInt(c2?.amount ?? "0");
      const epoch = state.epoch;
      // Usage counters only count if they belong to the current epoch.
      const acctSent = acct.usage && acct.usage.lastEpoch === epoch ? coin(acct.usage.epochSent) : 0n;
      const globalSent = state.sendUsage && state.sendUsage.epoch === epoch ? coin(state.sendUsage.amount) : 0n;
      const maxPerTx = coin(params.maxAmountPerTransfer);
      const maxPerAcct = coin(params.maxEpochAmountPerAccount);
      const maxGlobal = coin(params.maxTransferAmountPerEpoch);
      const walletUakt = BigInt(balance.amount);

      return {
        height,
        owner,
        walletUakt,
        enabled: Boolean(params.enabled),
        refundsEnabled: Boolean(params.refundsEnabled),
        epoch: epoch.toString(),
        minPerTxUakt: coin(params.minAmountPerTransfer),
        maxPerTxUakt: maxPerTx,
        acctRemainingUakt: maxPerAcct > 0n ? maxPerAcct - acctSent : maxPerTx,
        globalRemainingUakt: maxGlobal - globalSent,
      };
    },

    /**
     * Build and sign MsgSink offline. Returns the broadcast-ready bytes and their hash.
     * Nothing is sent and nothing is written to disk.
     */
    signDeposit({ dest, amountUakt, accountNumber, sequence, timeoutHeight }) {
      const coinArg = `${BigInt(amountUakt).toString()}uakt`;
      const key = ["--from", keyName, "--keyring-backend", keyringBackend, "--chain-id", chainId];
      // Same invocation the bot has always used to build the message; the unsigned document
      // carries no sequence, so nothing here depends on chain state.
      const unsigned = cli([
        "tx", "sink", "deposit", dest, coinArg,
        ...key,
        "--node", rpc,
        "--gas", DEPOSIT_GAS,
        "--gas-prices", DEPOSIT_GAS_PRICE,
        "--timeout-height", String(timeoutHeight),
        "--generate-only",
        "-o", "json",
      ]);
      // Signing is offline with the sequence we were given, so a re-sign after an expiry
      // reuses the same sequence and two deposits can never both land.
      const signer = [...key, "--offline", "--account-number", String(accountNumber), "--sequence", String(sequence)];

      // Check what the CLI built before putting a signature on it.
      const tx = JSON.parse(unsigned);
      const msgs = tx.body?.messages ?? [];
      const msg = msgs[0];
      if (msgs.length !== 1 || msg?.["@type"] !== "/akash.sink.v1.MsgSink") {
        throw new Error(`Unexpected deposit transaction body: ${JSON.stringify(msgs).slice(0, 200)}`);
      }
      if (msg.dest !== dest || msg.amount?.denom !== "uakt" || msg.amount?.amount !== BigInt(amountUakt).toString()) {
        throw new Error(`Deposit message does not match the request: ${JSON.stringify(msg)}`);
      }
      if (String(tx.body.timeout_height) !== String(timeoutHeight)) {
        throw new Error(`Deposit timeout height is ${tx.body.timeout_height}, expected ${timeoutHeight}`);
      }

      const signed = cli(["tx", "sign", "-", ...signer, "--sign-mode", "direct", "-o", "json"], unsigned);
      const txBytesB64 = cli(["tx", "encode", "-"], signed).trim();
      if (!/^[A-Za-z0-9+/]+=*$/.test(txBytesB64)) throw new Error("akash tx encode did not return base64");
      return { txBytesB64, txHash: txHashFromBase64(txBytesB64), unsignedTx: tx };
    },

    /** Dry-run check of signed bytes against the REST simulate endpoint. */
    async simulate(txBytesB64) {
      const { status, json } = await restJson("/cosmos/tx/v1beta1/simulate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tx_bytes: txBytesB64 }),
      });
      return { httpStatus: status, gasUsed: json?.gas_info?.gas_used ?? null, error: json?.message ?? null };
    },

    /** CheckTx result only; advisory. Code 19 means the tx is already in the mempool. */
    async broadcast(txBytesB64) {
      const res = await clients().comet.broadcastTxSync({ tx: Buffer.from(txBytesB64, "base64") });
      return { code: res.code, log: res.log ?? "" };
    },

    /**
     * Look a tx up by hash: RPC first, REST as a second opinion.
     * Returns null when neither knows it, else { height, code, rawLog, sinkId, transfer }.
     */
    async findTx(txHash) {
      let found = null;
      try {
        const r = await clients().comet.tx({ hash: fromHex(txHash) });
        found = { height: r.height, code: r.result.code, rawLog: r.result.log ?? "", events: r.result.events };
      } catch (e) {
        if (!/not found/i.test(String(e.message))) throw e;
      }
      if (!found) {
        const { status, json } = await restJson(`/cosmos/tx/v1beta1/txs/${txHash}`);
        const resp = json?.tx_response;
        if (status === 200 && resp?.txhash) {
          found = { height: Number(resp.height), code: Number(resp.code ?? 0), rawLog: resp.raw_log ?? "", events: resp.events ?? [] };
        } else if (status !== 404 && status !== 400 && status !== 500) {
          throw new Error(`REST tx lookup returned HTTP ${status}`);
        }
      }
      if (!found) return null;
      const created = found.code === 0 ? parseTransferCreatedEvent(found.events) : null;
      return {
        height: found.height,
        code: found.code,
        rawLog: found.rawLog,
        sinkId: created?.sinkId ?? null,
        transfer: created ? { recipient: created.recipient, amountUakt: created.amountUakt } : null,
      };
    },

    /** Akash-side record of a transfer: status, hold, destination and amount. Null if unknown. */
    async getTransferState(sinkId) {
      const reply = await clients().query.queryAbci(
        "/akash.sink.v1.Query/Transfer",
        QueryTransferRequest.encode({
          id: { owner: sinkId.owner, height: BigInt(sinkId.height), sequence: BigInt(sinkId.sequence) },
        }).finish(),
      );
      const t = QueryTransferResponse.decode(reply.value).transfer;
      if (!t) return null;
      return {
        status: enumName(Sink_Status, t.status, `STATUS_${t.status}`),
        hold: enumName(Hold, t.settlement?.hold ?? 0, `HOLD_${t.settlement?.hold}`),
        dest: t.data?.dest ?? null,
        amountUakt: t.data?.amount?.amount ?? null,
      };
    },

    close() {
      if (comet) comet.disconnect();
      comet = null;
      stargate = null;
      query = null;
    },
  };
  return client;
}
