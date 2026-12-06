#!/usr/bin/env node
// Coinbase readiness check for the arbitrage bot. No npm dependencies.
//
// Default (read-only): key permissions, your real taker fee, balances, product status, the cost
// of buying the bot's size from the live book, and an order *preview* (validates eligibility
// and commission without placing anything).
//
// Optional live test (--live-test-akt N --execute): buys a few AKT with a Fill-Or-Kill limit
// order and withdraws N of them to your Akash address, then reports what the bot needs to know:
//   - does an API-key withdrawal work without 2FA, and with which travel-rule fields
//   - is freshly bought AKT withdrawable at once, or is there a hold
//   - how long Coinbase -> Akash takes
//   - is the network fee charged on top of the amount or deducted from it
//
// Usage:
//   node coinbase_check.mjs [--amount-akt 1000]
//   node coinbase_check.mjs --live-test-akt 3 --execute
//
// The key file, your Akash address and the travel-rule fields come from .env (COINBASE_KEY_FILE,
// AKASH_ADDRESS, CB_BENEFICIARY_NAME, CB_BENEFICIARY_COUNTRY) or from the matching flags.

import { setting } from "./env.mjs"; // first: loads .env
import { randomUUID } from "node:crypto";
import { parseArgs } from "node:util";
import { resolve } from "node:path";
import {
  buySizeUakt,
  feeMicro,
  fillFromAsks,
  fmtAkt,
  fmtUsd,
  formatDecimal,
  parseDecimal,
} from "./arb_math.mjs";
import {
  buildTravelRule,
  createCoinbaseClient,
  isFailedSendStatus,
  isTerminalOrderStatus,
  loadCoinbaseCredentials,
} from "./coinbase.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const jsonSafe = (_, v) => (typeof v === "bigint" ? v.toString() : v);
const say = (title, data) => {
  console.log(`\n== ${title} ==`);
  if (data !== undefined) console.log(typeof data === "string" ? data : JSON.stringify(data, jsonSafe, 2));
};
const fail = (msg) => {
  console.error(`\nError: ${msg}`);
  process.exit(1);
};

let opts;
try {
  ({ values: opts } = parseArgs({
    strict: true,
    allowPositionals: false,
    options: {
      help: { type: "boolean", short: "h" },
      execute: { type: "boolean" },
      "coinbase-key-file": { type: "string" },
      product: { type: "string" },
      "amount-akt": { type: "string" },
      "live-test-akt": { type: "string" },
      "akash-address": { type: "string" },
      "akash-rest": { type: "string" },
      "cb-beneficiary-name": { type: "string" },
      "cb-beneficiary-country": { type: "string" },
    },
  }));
} catch (e) {
  fail(e.message);
}
if (opts.help) {
  console.log("See the comment at the top of coinbase_check.mjs for usage.");
  process.exit(0);
}

const envOr = (name) => process.env[name] || null;
const keyFile = resolve(
  (opts["coinbase-key-file"] ?? envOr("COINBASE_KEY_FILE") ?? "~/.akash/coinbase_cdp_key.json").replace(/^~(?=$|\/)/, process.env.HOME ?? "~"),
);
const akashRest = (opts["akash-rest"] ?? setting("AKASH_REST")).replace(/\/+$/, "");
const akashAddress = opts["akash-address"] ?? envOr("AKASH_ADDRESS");
if (akashAddress !== null && !/^akash1[0-9a-z]{38,58}$/.test(akashAddress)) fail("--akash-address is not an akash1... address");

let credentials;
let travelRule;
try {
  credentials = loadCoinbaseCredentials({ keyFile });
  travelRule = buildTravelRule({
    name: opts["cb-beneficiary-name"] ?? envOr("CB_BENEFICIARY_NAME"),
    country: opts["cb-beneficiary-country"] ?? envOr("CB_BENEFICIARY_COUNTRY"),
  });
} catch (e) {
  fail(e.message);
}
if (!credentials) {
  fail(`No Coinbase API key found at ${keyFile} (or in COINBASE_API_KEY_NAME / COINBASE_API_PRIVATE_KEY).\n` +
    "Create a CDP API key with the ECDSA algorithm and view + trade + transfer permissions, save the JSON there and chmod 600 it.");
}
const cb = createCoinbaseClient({ credentials, productId: opts.product ?? setting("COINBASE_PRODUCT"), travelRule });

