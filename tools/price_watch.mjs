#!/usr/bin/env node
// AKT cross-venue premium watcher.
// Polls CEX spot books (Gate, KuCoin, OKX, Bitget, MEXC) and Solana DEX
// executable quotes (Jupiter) and appends one CSV row per interval.
// Usage: node price_watch.mjs [--interval 60000] [--out ../reports/data/price_log.csv]
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

const MINT = "5d3fjPDdkYbtYcAMR9PC2TANaEyhzuyP8JxTEwqjVgBZ";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const args = process.argv.slice(2);
const arg = (name, def) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : def;
};
const interval = Number(arg("--interval", "60000"));
const out = arg("--out", new URL("../reports/data/price_log.csv", import.meta.url).pathname);

const HEADER = [
  "ts", "gate_bid", "gate_ask", "kucoin_bid", "kucoin_ask",
  "okx_bid", "okx_ask", "bitget_bid", "bitget_ask", "mexc_bid", "mexc_ask",
  "jup_mid", "orca_usd", "raydium_usd",
  "quote1k_in", "quote1k_out", "quote1k_impact", "quote1k_eff_price",
  "quote5k_out", "quote5k_eff_price",
  "premium_1k_vs_gate_ask_pct", "premium_1k_vs_kucoin_ask_pct", "net_1k_after_fees_usd",
].join(",");

async function jget(url, timeoutMs = 10000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0 research" }, signal: ctrl.signal });
    if (!r.ok) throw new Error("HTTP " + r.status);
    return await r.json();
  } finally {
    clearTimeout(t);
  }
}

const safe = async (fn, fallback = null) => {
  try { return await fn(); } catch { return fallback; }
};

async function quoteSolana(amountUakt, slippageBps = 100) {
  const q = await jget(
    `https://lite-api.jup.ag/swap/v1/quote?inputMint=${MINT}&outputMint=${USDC}&amount=${amountUakt}&slippageBps=${slippageBps}`
  );
  return { out: Number(q.outAmount) / 1e6, impactPct: Number(q.priceImpactPct) * 100 };
}

async function snapshot() {
  const [gate, kucoin, okx, bitget, mexc, jup, dex] = await Promise.all([
    safe(() => jget("https://api.gateio.ws/api/v4/spot/tickers?currency_pair=AKT_USDT").then(a => a[0])),
    safe(() => jget("https://api.kucoin.com/api/v1/market/orderbook/level1?symbol=AKT-USDT").then(a => a.data)),
    safe(() => jget("https://www.okx.com/api/v5/market/ticker?instId=AKT-USDT").then(a => a.data?.[0])),
    safe(() => jget("https://api.bitget.com/api/v2/spot/market/tickers?symbol=AKTUSDT").then(a => a.data?.[0])),
    safe(() => jget("https://api.mexc.com/api/v3/ticker/bookTicker?symbol=AKTUSDT")),
    safe(() => jget(`https://lite-api.jup.ag/price/v3?ids=${MINT}`).then(a => a[MINT])),
    safe(() => jget(`https://api.dexscreener.com/latest/dex/tokens/${MINT}`).then(a => a.pairs ?? [])),
  ]);
  const q1 = await safe(() => quoteSolana(1_000_000_000));
  const q5 = await safe(() => quoteSolana(5_000_000_000));

  const orca = dex?.find(p => p.dexId === "orca" && p.liquidity?.usd > 10000);
  const ray = dex?.find(p => p.dexId === "raydium" && p.liquidity?.usd > 10000);

  const gateBid = Number(gate?.highest_bid ?? NaN);
  const gateAsk = Number(gate?.lowest_ask ?? NaN);
  const kcBid = Number(kucoin?.bestBid ?? NaN);
  const kcAsk = Number(kucoin?.bestAsk ?? NaN);
  const okxBid = Number(okx?.bidPx ?? NaN);
  const okxAsk = Number(okx?.askPx ?? NaN);
  const bgBid = Number(bitget?.bidPr ?? NaN);
  const bgAsk = Number(bitget?.askPr ?? NaN);
  const mexBid = Number(mexc?.bidPrice ?? NaN);
  const mexAsk = Number(mexc?.askPrice ?? NaN);

  const eff1k = q1 ? q1.out / 1000 : NaN; // per-AKT executable price
  const premGate = q1 && gateAsk ? (eff1k / gateAsk - 1) * 100 : NaN;
  const premKc = q1 && kcAsk ? (eff1k / kcAsk - 1) * 100 : NaN;

  // Net USD for a 1000 AKT cycle: buy at CEX ask (+0.1% taker), withdraw fee ~1 AKT,
  // bridge feeless, swap on Solana per quote, withdraw USDC (~$0.01), sell (+0.1%).
  const buyCost = 1000 * gateAsk * 1.001;
  const solOut = q1 ? q1.out : NaN;
  const sellNet = solOut * 0.999 - 0.01;
  const net1k = Number.isFinite(buyCost) && Number.isFinite(sellNet)
    ? sellNet - buyCost - 0.39 /* 1 AKT withdraw fee @ ~0.39 */ - 0.05 /* akash gas */
    : NaN;

  return [
    new Date().toISOString(),
    gateBid, gateAsk, kcBid, kcAsk, okxBid, okxAsk, bgBid, bgAsk, mexBid, mexAsk,
    jup?.usdPrice ?? NaN, orca?.priceUsd ?? NaN, ray?.priceUsd ?? NaN,
    1000, q1?.out ?? NaN, q1?.impactPct ?? NaN, eff1k,
    q5?.out ?? NaN, q5 ? q5.out / 5000 : NaN,
    premGate.toFixed(4), premKc.toFixed(4), net1k.toFixed(4),
  ].join(",");
}

mkdirSync(dirname(out), { recursive: true });
if (!existsSync(out)) writeFileSync(out, HEADER + "\n");

console.log(`[price_watch] writing to ${out}, interval ${interval}ms`);
let stop = false;
process.on("SIGINT", () => { stop = true; });
process.on("SIGTERM", () => { stop = true; });

let n = 0;
while (!stop) {
  const started = Date.now();
  try {
    const row = await snapshot();
    appendFileSync(out, row + "\n");
    n++;
    if (n % 10 === 0 || n === 1) console.log(`[price_watch] ${row}`);
  } catch (e) {
    appendFileSync(out, `${new Date().toISOString()},ERROR,${String(e).replaceAll(",", ";")}\n`);
  }
  const wait = Math.max(0, interval - (Date.now() - started));
  if (wait > 0) await new Promise(r => setTimeout(r, wait));
}
console.log(`[price_watch] stopped after ${n} samples`);
