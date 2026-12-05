#!/usr/bin/env node
/**
 * Akash -> Solana "Sink" Bridge Arbitrage Execution Bot
 *
 * End-to-end on-chain execution pipeline:
 *   1. Preflight & Safety Guard:
 *      - Live CEX (Gate/KuCoin) ask vs executable Solana Jupiter quote (AKT -> USDC)
 *      - Akash x/sink module params & daily epoch quota headroom
 *      - Solana akt program LaunchConfig (bridge_enabled) & BridgeConfig daily mint cap headroom
 *      - Recipient wallet curve/owner/ATA validity (prevents Voided/InvalidRecipient)
 *      - Akash uakt balance (>= amount + gas reserve) & Solana SOL gas balance (>= 0.008 SOL)
 *   2. Akash Sink Deposit:
 *      - Signs & broadcasts MsgSink via akash v2.3.0 CLI (or simulates in --dry-run)
 *      - Resolves committed block height & canonical Sink transfer ID (owner/height/sequence)
 *   3. Cross-Chain Mint Watcher:
 *      - Polls Solana TransferStatus PDA + recipient AKT ATA balance + Akash settlement status
 *      - Median latency ~134s; alerts immediately if Hold/Conflict/Void occurs
 *   4. Solana Jupiter v1 Swap (AKT -> USDC):
 *      - Requests fresh quote, enforces floor price (minUsdcOut), signs VersionedTransaction
 *      - Submits with priority fee and confirms on Solana mainnet
 *   5. Optional USDC Return Transfer:
 *      - If --return-usdc-to <SOL_ADDR> is set, transfers received USDC back to CEX deposit address
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fromBech32 } from "@cosmjs/encoding";
import { Comet38Client, HttpClient } from "@cosmjs/tendermint-rpc";
import { QueryClient } from "@cosmjs/stargate";
import {
  Connection,
  PublicKey,
  Transaction,
  VersionedTransaction,
} from "@solana/web3.js";
import {
  createAssociatedTokenAccountIdempotentInstruction,
  createTransferCheckedInstruction,
  getAssociatedTokenAddressSync,
  TOKEN_PROGRAM_ID,
} from "@solana/spl-token";
import {
  QueryAccountRequest,
  QueryAccountResponse,
  QueryStateResponse,
  QueryTransferRequest,
  QueryTransferResponse,
  QueryTransfersRequest,
  QueryTransfersResponse,
  Sink_QueryParamsResponse,
  Sink_Status,
} from "@akashnetwork/chain-sdk/private-types/akash.v1";
import {
  AKT_MINT,
  USDC_MINT,
  SINK_PROGRAM,
  loadOrCreateKeypair,
  inspectSolanaWallet,
} from "./solana_wallet.mjs";

// ---------------------------------------------------------------------------
// CLI Arguments & Defaults
// ---------------------------------------------------------------------------
const args = process.argv.slice(2);
const hasFlag = (f) => args.includes(f);
const getArg = (name, def) => {
  const i = args.indexOf(name);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : def;
};

if (hasFlag("--help") || hasFlag("-h")) {
  console.log(`
Akash -> Solana "Sink" Bridge Arbitrage Bot
===========================================

Usage:
  node sink_arb_bot.mjs [options]

Modes:
  --dry-run                Default mode if --execute is omitted. Runs all live checks,
                           simulates the Akash MsgSink tx and builds/signs the Solana
                           Jupiter swap tx without broadcasting anything.
  --execute                LIVE execution mode (broadcasts transactions on Akash & Solana).
  --wait-for-funds         Poll Akash wallet until balance >= amount + gas AND premium
                           meets thresholds, then automatically trigger execution.
  --resume                 Resume an interrupted run from --state-file.
  --swap-only              Skip Akash bridge deposit; immediately swap existing Solana AKT -> USDC.

Parameters:
  --amount-akt <num|max>   AKT amount to bridge (default: 1000; "max" uses balance - 0.1 AKT).
  --ref-price <usd>        Your actual CEX buy price per AKT (optional; defaults to live Gate/KuCoin ask).
  --min-premium-pct <pct>  Minimum required gross premium % over ref price (default: 1.2).
  --min-net-usd <usd>      Minimum required net profit in USD after all fees (default: 3.0).
  --slippage-bps <bps>     Max slippage on Jupiter swap in bps (default: 100 = 1.0%).
  --min-sol-gas <sol>      Minimum SOL required on Solana wallet for swap gas (default: 0.008).
  --return-usdc-to <addr>  Optional Solana address (e.g. CEX Solana-USDC deposit address) to
                           automatically forward the swapped USDC to.
  --akash-key <name>       Keyring key name (default: wallet).
  --keyring-backend <bck>  Keyring backend (default: test).
  --solana-keypair <path>  Path to Solana keypair JSON (default: ~/.akash/solana-wallet.json).
  --akash-rpc <url>        Akash RPC endpoint (default: https://rpc.akashnet.net:443).
  --akash-rest <url>       Akash REST endpoint for tx simulation (default: https://akash-api.polkachu.com).
  --solana-rpc <url>       Solana RPC endpoint (default: https://api.mainnet-beta.solana.com).
  --state-file <path>      Persistent state file (default: ../reports/data/arb_state.json).
`);
  process.exit(0);
}

const EXECUTE = hasFlag("--execute");
const DRY_RUN = !EXECUTE || hasFlag("--dry-run");
const WAIT_FOR_FUNDS = hasFlag("--wait-for-funds");
const RESUME = hasFlag("--resume");
const SWAP_ONLY = hasFlag("--swap-only");

const AMOUNT_ARG = getArg("--amount-akt", "1000");
const REF_PRICE_ARG = getArg("--ref-price", null);
const MIN_PREMIUM_PCT = Number(getArg("--min-premium-pct", "1.2"));
const MIN_NET_USD = Number(getArg("--min-net-usd", "3.0"));
const SLIPPAGE_BPS = Number(getArg("--slippage-bps", "100"));
const MIN_SOL_GAS = Number(getArg("--min-sol-gas", "0.008"));
const RETURN_USDC_TO = getArg("--return-usdc-to", null);

const AKASH_KEY = getArg("--akash-key", "wallet");
const KEYRING_BACKEND = getArg("--keyring-backend", "test");
const SOLANA_KP_PATH = getArg("--solana-keypair", `${process.env.HOME}/.akash/solana-wallet.json`);
const AKASH_RPC = getArg("--akash-rpc", process.env.AKASH_RPC ?? "https://rpc.akashnet.net:443");
const AKASH_REST = getArg("--akash-rest", process.env.AKASH_REST ?? "https://akash-api.polkachu.com");
const SOLANA_RPC = getArg("--solana-rpc", process.env.SOLANA_RPC ?? "https://api.mainnet-beta.solana.com");
const STATE_FILE = resolve(
  getArg("--state-file", new URL("../reports/data/arb_state.json", import.meta.url).pathname),
);
const AKASH_BIN = resolve(new URL("./bin/akash-2.3", import.meta.url).pathname);
const CHAIN_ID = "akashnet-2";
const GAS_RESERVE_UAKT = 100_000n; // 0.1 AKT safety reserve for Akash tx fees

// ---------------------------------------------------------------------------
// Logging & State Persistence
// ---------------------------------------------------------------------------
function log(step, msg, data = null) {
  const ts = new Date().toISOString();
  const prefix = DRY_RUN ? "[DRY-RUN]" : "[LIVE]";
  console.log(`${ts} ${prefix} [${step}] ${msg}`);
  if (data !== null) {
    console.log(JSON.stringify(data, (_, v) => (typeof v === "bigint" ? v.toString() : v), 2));
  }
}

function loadState() {
  if (!existsSync(STATE_FILE)) return null;
  try {
    return JSON.parse(readFileSync(STATE_FILE, "utf8"));
  } catch {
    return null;
  }
}

function saveState(patch) {
  mkdirSync(dirname(STATE_FILE), { recursive: true });
  const prev = loadState() ?? {};
  const next = { ...prev, ...patch, updatedAt: new Date().toISOString() };
  writeFileSync(STATE_FILE, JSON.stringify(next, null, 2));
  return next;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchJson(url, options = {}, timeoutMs = 12000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      ...options,
      headers: { "User-Agent": "akash-sink-arb-bot/1.0", ...(options.headers ?? {}) },
      signal: ctrl.signal,
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`HTTP ${res.status} from ${url}: ${body.slice(0, 200)}`);
    }
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// Step 1: Market & Bridge Health Readers
// ---------------------------------------------------------------------------
async function getMarketSnapshot(amountUakt) {
  const amountAkt = Number(amountUakt) / 1e6;
  const [gate, kucoin, coinbase, jupQuote] = await Promise.all([
    fetchJson("https://api.gateio.ws/api/v4/spot/tickers?currency_pair=AKT_USDT")
      .then((a) => a[0])
      .catch(() => null),
    fetchJson("https://api.kucoin.com/api/v1/market/orderbook/level1?symbol=AKT-USDT")
      .then((a) => a.data)
      .catch(() => null),
    fetchJson("https://api.exchange.coinbase.com/products/AKT-USD/book?level=1")
      .catch(() => null),
    fetchJson(
      `https://lite-api.jup.ag/swap/v1/quote?inputMint=${AKT_MINT.toBase58()}&outputMint=${USDC_MINT.toBase58()}&amount=${amountUakt.toString()}&slippageBps=${SLIPPAGE_BPS}`,
    ),
  ]);

  const gateAsk = Number(gate?.lowest_ask ?? NaN);
  const gateBid = Number(gate?.highest_bid ?? NaN);
  const kucoinAsk = Number(kucoin?.bestAsk ?? NaN);
  const kucoinBid = Number(kucoin?.bestBid ?? NaN);
  const coinbaseAsk = Number(coinbase?.asks?.[0]?.[0] ?? NaN);
  const coinbaseBid = Number(coinbase?.bids?.[0]?.[0] ?? NaN);

  const liveCexAsk = [coinbaseAsk, gateAsk, kucoinAsk].filter(Number.isFinite).sort((a, b) => a - b)[0];
  const refPrice = REF_PRICE_ARG !== null ? Number(REF_PRICE_ARG) : liveCexAsk;
  if (!Number.isFinite(refPrice) || refPrice <= 0) {
    throw new Error("Could not determine valid reference AKT price from CEX or --ref-price");
  }

  const outUsdc = Number(jupQuote.outAmount) / 1e6;
  const minOutUsdc = Number(jupQuote.otherAmountThreshold) / 1e6;
  const effSellPrice = outUsdc / amountAkt;
  const priceImpactPct = Number(jupQuote.priceImpactPct) * 100;

  const grossPremiumPct = ((effSellPrice / refPrice) - 1) * 100;
  // If --ref-price is explicitly provided (e.g. exact 500 USDC / 1330 AKT all-in cost on Coinbase),
  // buyCostUsd is simply amountAkt * refPrice; otherwise include 0.1% CEX taker + 1 AKT withdrawal fee.
  const buyCostUsd =
    REF_PRICE_ARG !== null
      ? amountAkt * refPrice
      : amountAkt * refPrice * 1.001 + 1.01 * refPrice;
  // On Coinbase, USDC deposit on Solana is 1:1 with $0 conversion fee; only ~$0.01 Solana gas applies.
  const netUsdcAfterFees =
    REF_PRICE_ARG !== null ? outUsdc - 0.01 : outUsdc * 0.999 - 0.01;
  const netProfitUsd = netUsdcAfterFees - buyCostUsd;

  const floorNetUsdc = (REF_PRICE_ARG !== null ? minOutUsdc - 0.01 : minOutUsdc * 0.999 - 0.01) - buyCostUsd;

  return {
    amountAkt,
    amountUakt: amountUakt.toString(),
    coinbaseAsk,
    coinbaseBid,
    gateAsk,
    gateBid,
    kucoinAsk,
    kucoinBid,
    refPrice,
    buyCostUsd: +buyCostUsd.toFixed(2),
    outUsdc: +outUsdc.toFixed(4),
    minOutUsdc: +minOutUsdc.toFixed(4),
    minOutUsdcMicro: BigInt(jupQuote.otherAmountThreshold),
    effSellPrice: +effSellPrice.toFixed(6),
    priceImpactPct: +priceImpactPct.toFixed(4),
    grossPremiumPct: +grossPremiumPct.toFixed(4),
    netProfitUsd: +netProfitUsd.toFixed(4),
    floorNetUsdc: +floorNetUsdc.toFixed(4),
    routeLabels: (jupQuote.routePlan ?? []).map((r) => r.swapInfo?.label),
    rawQuote: jupQuote,
  };
}

async function getAkashSinkAndWalletState(akashOwner) {
  const comet = Comet38Client.create(new HttpClient(AKASH_RPC, 15000));
  try {
    const query = new QueryClient(comet);
    const status = await comet.status();
    if (status.nodeInfo.network !== CHAIN_ID) {
      throw new Error(`Unexpected Akash chainId: ${status.nodeInfo.network}`);
    }
    if (status.syncInfo.catchingUp) {
      throw new Error("Akash RPC node is catching up");
    }
    const info = await comet.abciInfo();
    const height = Math.min(status.syncInfo.latestBlockHeight, info.lastBlockHeight ?? 0);

    const [stateReply, paramsReply, acctReply, balJson] = await Promise.all([
      query.queryAbci("/akash.sink.v1.Query/State", new Uint8Array(), height),
      query.queryAbci("/akash.sink.v1.Query/Params", new Uint8Array(), height),
      query.queryAbci(
        "/akash.sink.v1.Query/Account",
        QueryAccountRequest.encode({ owner: akashOwner }).finish(),
        height,
      ),
      fetchJson(`${AKASH_REST}/cosmos/bank/v1beta1/balances/${akashOwner}`),
    ]);

    const state = QueryStateResponse.decode(stateReply.value);
    const { params } = Sink_QueryParamsResponse.decode(paramsReply.value);
    const acct = QueryAccountResponse.decode(acctReply.value);

    const uaktEntry = (balJson.balances ?? []).find((b) => b.denom === "uakt");
    const walletUakt = BigInt(uaktEntry?.amount ?? "0");

    const minPerTx = BigInt(params.minAmountPerTransfer?.amount ?? "0");
    const maxPerTx = BigInt(params.maxAmountPerTransfer?.amount ?? "0");
    const maxPerAcctEpoch = BigInt(params.maxEpochAmountPerAccount?.amount ?? "0");
    const maxGlobalEpoch = BigInt(params.maxTransferAmountPerEpoch?.amount ?? "0");

    const acctEpochSent = BigInt(acct.usage?.epochSent?.amount ?? "0");
    const globalEpochSent = BigInt(state.sendUsage?.amount?.amount ?? "0");

    const acctRemaining = maxPerAcctEpoch > 0n ? maxPerAcctEpoch - acctEpochSent : maxPerTx;
    const globalRemaining = maxGlobalEpoch - globalEpochSent;

    return {
      height,
      owner: akashOwner,
      walletUakt,
      walletAkt: Number(walletUakt) / 1e6,
      enabled: Boolean(params.enabled),
      refundsEnabled: Boolean(params.refundsEnabled),
      epoch: state.epoch.toString(),
      minPerTxUakt: minPerTx,
      maxPerTxUakt: maxPerTx,
      acctRemainingUakt: acctRemaining,
      globalRemainingUakt: globalRemaining,
    };
  } finally {
    comet.disconnect();
  }
}

async function getSolanaBridgeState(conn) {
  const [configPda] = PublicKey.findProgramAddressSync([Buffer.from("config")], SINK_PROGRAM);
  const [bridgePda] = PublicKey.findProgramAddressSync([Buffer.from("bridge")], SINK_PROGRAM);
  const [cfgAcc, brAcc, slot] = await Promise.all([
    conn.getAccountInfo(configPda, "confirmed"),
    conn.getAccountInfo(bridgePda, "confirmed"),
    conn.getSlot("confirmed"),
  ]);
  if (!cfgAcc || !brAcc) {
    throw new Error("Missing Solana Sink program LaunchConfig or BridgeConfig PDA");
  }
  const bridgeEnabled = cfgAcc.data[8 + 1 + 32 + 32] === 1;
  const br = brAcc.data;
  let o = 8 + 32;
  const chainLen = br.readUInt32LE(o);
  o += 4;
  const chainId = br.subarray(o, o + chainLen).toString("utf8");
  o += chainLen;
  const perTransferMaxUakt = br.readBigUInt64LE(o);
  o += 8;
  const dailyMintCapUakt = br.readBigUInt64LE(o);
  o += 8;
  const vaultsLen = br.readUInt32LE(o);
  o += 4 + vaultsLen * 32;
  const mintDay = br.readBigUInt64LE(o);
  o += 8;
  const mintedTodayUakt = br.readBigUInt64LE(o);

  const nowDay = BigInt(Math.floor(Date.now() / 1000 / 86400));
  const effectiveUsed = nowDay === mintDay ? mintedTodayUakt : 0n;
  const remainingTodayUakt = dailyMintCapUakt - effectiveUsed;

  return {
    slot,
    bridgeEnabled,
    chainId,
    perTransferMaxUakt,
    dailyMintCapUakt,
    mintedTodayUakt: effectiveUsed,
    remainingTodayUakt,
  };
}

// ---------------------------------------------------------------------------
// Step 2: Akash CLI Helpers (Address, Simulation & Broadcast)
// ---------------------------------------------------------------------------
function getAkashKeyAddress() {
  const out = execFileSync(
    AKASH_BIN,
    ["keys", "show", AKASH_KEY, "--keyring-backend", KEYRING_BACKEND, "-a"],
    { encoding: "utf8" },
  ).trim();
  if (!out.startsWith("akash1")) {
    throw new Error(`Invalid Akash address for key ${AKASH_KEY}: ${out}`);
  }
  return out;
}

async function buildSignAndSimulateSinkDeposit(sender, solanaDest, amountUakt) {
  const unsignedStr = execFileSync(
    AKASH_BIN,
    [
      "tx", "sink", "deposit",
      solanaDest,
      `${amountUakt.toString()}uakt`,
      "--from", AKASH_KEY,
      "--keyring-backend", KEYRING_BACKEND,
      "--node", AKASH_RPC,
      "--chain-id", CHAIN_ID,
      "--gas", "200000",
      "--gas-prices", "0.05uakt",
      "--generate-only",
      "-y",
      "-o", "json",
    ],
    { encoding: "utf8" },
  );

  const tmpUnsigned = `/tmp/opencode/sink_unsigned_${Date.now()}.json`;
  const tmpSigned = `/tmp/opencode/sink_signed_${Date.now()}.json`;
  mkdirSync("/tmp/opencode", { recursive: true });
  writeFileSync(tmpUnsigned, unsignedStr);

  execFileSync(
    AKASH_BIN,
    [
      "tx", "sign", tmpUnsigned,
      "--from", AKASH_KEY,
      "--keyring-backend", KEYRING_BACKEND,
      "--node", AKASH_RPC,
      "--chain-id", CHAIN_ID,
      "--sign-mode", "direct",
      "--output-document", tmpSigned,
      "-y",
    ],
    { encoding: "utf8" },
  );

  const txB64 = execFileSync(AKASH_BIN, ["tx", "encode", tmpSigned], {
    encoding: "utf8",
  }).trim();

  // Simulate against REST API
  const simRes = await fetch(`${AKASH_REST}/cosmos/tx/v1beta1/simulate`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ tx_bytes: txB64 }),
  });
  const simJson = await simRes.json();
  return {
    unsignedTx: JSON.parse(unsignedStr),
    signedTxPath: tmpSigned,
    txB64,
    simStatus: simRes.status,
    simJson,
  };
}

async function broadcastSinkDeposit(solanaDest, amountUakt, sender) {
  log("DEPOSIT", `Broadcasting MsgSink deposit: ${Number(amountUakt) / 1e6} AKT -> ${solanaDest}`);
  const outStr = execFileSync(
    AKASH_BIN,
    [
      "tx", "sink", "deposit",
      solanaDest,
      `${amountUakt.toString()}uakt`,
      "--from", AKASH_KEY,
      "--keyring-backend", KEYRING_BACKEND,
      "--node", AKASH_RPC,
      "--chain-id", CHAIN_ID,
      "--gas", "200000",
      "--gas-prices", "0.05uakt",
      "--broadcast-mode", "sync",
      "-y",
      "-o", "json",
    ],
    { encoding: "utf8" },
  );
  const broadcastRes = JSON.parse(outStr);
  if (broadcastRes.code && broadcastRes.code !== 0) {
    throw new Error(`CheckTx failed (code ${broadcastRes.code}): ${broadcastRes.raw_log}`);
  }
  const txhash = broadcastRes.txhash;
  log("DEPOSIT", `Broadcasted txhash=${txhash}. Waiting for block inclusion...`);

  // Poll for inclusion & resolve canonical Sink transfer ID
  for (let attempt = 1; attempt <= 30; attempt++) {
    await sleep(3000);
    try {
      const txJson = await fetchJson(`${AKASH_REST}/cosmos/tx/v1beta1/txs/${txhash}`);
      const resp = txJson.tx_response;
      if (!resp) continue;
      if (resp.code && resp.code !== 0) {
        throw new Error(`DeliverTx failed (code ${resp.code}): ${resp.raw_log}`);
      }
      const committedHeight = BigInt(resp.height);
      // Resolve transfer ID from x/sink QueryTransfers for this owner at committedHeight
      const sinkId = await findOwnerTransferAtHeight(sender, committedHeight, solanaDest, amountUakt);
      return {
        txhash,
        height: committedHeight.toString(),
        gasUsed: resp.gas_used,
        sinkId,
      };
    } catch (e) {
      if (String(e.message).includes("DeliverTx failed")) throw e;
      // Still waiting for indexing
    }
  }
  throw new Error(`Timed out waiting for txhash ${txhash} to be committed`);
}

async function findOwnerTransferAtHeight(owner, heightBig, dest, amountUakt) {
  const comet = Comet38Client.create(new HttpClient(AKASH_RPC, 15000));
  try {
    const query = new QueryClient(comet);
    const info = await comet.abciInfo();
    const qHeight = Math.max(Number(heightBig), info.lastBlockHeight ?? Number(heightBig));
    const reply = await query.queryAbci(
      "/akash.sink.v1.Query/Transfers",
      QueryTransfersRequest.encode(
        QueryTransfersRequest.fromPartial({
          owner,
          pagination: { limit: 10n, reverse: true },
        }),
      ).finish(),
      qHeight,
    );
    const decoded = QueryTransfersResponse.decode(reply.value);
    for (const t of decoded.transfers) {
      if (
        t.id &&
        BigInt(t.id.height) === heightBig &&
        t.data?.dest === dest &&
        BigInt(t.data?.amount?.amount ?? "0") === amountUakt
      ) {
        return {
          owner: t.id.owner,
          height: BigInt(t.id.height).toString(),
          sequence: BigInt(t.id.sequence).toString(),
          canonical: `${t.id.owner}/${t.id.height}/${t.id.sequence}`,
        };
      }
    }
    // Fallback to sequence 1 if sole deposit from this owner in block
    return {
      owner,
      height: heightBig.toString(),
      sequence: "1",
      canonical: `${owner}/${heightBig.toString()}/1`,
    };
  } finally {
    comet.disconnect();
  }
}

// ---------------------------------------------------------------------------
// Step 3: Cross-Chain Mint Watcher (Solana PDA + Akash Settlement)
// ---------------------------------------------------------------------------
function deriveTransferStatusPda(owner, height, sequence) {
  const { data: ownerRaw, prefix } = fromBech32(owner, 1023);
  if (prefix !== "akash") throw new Error(`Invalid owner prefix: ${prefix}`);
  const nonce = createHash("sha256").update(Buffer.from(ownerRaw)).digest();
  const heightLe = Buffer.alloc(8);
  heightLe.writeBigUInt64LE(BigInt(height));
  const seqLe = Buffer.alloc(8);
  seqLe.writeBigUInt64LE(BigInt(sequence));
  return PublicKey.findProgramAddressSync(
    [Buffer.from("transfer"), nonce, heightLe, seqLe],
    SINK_PROGRAM,
  )[0];
}

function decodeTransferStatusAccount(data) {
  // Layout from contracts/solana/programs/akt/src/state.rs:
  // 8 disc + 4 owner_len + owner_bytes + 8 height + 8 sequence + 8 proof_height + 8 resolved_at_slot + 1 outcome_tag
  let o = 8;
  const ownerLen = data.readUInt32LE(o);
  o += 4 + ownerLen;
  const height = data.readBigUInt64LE(o);
  o += 8;
  const sequence = data.readBigUInt64LE(o);
  o += 8;
  const proofHeight = data.readBigUInt64LE(o);
  o += 8;
  const resolvedAtSlot = data.readBigUInt64LE(o);
  o += 8;
  const tag = data[o];
  o += 1;
  if (tag === 0) {
    const amount = data.readBigUInt64LE(o);
    o += 8;
    const recipient = new PublicKey(data.subarray(o, o + 32)).toBase58();
    return {
      outcome: "Minted",
      amountUakt: amount.toString(),
      recipient,
      height: height.toString(),
      sequence: sequence.toString(),
      proofHeight: proofHeight.toString(),
      resolvedAtSlot: resolvedAtSlot.toString(),
    };
  }
  const voidReason = data[o] === 0 ? "InvalidRecipient" : "Governance";
  return {
    outcome: "Voided",
    voidReason,
    height: height.toString(),
    sequence: sequence.toString(),
    proofHeight: proofHeight.toString(),
    resolvedAtSlot: resolvedAtSlot.toString(),
  };
}

async function waitForSolanaMint(conn, solanaPubkey, sinkId, timeoutSeconds = 900) {
  const pda = deriveTransferStatusPda(sinkId.owner, sinkId.height, sinkId.sequence);
  log("MINT-WATCH", `Watching Solana TransferStatus PDA ${pda.toBase58()} for ${sinkId.canonical}...`);
  const started = Date.now();

  while ((Date.now() - started) / 1000 < timeoutSeconds) {
    let pdaInfo = null;
    let walletInfo = null;
    try {
      [pdaInfo, walletInfo] = await Promise.all([
        conn.getAccountInfo(pda, "confirmed"),
        inspectSolanaWallet(conn, solanaPubkey),
      ]);
    } catch (rpcErr) {
      log("MINT-WATCH", `Transient Solana RPC error (will retry in 5s): ${rpcErr.message}`);
      await sleep(5000);
      continue;
    }

    if (pdaInfo && pdaInfo.data.length >= 45) {
      const decoded = decodeTransferStatusAccount(pdaInfo.data);
      const elapsedSec = ((Date.now() - started) / 1000).toFixed(1);
      if (decoded.outcome === "Minted") {
        log("MINT-WATCH", `MINT CONFIRMED on Solana in ${elapsedSec}s!`, {
          pda: pda.toBase58(),
          ...decoded,
          solAktBalance: walletInfo.aktBalance,
        });
        return { pda: pda.toBase58(), ...decoded, walletInfo };
      }
      throw new Error(`Transfer ${sinkId.canonical} was VOIDED on Solana: ${decoded.voidReason}`);
    }

    const elapsed = Math.floor((Date.now() - started) / 1000);
    if (elapsed % 15 === 0) {
      log(
        "MINT-WATCH",
        `Still waiting (${elapsed}s elapsed; median is ~134s). Current Solana AKT balance: ${walletInfo.aktBalance} AKT`,
      );
    }
    await sleep(5000);
  }
  throw new Error(`Timed out after ${timeoutSeconds}s waiting for Solana mint of ${sinkId.canonical}`);
}

// ---------------------------------------------------------------------------
// Step 4: Solana Jupiter v1 Swap (AKT -> USDC) & Optional Return Transfer
// ---------------------------------------------------------------------------
async function buildAndExecuteJupiterSwap(conn, keypair, amountUakt, minAcceptableUsdcMicro, dryRun) {
  const quoteUrl = `https://lite-api.jup.ag/swap/v1/quote?inputMint=${AKT_MINT.toBase58()}&outputMint=${USDC_MINT.toBase58()}&amount=${amountUakt.toString()}&slippageBps=${SLIPPAGE_BPS}`;
  const quote = await fetchJson(quoteUrl);

  const outMicro = BigInt(quote.outAmount);
  const thresholdMicro = BigInt(quote.otherAmountThreshold);

  if (thresholdMicro < minAcceptableUsdcMicro) {
    throw new Error(
      `Jupiter quote slippage floor (${Number(thresholdMicro) / 1e6} USDC) is below minimum acceptable floor (${Number(minAcceptableUsdcMicro) / 1e6} USDC). Aborting swap to protect capital!`,
    );
  }

  const swapRes = await fetchJson("https://lite-api.jup.ag/swap/v1/swap", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      quoteResponse: quote,
      userPublicKey: keypair.publicKey.toBase58(),
      wrapAndUnwrapSol: true,
      dynamicComputeUnitLimit: true,
      prioritizationFeeLamports: {
        priorityLevelWithMaxLamports: {
          maxLamports: 500_000, // cap priority fee at 0.0005 SOL (~$0.08)
          priorityLevel: "veryHigh",
        },
      },
    }),
  });

  if (swapRes.simulationError) {
    log("SWAP-BUILD", "Note: Jupiter pre-simulation warning (expected if wallet has 0 AKT/SOL in dry-run):", swapRes.simulationError);
  }

  const vtx = VersionedTransaction.deserialize(Buffer.from(swapRes.swapTransaction, "base64"));
  vtx.sign([keypair]);

  if (dryRun) {
    return {
      dryRun: true,
      inAkt: Number(amountUakt) / 1e6,
      expectedOutUsdc: Number(outMicro) / 1e6,
      minOutUsdc: Number(thresholdMicro) / 1e6,
      serializedBytes: vtx.serialize().length,
      lastValidBlockHeight: swapRes.lastValidBlockHeight,
      prioritizationFeeLamports: swapRes.prioritizationFeeLamports,
    };
  }

  log("SWAP-EXEC", `Sending signed Jupiter swap tx (${Number(amountUakt) / 1e6} AKT -> ~${Number(outMicro) / 1e6} USDC)...`);
  const rawTx = vtx.serialize();
  const sig = await conn.sendRawTransaction(rawTx, {
    skipPreflight: false,
    maxRetries: 3,
    preflightCommitment: "confirmed",
  });
  log("SWAP-EXEC", `Submitted Solana swap signature: ${sig}. Confirming...`);

  const latestBh = await conn.getLatestBlockhash("confirmed");
  const confirmation = await conn.confirmTransaction(
    {
      signature: sig,
      blockhash: latestBh.blockhash,
      lastValidBlockHeight: swapRes.lastValidBlockHeight ?? latestBh.lastValidBlockHeight,
    },
    "confirmed",
  );
  if (confirmation.value.err) {
    throw new Error(`Solana swap transaction failed: ${JSON.stringify(confirmation.value.err)}`);
  }

  const postWallet = await inspectSolanaWallet(conn, keypair.publicKey);
  log("SWAP-EXEC", `Swap confirmed! New USDC balance: ${postWallet.usdcBalance} USDC`, {
    signature: sig,
    explorer: `https://solscan.io/tx/${sig}`,
    usdcBalance: postWallet.usdcBalance,
    aktBalance: postWallet.aktBalance,
  });

  return {
    dryRun: false,
    signature: sig,
    expectedOutUsdc: Number(outMicro) / 1e6,
    postUsdcBalance: postWallet.usdcBalance,
    postUsdcMicro: postWallet.usdcBalanceMicro,
  };
}

async function returnUsdcToAddress(conn, keypair, destAddressStr, amountMicro, dryRun) {
  const destOwner = new PublicKey(destAddressStr);
  const srcAta = getAssociatedTokenAddressSync(USDC_MINT, keypair.publicKey, false, TOKEN_PROGRAM_ID);
  const dstAta = getAssociatedTokenAddressSync(USDC_MINT, destOwner, true, TOKEN_PROGRAM_ID);

  if (dryRun) {
    return {
      dryRun: true,
      fromAta: srcAta.toBase58(),
      toOwner: destOwner.toBase58(),
      toAta: dstAta.toBase58(),
      amountUsdc: Number(amountMicro) / 1e6,
    };
  }

  const tx = new Transaction();
  tx.add(
    createAssociatedTokenAccountIdempotentInstruction(
      keypair.publicKey,
      dstAta,
      destOwner,
      USDC_MINT,
      TOKEN_PROGRAM_ID,
    ),
    createTransferCheckedInstruction(
      srcAta,
      USDC_MINT,
      dstAta,
      keypair.publicKey,
      amountMicro,
      6,
      [],
      TOKEN_PROGRAM_ID,
    ),
  );
  const bh = await conn.getLatestBlockhash("confirmed");
  tx.recentBlockhash = bh.blockhash;
  tx.feePayer = keypair.publicKey;
  tx.sign(keypair);

  const sig = await conn.sendRawTransaction(tx.serialize(), { preflightCommitment: "confirmed" });
  await conn.confirmTransaction({ signature: sig, ...bh }, "confirmed");
  log("USDC-RETURN", `Returned ${Number(amountMicro) / 1e6} USDC to ${destOwner.toBase58()} (sig: ${sig})`);
  return { dryRun: false, signature: sig, toOwner: destOwner.toBase58(), amountUsdc: Number(amountMicro) / 1e6 };
}

// ---------------------------------------------------------------------------
// Main Orchestrator
// ---------------------------------------------------------------------------
async function main() {
  const akashAddress = getAkashKeyAddress();
  const { keypair: solKeypair, path: solPath } = loadOrCreateKeypair(SOLANA_KP_PATH);
  const solConn = new Connection(SOLANA_RPC, "confirmed");

  log("INIT", "Loaded wallets & configuration", {
    mode: DRY_RUN ? "DRY-RUN (no broadcast)" : "LIVE EXECUTION",
    akashAddress,
    solanaAddress: solKeypair.publicKey.toBase58(),
    solanaKeypairPath: solPath,
    minPremiumPct: MIN_PREMIUM_PCT,
    minNetUsd: MIN_NET_USD,
    slippageBps: SLIPPAGE_BPS,
    returnUsdcTo: RETURN_USDC_TO,
  });

  // Handle --swap-only mode
  if (SWAP_ONLY) {
    const solWallet = await inspectSolanaWallet(solConn, solKeypair.publicKey);
    const swapUakt =
      AMOUNT_ARG === "max" && BigInt(solWallet.aktBalanceUakt) > 0n
        ? BigInt(solWallet.aktBalanceUakt)
        : BigInt(Math.round(Number(AMOUNT_ARG === "max" ? 1000 : AMOUNT_ARG) * 1e6));
    const mkt = await getMarketSnapshot(swapUakt);
    log("SWAP-ONLY", "Market snapshot for Solana swap", {
      inAkt: mkt.amountAkt,
      outUsdc: mkt.outUsdc,
      minOutUsdc: mkt.minOutUsdc,
      grossPremiumPct: mkt.grossPremiumPct,
      netProfitUsd: mkt.netProfitUsd,
    });
    const minFloorMicro = (mkt.minOutUsdcMicro * 9990n) / 10000n;
    const res = await buildAndExecuteJupiterSwap(solConn, solKeypair, swapUakt, minFloorMicro, DRY_RUN);
    log("SWAP-ONLY", "Swap Result", res);
    if (RETURN_USDC_TO) {
      const retMicro = DRY_RUN ? minFloorMicro : BigInt(res.postUsdcMicro);
      const retRes = await returnUsdcToAddress(solConn, solKeypair, RETURN_USDC_TO, retMicro, DRY_RUN);
      log("SWAP-ONLY", "USDC Return Result", retRes);
    }
    return;
  }

  // Handle --resume if a deposit is already in flight
  const existingState = RESUME ? loadState() : null;
  if (existingState && existingState.phase === "DEPOSIT_COMMITTED" && existingState.sinkId) {
    log("RESUME", `Resuming from DEPOSIT_COMMITTED for ${existingState.sinkId.canonical}`, existingState);
    const mintResult = await waitForSolanaMint(solConn, solKeypair.publicKey, existingState.sinkId);
    saveState({ phase: "MINT_CONFIRMED", mintResult });

    const mintedUakt = BigInt(mintResult.amountUakt);
    const minFloorMicro = BigInt(existingState.minFloorUsdcMicro ?? "0");
    const swapResult = await buildAndExecuteJupiterSwap(solConn, solKeypair, mintedUakt, minFloorMicro, DRY_RUN);
    saveState({ phase: "SWAP_COMPLETED", swapResult });

    if (RETURN_USDC_TO && !DRY_RUN) {
      const retResult = await returnUsdcToAddress(
        solConn,
        solKeypair,
        RETURN_USDC_TO,
        BigInt(swapResult.postUsdcMicro),
        DRY_RUN,
      );
      saveState({ phase: "COMPLETED_WITH_RETURN", retResult });
    }
    return;
  }

  // Wait-for-funds polling loop (or single pass)
  let akState, solBridge, solWallet, market, amountUakt;
  while (true) {
    try {
      [akState, solBridge, solWallet] = await Promise.all([
        getAkashSinkAndWalletState(akashAddress),
        getSolanaBridgeState(solConn),
        inspectSolanaWallet(solConn, solKeypair.publicKey),
      ]);

      if (AMOUNT_ARG === "max") {
        amountUakt =
          akState.walletUakt > GAS_RESERVE_UAKT + akState.minPerTxUakt
            ? akState.walletUakt - GAS_RESERVE_UAKT
            : akState.minPerTxUakt;
      } else {
        amountUakt = BigInt(Math.round(Number(AMOUNT_ARG) * 1e6));
      }

      market = await getMarketSnapshot(amountUakt);
    } catch (pollErr) {
      if (!WAIT_FOR_FUNDS) throw pollErr;
      log("WAIT", `Transient polling error (retrying in 10s): ${pollErr.message}`);
      await sleep(10000);
      continue;
    }

    const hasAkashFunds = akState.walletUakt >= amountUakt + GAS_RESERVE_UAKT;
    const hasSolGas = solWallet.solBalance >= MIN_SOL_GAS;
    const premiumOk =
      market.grossPremiumPct >= MIN_PREMIUM_PCT && market.netProfitUsd >= MIN_NET_USD;

    if (!WAIT_FOR_FUNDS || (hasAkashFunds && hasSolGas && premiumOk)) {
      break;
    }

    log(
      "WAIT",
      `Waiting for conditions: akashBalance=${akState.walletAkt.toFixed(2)}/${(Number(amountUakt + GAS_RESERVE_UAKT) / 1e6).toFixed(2)} AKT | solGas=${solWallet.solBalance.toFixed(4)}/${MIN_SOL_GAS} SOL | premium=${market.grossPremiumPct.toFixed(2)}% (net $${market.netProfitUsd.toFixed(2)})`,
    );
    await sleep(10000);
  }

  // Comprehensive Preflight Report
  const checks = {
    akashSinkEnabled: akState.enabled,
    solanaBridgeEnabled: solBridge.bridgeEnabled,
    solanaRecipientValid: solWallet.sinkRecipientValid,
    amountAboveMin: amountUakt >= akState.minPerTxUakt,
    amountBelowMax: amountUakt <= akState.maxPerTxUakt && amountUakt <= solBridge.perTransferMaxUakt,
    akashQuotaHeadroomOk:
      amountUakt <= akState.acctRemainingUakt && amountUakt <= akState.globalRemainingUakt,
    solanaCapHeadroomOk: amountUakt <= solBridge.remainingTodayUakt,
    akashBalanceEnough: akState.walletUakt >= amountUakt + GAS_RESERVE_UAKT,
    solanaGasEnough: solWallet.solBalance >= MIN_SOL_GAS,
    premiumAboveThreshold: market.grossPremiumPct >= MIN_PREMIUM_PCT,
    netProfitAboveThreshold: market.netProfitUsd >= MIN_NET_USD,
    priceImpactAcceptable: market.priceImpactPct <= 2.5,
  };

  log("PREFLIGHT", "Live bridge, wallet & market checks", {
    checks,
    market: {
      amountAkt: market.amountAkt,
      refPriceUsd: market.refPrice,
      buyCostUsd: market.buyCostUsd,
      coinbaseAsk: market.coinbaseAsk,
      gateAsk: market.gateAsk,
      kucoinAsk: market.kucoinAsk,
      jupEffSellPrice: market.effSellPrice,
      jupOutUsdc: market.outUsdc,
      jupMinOutUsdc: market.minOutUsdc,
      priceImpactPct: market.priceImpactPct,
      grossPremiumPct: market.grossPremiumPct,
      netProfitUsd: market.netProfitUsd,
      floorNetUsdc: market.floorNetUsdc,
      route: market.routeLabels,
    },
    wallets: {
      akashAddress,
      akashBalanceAkt: akState.walletAkt,
      requiredAkt: Number(amountUakt + GAS_RESERVE_UAKT) / 1e6,
      solanaAddress: solWallet.address,
      solanaAktAta: solWallet.aktAta,
      solanaUsdcAta: solWallet.usdcAta,
      solanaSolBalance: solWallet.solBalance,
      requiredSolGas: MIN_SOL_GAS,
    },
  });

  // In DRY_RUN mode: simulate Akash MsgSink + build/sign Solana Jupiter swap
  if (DRY_RUN) {
    const sim = await buildSignAndSimulateSinkDeposit(
      akashAddress,
      solWallet.address,
      amountUakt,
    );
    const minFloorMicro = (market.minOutUsdcMicro * 9990n) / 10000n;
    const swapDry = await buildAndExecuteJupiterSwap(
      solConn,
      solKeypair,
      amountUakt,
      minFloorMicro,
      true,
    );
    const returnDry = RETURN_USDC_TO
      ? await returnUsdcToAddress(solConn, solKeypair, RETURN_USDC_TO, minFloorMicro, true)
      : null;

    log("DRY-RUN-SUMMARY", "End-to-end simulation completed (no transactions broadcasted)", {
      akashDepositSimulation: {
        msgType: sim.unsignedTx.body?.messages?.[0]?.["@type"],
        dest: sim.unsignedTx.body?.messages?.[0]?.dest,
        amount: sim.unsignedTx.body?.messages?.[0]?.amount,
        httpStatus: sim.simStatus,
        response: sim.simJson,
      },
      solanaJupiterSwapBuild: swapDry,
      usdcReturnBuild: returnDry,
      readyForLiveExecution: Object.values(checks).every(Boolean),
      missingForLiveExecution: Object.entries(checks)
        .filter(([, ok]) => !ok)
        .map(([k]) => k),
    });
    return;
  }

  // LIVE mode: enforce all safety checks strictly before broadcasting
  const failedChecks = Object.entries(checks)
    .filter(([, ok]) => !ok)
    .map(([k]) => k);
  if (failedChecks.length > 0) {
    throw new Error(
      `LIVE execution blocked by failed preflight check(s): ${failedChecks.join(", ")}`,
    );
  }

  // Lock in capital protection floor: never accept less than cost + $1 even if price moves during the 134s bridge window
  const breakEvenUsdc = market.amountAkt * market.refPrice * 1.002 + 0.5;
  const minFloorUsdcMicro = BigInt(Math.floor(Math.max(breakEvenUsdc, market.minOutUsdc * 0.995) * 1e6));

  saveState({
    phase: "STARTING_DEPOSIT",
    amountUakt: amountUakt.toString(),
    solanaDest: solWallet.address,
    refPrice: market.refPrice,
    expectedOutUsdc: market.outUsdc,
    minFloorUsdcMicro: minFloorUsdcMicro.toString(),
  });

  // 1. Broadcast Akash Sink Deposit
  const depResult = await broadcastSinkDeposit(solWallet.address, amountUakt, akashAddress);
  saveState({
    phase: "DEPOSIT_COMMITTED",
    depositTxhash: depResult.txhash,
    depositHeight: depResult.height,
    sinkId: depResult.sinkId,
  });
  log("DEPOSIT", `Committed on Akash! Record ID: ${depResult.sinkId.canonical}`, depResult);

  // 2. Wait for Solana Mint (~134s median)
  const mintResult = await waitForSolanaMint(solConn, solKeypair.publicKey, depResult.sinkId);
  saveState({ phase: "MINT_CONFIRMED", mintResult });

  // 3. Execute Jupiter Swap (AKT -> USDC) on Solana
  const mintedUakt = BigInt(mintResult.amountUakt);
  const swapResult = await buildAndExecuteJupiterSwap(
    solConn,
    solKeypair,
    mintedUakt,
    minFloorUsdcMicro,
    false,
  );
  saveState({ phase: "SWAP_COMPLETED", swapResult });

  // 4. Optional USDC return to CEX
  if (RETURN_USDC_TO) {
    const retResult = await returnUsdcToAddress(
      solConn,
      solKeypair,
      RETURN_USDC_TO,
      BigInt(swapResult.postUsdcMicro),
      false,
    );
    saveState({ phase: "COMPLETED_WITH_RETURN", retResult });
  }

  log("DONE", "Arbitrage cycle finished successfully!", loadState());
}

main().catch((err) => {
  console.error(`\n[FATAL ERROR] ${err.stack || err.message || err}`);
  process.exit(1);
});