async function akashBalanceUakt() {
  const res = await fetch(`${akashRest}/cosmos/bank/v1beta1/balances/${akashAddress}`, { signal: AbortSignal.timeout(12_000) });
  if (!res.ok) throw new Error(`Akash REST HTTP ${res.status}`);
  const json = await res.json();
  return BigInt((json.balances ?? []).find((b) => b.denom === "uakt")?.amount ?? "0");
}

const attempt = async (fn) => {
  try {
    return { ok: true, value: await fn() };
  } catch (e) {
    return { ok: false, error: e.message };
  }
};

// ---------------------------------------------------------------------------
// Read-only report
// ---------------------------------------------------------------------------
const targetUakt = parseDecimal(opts["amount-akt"] ?? "1000", 6);

const perms = await attempt(() => cb.getKeyPermissions());
say("API key permissions", perms.ok ? perms.value : `could not read (${perms.error})`);
if (perms.ok && (!perms.value.canTrade || !perms.value.canTransfer)) {
  console.log("  -> --auto needs BOTH trade and transfer. Recreate the key with those permissions.");
}

const fee = await attempt(() => cb.getFeeTier());
if (!fee.ok) fail(`Could not read your fee tier: ${fee.error}`);
say("Fee tier", {
  tier: fee.value.pricingTier,
  takerFeePct: formatDecimal(fee.value.takerFeePpm, 4),
  makerFeePct: formatDecimal(fee.value.makerFeePpm, 4),
  note: "The bot's Fill-Or-Kill orders always pay the taker rate.",
});

const balances = await cb.getBalances();
say("Coinbase balances", {
  usdcAvailable: fmtUsd(balances.usdcAvailableMicro),
  usdcOnHold: fmtUsd(balances.usdcHoldMicro),
  aktAvailable: fmtAkt(balances.aktAvailableUakt),
  aktOnHold: fmtAkt(balances.aktHoldUakt),
});

const product = await cb.getProduct();
const network = await cb.getAktNetworkStatus();
say("Product and network", {
  product: product.productId,
  status: product.status,
  tradable: product.tradable,
  baseIncrementAkt: fmtAkt(product.baseIncrementUakt),
  priceIncrement: formatDecimal(product.priceIncrementMicro, 6),
  akashNetworkOnCoinbase: network ?? "unknown",
});

const buyUakt = buySizeUakt({ targetUakt, feeBufferUakt: 1_000_000n, baseStepUakt: product.baseIncrementUakt });
const book = await cb.getOrderBook({ limit: 50 });
const fill = fillFromAsks(book.asks, buyUakt);
if (!fill.ok) {
  say("Book", `Only ${fmtAkt(fill.availableUakt)} AKT visible on the ask side; cannot price ${fmtAkt(buyUakt)} AKT.`);
} else {
  const vwapCost = fill.costMicro + feeMicro(fill.costMicro, fee.value.takerFeePpm);
  say(`Buying ${fmtAkt(buyUakt)} AKT right now`, {
    bestAsk: formatDecimal(fill.bestPriceMicro, 6, 4),
    limitPriceNeeded: formatDecimal(fill.worstPriceMicro, 6, 4),
    levelsUsed: fill.levelsUsed,
    costWithFeeUsdc: fmtUsd(vwapCost),
    allInPerBridgedAkt: formatDecimal((vwapCost * 1_000_000n) / targetUakt, 6, 4),
    takerFeeUsdc: fmtUsd(feeMicro(fill.costMicro, fee.value.takerFeePpm)),
  });
  const preview = await attempt(() =>
    cb.previewFokBuy({ baseSize: formatDecimal(buyUakt, 6), limitPrice: formatDecimal(fill.worstPriceMicro, 6) }),
  );
  say("Order preview (nothing was placed)", preview.ok
    ? {
        errors: preview.value.errs ?? [],
        warnings: preview.value.warning ?? [],
        orderTotal: preview.value.order_total?.value ?? preview.value.order_total ?? null,
        commission: preview.value.commission_total?.value ?? preview.value.commission_total ?? null,
      }
    : `preview failed: ${preview.error}`);
}

