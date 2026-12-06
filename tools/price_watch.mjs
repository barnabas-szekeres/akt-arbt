#!/usr/bin/env node
// AKT cross-venue premium logger. No npm dependencies.
//
// Every interval it records what the arbitrage bot would see: the cost of buying the size on
// Coinbase (walking the ask ladder, with the taker fee), the executable Solana quote for the
// same size, and the resulting net. Gate.io / KuCoin top-of-book are logged for reference.
//
// Usage: node price_watch.mjs [--interval 60000] [--amount-akt 1000] [--taker-fee-pct 0.6]
//                             [--cushion-bps 100] [--out ../reports/data/price_log_v2.csv]
//
// The taker fee comes from --taker-fee-pct, else from your Coinbase account when an API key is
// configured, else 0.60% is assumed (and said so on start-up).

import { setting } from "./env.mjs"; // first: loads .env
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { feeMicro, fillFromAsks, formatDecimal, minOutForSlippage, parseDecimal, pctToPpm } from "./arb_math.mjs";
import { createCoinbaseClient, loadCoinbaseCredentials } from "./coinbase.mjs";
import { createJupiterClient } from "./jupiter.mjs";

const { values: opts } = parseArgs({
  strict: true,
  allowPositionals: false,
  options: {
    interval: { type: "string" },
    out: { type: "string" },
    "amount-akt": { type: "string" },
    "taker-fee-pct": { type: "string" },
    "cushion-bps": { type: "string" },
  },
});

const interval = Number(opts.interval ?? "60000");
if (!Number.isFinite(interval) || interval < 5000) throw new Error("--interval must be at least 5000 ms");
const out = resolve(opts.out ?? fileURLToPath(new URL("../reports/data/price_log_v2.csv", import.meta.url)));
const errFile = `${out}.err`;
const amountUakt = parseDecimal(opts["amount-akt"] ?? "1000", 6);
const cushionBps = BigInt(opts["cushion-bps"] ?? "100");

const HEADER = [
  "ts", "amount_akt",
  "cb_best_bid", "cb_best_ask", "cb_limit_price", "cb_levels",
  "gate_bid", "gate_ask", "kucoin_bid", "kucoin_ask",
  "jup_out_usd", "jup_eff_price", "jup_impact_pct", "jup_5x_eff_price",
  "taker_fee_pct", "cb_cost_usd", "net_usd", "net_after_cushion_usd",
  "premium_vs_cb_cost_pct", "premium_vs_gate_ask_pct",
].join(",");

mkdirSync(dirname(out), { recursive: true });
if (existsSync(out)) {
  const existing = readFileSync(out, "utf8").split("\n", 1)[0];
  if (existing !== HEADER) {
    throw new Error(`${out} has a different column layout. Pick another file with --out instead of mixing formats.`);
  }
} else {
  writeFileSync(out, `${HEADER}\n`);
}

const credentials = loadCoinbaseCredentials({
  keyFile: resolve((process.env.COINBASE_KEY_FILE || "~/.akash/coinbase_cdp_key.json").replace(/^~(?=$|\/)/, process.env.HOME ?? "~")),
});
const cb = createCoinbaseClient({ credentials, productId: setting("COINBASE_PRODUCT") });
const jup = createJupiterClient({
  inputMint: setting("AKT_MINT"),
  outputMint: setting("USDC_MINT"),
  apiKey: process.env.JUP_API_KEY || null,
});

let takerFeePpm;
let feeSource;
if (opts["taker-fee-pct"] !== undefined) {
  takerFeePpm = pctToPpm(opts["taker-fee-pct"]);
  feeSource = "--taker-fee-pct";
} else if (credentials) {
  takerFeePpm = (await cb.getFeeTier()).takerFeePpm;
  feeSource = "your Coinbase fee tier";
} else {
  takerFeePpm = 6000n;
  feeSource = "ASSUMED (no --taker-fee-pct and no Coinbase key)";
}

