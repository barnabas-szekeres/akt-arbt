import { test } from "node:test";
import assert from "node:assert/strict";
import {
  BPS,
  buySizeUakt,
  evaluateEntry,
  feeMicro,
  fillFromAsks,
  formatDecimal,
  gatePasses,
  minOutForSlippage,
  normalizeAsks,
  notionalMicro,
  parseDecimal,
  pctToPpm,
  rateToPpm,
  roundDownTo,
  roundUpTo,
  swapSendable,
} from "../arb_math.mjs";

// Coinbase AKT-USDC ask ladder captured live on 2026-12-05 22:15 UTC.
const LIVE_ASKS = normalizeAsks([
  { price: "0.3825", size: "12.36" },
  { price: "0.3827", size: "153.62" },
  { price: "0.3828", size: "713.06" },
  { price: "0.3829", size: "1550.24" },
  { price: "0.383", size: "1503.06" },
  { price: "0.3831", size: "163.93" },
]);
const AKT = 1_000_000n;

test("parseDecimal scales exactly and rejects junk", () => {
  assert.equal(parseDecimal("0.3825"), 382_500n);
  assert.equal(parseDecimal("1000"), 1_000_000_000n);
  assert.equal(parseDecimal("12.36", 2), 1236n);
  assert.equal(parseDecimal("-1.5"), -1_500_000n);
  assert.equal(parseDecimal("5.", 2), 500n);
  for (const bad of ["", "abc", "1e3", "1,5", "0x10", "NaN", " "]) {
    assert.throws(() => parseDecimal(bad), /Invalid decimal/, `should reject "${bad}"`);
  }
});

test("parseDecimal rounding modes for excess digits", () => {
  assert.throws(() => parseDecimal("0.1234567"), /more than 6/);
  assert.equal(parseDecimal("0.1234567", 6, "floor"), 123_456n);
  assert.equal(parseDecimal("0.1234567", 6, "ceil"), 123_457n);
  assert.equal(parseDecimal("0.1234560", 6, "error"), 123_456n, "trailing zeros are not excess");
});

test("formatDecimal round-trips and trims", () => {
  assert.equal(formatDecimal(382_900n), "0.3829");
  assert.equal(formatDecimal(1_001_000_000n), "1001");
  assert.equal(formatDecimal(1_001_500_000n, 6, 2), "1001.50");
  assert.equal(formatDecimal(-5n), "-0.000005");
  for (const s of ["0.3825", "1001.5", "0.000001", "123456.654321"]) {
    assert.equal(formatDecimal(parseDecimal(s)), s);
  }
});

test("increment rounding", () => {
  assert.equal(roundDownTo(1_001_234_567n, 10_000n), 1_001_230_000n);
  assert.equal(roundUpTo(1_001_234_567n, 10_000n), 1_001_240_000n);
  assert.equal(roundUpTo(1_001_230_000n, 10_000n), 1_001_230_000n);
  assert.equal(buySizeUakt({ targetUakt: 1000n * AKT, feeBufferUakt: 1n * AKT }), 1001n * AKT);
  assert.equal(buySizeUakt({ targetUakt: 1000n * AKT, feeBufferUakt: 123_456n }), 1_000_130_000n);
});

test("fee rate parsing", () => {
  assert.equal(rateToPpm("0.006"), 6000n);
  assert.equal(rateToPpm("0.0010"), 1000n);
  assert.equal(pctToPpm("0.6"), 6000n);
  assert.equal(pctToPpm("1.2"), 12_000n);
  assert.throws(() => pctToPpm("60"), /Implausible/);
  assert.throws(() => rateToPpm("0.6"), /Implausible/);
});

test("notional and fee round up (against us)", () => {
  assert.equal(notionalMicro(12_360_000n, 382_500n), 4_727_700n); // 12.36 * 0.3825 exactly
  assert.equal(notionalMicro(1n, 382_500n), 1n); // dust still costs something
  assert.equal(feeMicro(382_792_032n, 6000n), 2_296_753n); // 2.296752192 -> up
});

test("fillFromAsks walks the live ladder for 1000 AKT across 4 levels", () => {
  const fill = fillFromAsks(LIVE_ASKS, 1000n * AKT);
  assert.equal(fill.ok, true);
  assert.equal(fill.levelsUsed, 4);
  assert.equal(fill.bestPriceMicro, 382_500n);
  assert.equal(fill.worstPriceMicro, 382_900n);
  // 12.36*0.3825 + 153.62*0.3827 + 713.06*0.3828 + 120.96*0.3829
  assert.equal(fill.costMicro, 4_727_700n + 58_790_374n + 272_959_368n + 46_315_584n);
});

test("fillFromAsks reports a thin book instead of guessing", () => {
  const fill = fillFromAsks(LIVE_ASKS, 10_000n * AKT);
  assert.equal(fill.ok, false);
  assert.equal(fill.availableUakt, 4_096_270_000n);
  assert.deepEqual(fillFromAsks([], 1n * AKT), { ok: false, availableUakt: 0n });
});

test("normalizeAsks sorts and drops empty levels", () => {
  const asks = normalizeAsks([
    { price: "0.4", size: "1" },
    { price: "0.3", size: "0" },
    { price: "0.35", size: "2" },
  ]);
  assert.deepEqual(asks.map((a) => a.priceMicro), [350_000n, 400_000n]);
});