if (akashAddress) {
  const bal = await attempt(akashBalanceUakt);
  say("Akash wallet", bal.ok ? { address: akashAddress, balanceAkt: fmtAkt(bal.value) } : `could not read (${bal.error})`);
}

if (opts["live-test-akt"] === undefined) {
  say("Next", "Read-only checks done. For the withdrawal test run again with --live-test-akt 3 --execute --akash-address <your address>.");
  process.exit(0);
}

// ---------------------------------------------------------------------------
// Live test: small real buy + real withdrawal
// ---------------------------------------------------------------------------
const sendUakt = parseDecimal(opts["live-test-akt"], 6);
if (sendUakt < 1_000_000n || sendUakt > 50_000_000n) fail("--live-test-akt must be between 1 and 50 AKT");
if (!akashAddress) fail("--live-test-akt needs AKASH_ADDRESS in .env or --akash-address (where the test withdrawal goes)");
const testBuyUakt = buySizeUakt({ targetUakt: sendUakt, feeBufferUakt: 2_000_000n, baseStepUakt: product.baseIncrementUakt });
const testFill = fillFromAsks(book.asks, testBuyUakt);
if (!testFill.ok) fail("The book cannot fill the test size.");
const testCost = testFill.costMicro + feeMicro(testFill.costMicro, fee.value.takerFeePpm);
if (testFill.costMicro < product.quoteMinMicro) fail(`Test order is below Coinbase's minimum of ${fmtUsd(product.quoteMinMicro)} USDC; use a larger --live-test-akt.`);

say("Live test plan", {
  buy: `${fmtAkt(testBuyUakt)} AKT, FOK limit ${formatDecimal(testFill.worstPriceMicro, 6, 4)} (about ${fmtUsd(testCost)} USDC with fee)`,
  withdraw: `${fmtAkt(sendUakt)} AKT to ${akashAddress}`,
  travelRule: travelRule ?? "not sent (pass --cb-beneficiary-name / --cb-beneficiary-country if Coinbase asks for it)",
});
if (!opts.execute) {
  say("Not executed", "Add --execute to really place this order and withdrawal.");
  process.exit(0);
}
if (balances.usdcAvailableMicro < testCost) fail(`Not enough USDC on Coinbase (${fmtUsd(balances.usdcAvailableMicro)} available).`);

const akashBefore = await akashBalanceUakt();
const clientOrderId = randomUUID();
const placedAt = Date.now();
const placed = await cb.placeFokBuy({
  clientOrderId,
  baseSize: formatDecimal(testBuyUakt, 6),
  limitPrice: formatDecimal(testFill.worstPriceMicro, 6),
});
if (placed.rejected) fail(`Order rejected: ${placed.rejected}`);
let order;
for (;;) {
  order = await cb.getOrder(placed.orderId);
  if (isTerminalOrderStatus(order.status)) break;
  if (Date.now() - placedAt > 30_000) fail(`Order ${placed.orderId} still ${order.status} after 30 s; check it in the Coinbase app.`);
  await sleep(300);
}
if (order.status !== "FILLED") fail(`Order ended ${order.status} (the book moved); nothing was bought. Run again.`);
say("Buy filled", {
  orderId: order.orderId,
  filledAkt: fmtAkt(order.filledUakt),
  costUsdc: fmtUsd(order.costMicro),
  feeUsdc: fmtUsd(order.totalFeesMicro),
  effectiveFeePct: order.filledValueMicro > 0n ? formatDecimal((order.totalFeesMicro * 1_000_000n) / order.filledValueMicro, 4) : null,
  fillSeconds: ((Date.now() - placedAt) / 1000).toFixed(1),
});