async function getJson(url) {
  const res = await fetch(url, { headers: { "User-Agent": "akt-price-watch/2.0" }, signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).host}`);
  return res.json();
}
const optional = async (fn) => {
  try {
    return await fn();
  } catch {
    return null;
  }
};
const num = (v) => (v === null || v === undefined || v === "" ? "" : String(v));
const pct = (numerator, denominator) => ((Number(numerator) / Number(denominator)) * 100).toFixed(4);

async function snapshot() {
  // Coinbase and Jupiter are required; the reference venues are best effort.
  const [book, quote, quote5x, gate, kucoin] = await Promise.all([
    cb.getOrderBook({ limit: 50 }),
    jup.quote(amountUakt, 50),
    optional(() => jup.quote(amountUakt * 5n, 50)),
    optional(() => getJson("https://api.gateio.ws/api/v4/spot/tickers?currency_pair=AKT_USDT").then((a) => a[0])),
    optional(() => getJson("https://api.kucoin.com/api/v1/market/orderbook/level1?symbol=AKT-USDT").then((a) => a.data)),
  ]);

  const fill = fillFromAsks(book.asks, amountUakt);
  if (!fill.ok) throw new Error(`Coinbase ask side shows only ${formatDecimal(fill.availableUakt, 6, 2)} AKT`);
  const cost = fill.costMicro + feeMicro(fill.costMicro, takerFeePpm);
  const net = quote.outMicro - cost;
  const netCushioned = minOutForSlippage(quote.outMicro, cushionBps) - cost;
  const effPrice = (quote.outMicro * 1_000_000n) / amountUakt;
  const eff5x = quote5x ? (quote5x.outMicro * 1_000_000n) / (amountUakt * 5n) : null;
  const gateAsk = gate?.lowest_ask ? Number(gate.lowest_ask) : null;

  return [
    new Date().toISOString(),
    formatDecimal(amountUakt, 6),
    num(book.rawBids[0]?.price),
    formatDecimal(fill.bestPriceMicro, 6, 4),
    formatDecimal(fill.worstPriceMicro, 6, 4),
    fill.levelsUsed,
    num(gate?.highest_bid),
    num(gate?.lowest_ask),
    num(kucoin?.bestBid),
    num(kucoin?.bestAsk),
    formatDecimal(quote.outMicro, 6, 2),
    formatDecimal(effPrice, 6, 4),
    (quote.priceImpactBps / 100).toFixed(2),
    eff5x === null ? "" : formatDecimal(eff5x, 6, 4),
    formatDecimal(takerFeePpm, 4),
    formatDecimal(cost, 6, 2),
    formatDecimal(net, 6, 2),
    formatDecimal(netCushioned, 6, 2),
    pct(net, cost),
    gateAsk ? ((Number(effPrice) / 1e6 / gateAsk - 1) * 100).toFixed(4) : "",
  ].join(",");
}

console.log(
  `[price_watch] ${formatDecimal(amountUakt, 6)} AKT every ${interval} ms -> ${out}\n` +
    `[price_watch] taker fee ${formatDecimal(takerFeePpm, 4)}% (${feeSource}); cushion ${cushionBps} bps`,
);

let stop = false;
let wake = null;
const requestStop = () => {
  stop = true;
  if (wake) wake();
};
process.on("SIGINT", requestStop);
process.on("SIGTERM", requestStop);

let n = 0;
while (!stop) {
  const started = Date.now();
  try {
    const row = await snapshot();
    appendFileSync(out, `${row}\n`);
    n += 1;
    if (n === 1 || n % 10 === 0) console.log(`[price_watch] ${row}`);
  } catch (e) {
    // Errors go to a side file so the CSV keeps one shape.
    const line = `${new Date().toISOString()} ${e.message}`;
    appendFileSync(errFile, `${line}\n`);
    console.error(`[price_watch] ${line}`);
  }
  const wait = Math.max(0, interval - (Date.now() - started));
  if (wait > 0 && !stop) {
    await new Promise((r) => {
      const timer = setTimeout(r, wait);
      wake = () => {
        clearTimeout(timer);
        r();
      };
    });
    wake = null;
  }
}
console.log(`[price_watch] stopped after ${n} samples`);