test("evaluateEntry prices the whole fill at the limit level", () => {
  const ev = evaluateEntry({
    asks: LIVE_ASKS,
    buyUakt: 1001n * AKT,
    takerFeePpm: 6000n,
    outMicro: 395_000_000n,
    fixedCostsMicro: 150_000n,
    minProfitMicro: 3_000_000n,
    cushionBps: 100n,
  });
  assert.equal(ev.limitPriceMicro, 382_900n);
  const worstNotional = notionalMicro(1001n * AKT, 382_900n);
  assert.equal(ev.worstCostMicro, worstNotional + feeMicro(worstNotional, 6000n) + 150_000n);
  assert.ok(ev.expectedCostMicro < ev.worstCostMicro, "VWAP cost is below the all-at-limit cost");
  assert.equal(ev.ok, true);
  assert.equal(ev.worstNetMicro, minOutForSlippage(395_000_000n, 100n) - ev.worstCostMicro);
});

test("evaluateEntry refuses the live market of 2026-12-05 (negative premium)", () => {
  const ev = evaluateEntry({
    asks: LIVE_ASKS,
    buyUakt: 1001n * AKT,
    takerFeePpm: 6000n,
    outMicro: 381_952_693n, // live Jupiter quote for 1000 AKT
    minProfitMicro: 3_000_000n,
    cushionBps: 100n,
  });
  assert.equal(ev.ok, false);
  assert.equal(ev.reason, "not_profitable");
  assert.ok(ev.expectedNetMicro < 0n);
});

test("evaluateEntry reasons: depth, notional cap, minimum premium", () => {
  const base = { asks: LIVE_ASKS, takerFeePpm: 6000n, outMicro: 400_000_000n, cushionBps: 100n };
  assert.equal(evaluateEntry({ ...base, buyUakt: 9000n * AKT }).reason, "insufficient_depth");
  assert.equal(
    evaluateEntry({ ...base, buyUakt: 1001n * AKT, maxNotionalMicro: 300_000_000n }).reason,
    "above_max_notional",
  );
  assert.equal(
    evaluateEntry({ ...base, buyUakt: 1001n * AKT, minPremiumBps: 900n }).reason,
    "premium_below_minimum",
  );
  assert.equal(evaluateEntry({ ...base, buyUakt: 1001n * AKT }).ok, true);
});

test("a higher taker fee flips the same market from buy to no-buy", () => {
  const base = {
    asks: LIVE_ASKS,
    buyUakt: 1001n * AKT,
    outMicro: 392_500_000n,
    minProfitMicro: 3_000_000n,
    cushionBps: 100n,
  };
  assert.equal(evaluateEntry({ ...base, takerFeePpm: 1000n }).ok, true, "0.1% (what the old bot assumed)");
  assert.equal(evaluateEntry({ ...base, takerFeePpm: 12_000n }).ok, false, "1.2% entry tier");
});

// Regression for the old floor bug: preflight passed, the one-way deposit went
// out, and then the bot's own floor refused the swap at an unchanged price.
test("property: gate passed => swap sendable at an unchanged quote", () => {
  let seed = 42n;
  const rnd = (mod) => {
    seed = (seed * 6364136223846793005n + 1442695040888963407n) % (1n << 64n);
    return (seed >> 16n) % mod;
  };
  let passed = 0;
  for (let i = 0; i < 20_000; i++) {
    const costMicro = 100_000_000n + rnd(900_000_000n);
    const outMicro = (costMicro * (9_700n + rnd(700n))) / BPS; // -3% .. +4% around cost
    const slippageBps = 1n + rnd(100n);
    const cushionBps = slippageBps + rnd(150n); // config enforces cushion >= slippage
    const minProfitMicro = rnd(5_000_000n);
    if (!gatePasses({ outMicro, costMicro, minProfitMicro, cushionBps })) continue;
    passed++;
    // Jupiter computes otherAmountThreshold as out * (1 - slippage); round down to be pessimistic.
    const thresholdMicro = minOutForSlippage(outMicro, slippageBps);
    assert.ok(
      swapSendable({ thresholdMicro, floorMicro: costMicro }),
      `gate passed but swap blocked: out=${outMicro} cost=${costMicro} slip=${slippageBps} cushion=${cushionBps}`,
    );
  }
  assert.ok(passed > 1000, `property exercised only ${passed} passing cases`);
});

test("the old floor formula would have blocked a swap the old preflight allowed", () => {
  // 1000 AKT bought at 0.3770, Solana quote 381.90 USDC: premium 1.30%, net $4.90 -> old preflight OK.
  const costOld = 377_000_000n;
  const out = 381_900_000n;
  const oldMinOut = minOutForSlippage(out, 100n); // 100 bps slippage
  const oldFloor = (costOld * 1002n) / 1000n + 500_000n; // cost * 1.002 + 0.5
  assert.ok(oldMinOut < oldFloor, "old behaviour: deposit sent, then swap refused at the same price");
  // New rule: the same market is simply not entered unless the cushion holds...
  assert.equal(gatePasses({ outMicro: out, costMicro: costOld, minProfitMicro: 3_000_000n, cushionBps: 100n }), false);
  // ...and whenever it is entered, the swap is sendable.
  const out2 = 385_000_000n;
  assert.equal(gatePasses({ outMicro: out2, costMicro: costOld, minProfitMicro: 3_000_000n, cushionBps: 100n }), true);
  assert.ok(swapSendable({ thresholdMicro: minOutForSlippage(out2, 50n), floorMicro: costOld }));
});