let availableAfter;
const availStart = Date.now();
for (;;) {
  availableAfter = await cb.getAktAvailableUakt();
  if (availableAfter >= balances.aktAvailableUakt + order.filledUakt) break;
  if (Date.now() - availStart > 120_000) {
    fail(`Bought AKT is still not available after 120 s (available ${fmtAkt(availableAfter)}). A HOLD applies: the sequential flow will not work as is.`);
  }
  await sleep(1_000);
}
const holdSeconds = (Date.now() - availStart) / 1000;

const idem = randomUUID();
const sendAt = Date.now();
let sent;
try {
  sent = await cb.sendAkt({ idem, to: akashAddress, amountUakt: sendUakt });
} catch (e) {
  fail(`Withdrawal rejected: ${e.message}\n` +
    "If this mentions two_factor_required, API-key sends need 2FA on your account and --auto cannot withdraw by itself.\n" +
    "If it mentions travel rule data, pass --cb-beneficiary-name and --cb-beneficiary-country.\n" +
    `The ${fmtAkt(order.filledUakt)} AKT you bought are still on Coinbase.`);
}
say("Withdrawal submitted", { coinbaseTxId: sent.txId, status: sent.status, idem });

let arrivedAt = null;
let akashAfter = akashBefore;
let lastTx = sent;
while (Date.now() - sendAt < 30 * 60_000) {
  const bal = await attempt(akashBalanceUakt);
  if (bal.ok && bal.value > akashBefore) {
    arrivedAt = Date.now();
    akashAfter = bal.value;
    break;
  }
  const tx = await attempt(() => cb.getSend(sent.txId));
  if (tx.ok) {
    lastTx = tx.value;
    if (isFailedSendStatus(lastTx.status)) fail(`Coinbase withdrawal ended as "${lastTx.status}".`);
  }
  process.stdout.write(`\r  waiting for arrival... ${Math.round((Date.now() - sendAt) / 1000)}s (Coinbase status: ${lastTx.status})   `);
  await sleep(2_000);
}
process.stdout.write("\n");
if (arrivedAt === null) fail("The withdrawal did not arrive within 30 minutes. Check the Coinbase app; the idempotency key above identifies it.");

await sleep(3_000);
const finalTx = (await attempt(() => cb.getSend(sent.txId))).value ?? lastTx;
const cbAfter = await cb.getBalances();
const received = akashAfter - akashBefore;
const debited = availableAfter - cbAfter.aktAvailableUakt - cbAfter.aktHoldUakt;
const latencySec = Math.round((arrivedAt - sendAt) / 1000);

say("RESULT", {
  apiWithdrawalWorks: true,
  holdOnFreshAktSeconds: holdSeconds.toFixed(1),
  withdrawalLatencySeconds: latencySec,
  sentAkt: fmtAkt(sendUakt),
  receivedOnAkashAkt: fmtAkt(received),
  debitedOnCoinbaseAkt: fmtAkt(debited),
  networkFeeAkt: fmtAkt(debited > received ? debited - received : 0n),
  feeModel: received === sendUakt ? "fee charged ON TOP of the amount (the bot's assumption)" : "fee DEDUCTED from the amount: tell the bot, it must send more than it bridges",
  coinbaseReportedFee: finalTx.networkFee,
  akashTxHash: finalTx.networkHash,
});
say("Use these with the bot", [
  `--withdraw-latency-sec ${latencySec}   (shadow mode follow-up delay)`,
  `--withdraw-fee-buffer-akt ${fmtAkt(debited > received ? (debited - received) * 2n : 1_000_000n)}   (twice the observed fee)`,
  `--taker-fee-pct is read from your account automatically (${formatDecimal(fee.value.takerFeePpm, 4)}%)`,
].join("\n"));
