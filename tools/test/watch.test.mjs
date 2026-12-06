import { test } from "node:test";
import assert from "node:assert/strict";
import { normalizeAsks } from "../arb_math.mjs";
import { evaluateBridge, inventoryViolations } from "../bridge_checks.mjs";
import { watchForEntry } from "../watch.mjs";

const AKT = 1_000_000n;
const BOOK = { asks: normalizeAsks([{ price: "0.3829", size: "5000" }]) };
const PARAMS = {
  pollMs: 1000,
  jupPollMs: 2500,
  confirmTicks: 2,
  buyUakt: 1001n * AKT,
  takerFeePpm: 6000n,
  fixedCostsMicro: 150_000n,
  minNetMicro: 3_000_000n,
  cushionBps: 100n,
  minPremiumBps: 0n,
  maxNotionalMicro: 450_000_000n,
  maxImpactBps: 250,
  maxConsecutiveErrors: 5,
};
// cost at limit: 1001 * 0.3829 = 383.2829 + 0.6% + 0.15 = 385.732598 -> needs out >= (385.73 + 3) / 0.99 = 392.66
const GOOD_OUT = 395_000_000n;
const BAD_OUT = 388_000_000n;

/** Scripted world on a virtual clock. `outAt(now)` and `healthAt(now)` describe it. */
function harness({ outAt = () => GOOD_OUT, impactAt = () => 55, healthAt = () => ({ ok: true, failed: [] }), bookAt = () => BOOK, stopAt = Infinity } = {}) {
  const h = { now: 1_000_000, quotes: 0, books: 0, healths: 0, logs: [], ticks: [] };
  h.deps = {
    params: PARAMS,
    now: () => h.now,
    sleep: async (ms) => {
      h.now += ms;
    },
    log: (step, msg) => h.logs.push(msg),
    shouldStop: () => h.now >= stopAt,
    getBook: async () => {
      h.books += 1;
      h.now += 20;
      const b = bookAt(h.now);
      if (b instanceof Error) throw b;
      return b;
    },
    getQuote: async () => {
      h.quotes += 1;
      h.now += 30;
      const out = outAt(h.now);
      if (out instanceof Error) throw out;
      return { outMicro: out, priceImpactBps: impactAt(h.now), fetchedAtMs: h.now };
    },
    getHealth: async () => {
      h.healths += 1;
      return healthAt(h.now);
    },
    onTick: async (t) => h.ticks.push({ good: t.good, streak: t.streak, blockers: t.blockers }),
  };
  return h;
}

test("fires after the required consecutive profitable looks, on a freshly fetched quote", async () => {
  const h = harness();
  const signal = await watchForEntry(h.deps);
  assert.equal(signal.ev.ok, true);
  assert.equal(signal.ev.limitPriceMicro, 382_900n);
  assert.equal(signal.quote.outMicro, GOOD_OUT);
  assert.deepEqual(h.ticks.map((t) => t.streak), [1, 2]);
  assert.equal(h.books, 2);
  assert.equal(h.quotes, 2, "one polled quote (still fresh on tick 2) + the last-look quote");
  assert.equal(signal.quote.fetchedAtMs, h.now, "the returned quote is the last-look one");
});

test("never fires while the round trip is not profitable", async () => {
  const h = harness({ outAt: () => BAD_OUT, stopAt: 1_000_000 + 30_000 });
  assert.equal(await watchForEntry(h.deps), null);
  assert.ok(h.ticks.length >= 25);
  assert.ok(h.ticks.every((t) => !t.good && t.blockers.includes("not_profitable")));
});

test("one bad look resets the streak", async () => {
  // looks happen once a second: good, bad, good, good, good -> fires only at the 5th look
  const start = 1_000_000;
  const h = harness({ outAt: (now) => (now >= start + 1_000 && now < start + 2_000 ? BAD_OUT : GOOD_OUT) });
  h.deps.params = { ...PARAMS, jupPollMs: 500, confirmTicks: 3 };
  const signal = await watchForEntry(h.deps);
  assert.equal(signal.ev.ok, true);
  const streaks = h.ticks.map((t) => t.streak);
  assert.ok(streaks.includes(0), "a bad look happened");
  const lastZero = streaks.lastIndexOf(0);
  assert.deepEqual(streaks.slice(lastZero + 1), [1, 2, 3], "the streak was rebuilt from scratch after it");
});

test("a signal that the last-look quote does not confirm is dropped", async () => {
  let calls = 0;
  const h = harness({
    outAt: () => {
      calls += 1;
      return calls === 2 ? BAD_OUT : GOOD_OUT; // the first last-look quote is bad
    },
  });
  const signal = await watchForEntry(h.deps);
  assert.equal(signal.ev.ok, true);
  assert.ok(h.logs.some((l) => l.includes("not confirmed by the fresh quote")));
  assert.ok(h.ticks.length > 2, "it had to build a new streak");
});

test("failing bridge health blocks the signal even when the price is right", async () => {
  const h = harness({ healthAt: () => ({ ok: false, failed: ["solanaBridgeEnabled"] }), stopAt: 1_000_000 + 10_000 });
  assert.equal(await watchForEntry(h.deps), null);
  assert.ok(h.ticks.every((t) => t.blockers.some((b) => b.includes("solanaBridgeEnabled"))));
});

test("excessive price impact blocks the signal", async () => {
  const h = harness({ impactAt: () => 400, stopAt: 1_000_000 + 10_000 });
  assert.equal(await watchForEntry(h.deps), null);
  assert.ok(h.ticks.every((t) => t.blockers.includes("price_impact")));
});

test("a thin book blocks the signal", async () => {
  const thin = { asks: normalizeAsks([{ price: "0.3829", size: "400" }]) };
  const h = harness({ bookAt: () => thin, stopAt: 1_000_000 + 5_000 });
  assert.equal(await watchForEntry(h.deps), null);
  assert.ok(h.ticks.every((t) => t.blockers.includes("insufficient_depth")));
});

test("quotes are polled at their own slower cadence, health every 30 s", async () => {
  const h = harness({ outAt: () => BAD_OUT, stopAt: 1_000_000 + 60_000 });
  await watchForEntry(h.deps);
  assert.ok(h.books >= 55 && h.books <= 61, `books=${h.books}`);
  assert.ok(h.quotes >= 18 && h.quotes <= 22, `quotes=${h.quotes} (every 3rd tick at 2.5 s cadence)`);
  assert.equal(h.healths, 2);
});

test("transient errors reset the streak and are tolerated; persistent ones stop the loop", async () => {
  let n = 0;
  const flaky = harness({
    bookAt: () => {
      n += 1;
      return n === 2 ? new Error("ECONNRESET") : BOOK;
    },
  });
  const signal = await watchForEntry(flaky.deps);
  assert.equal(signal.ev.ok, true);
  assert.ok(flaky.logs.some((l) => l.includes("transient error (1/5): ECONNRESET")));

  const dead = harness({ bookAt: () => new Error("HTTP 503") });
  await assert.rejects(watchForEntry(dead.deps), /gave up after 5 consecutive errors; last: HTTP 503/);
});

test("stop request ends the watch without a signal", async () => {
  const h = harness({ stopAt: 0 });
  assert.equal(await watchForEntry(h.deps), null);
  assert.equal(h.books, 0);
});

// ---------------------------------------------------------------------------
// bridge_checks
// ---------------------------------------------------------------------------
const SNAPSHOT = {
  akState: {
    enabled: true,
    walletUakt: 1020n * AKT,
    minPerTxUakt: 1000n * AKT,
    maxPerTxUakt: 1_000_000n * AKT,
    acctRemainingUakt: 1_000_000n * AKT,
    globalRemainingUakt: 9_000_000n * AKT,
  },
  solBridge: { bridgeEnabled: true, perTransferMaxUakt: 1_000_000n * AKT, remainingTodayUakt: 9_000_000n * AKT },
  solWallet: { sinkRecipientValid: true, solLamports: 20_000_000 },
};

test("bridge checks: all green for a funded wallet", () => {
  const r = evaluateBridge(SNAPSHOT, 1000n * AKT, { requireBalance: true, minSolLamports: 8_000_000n });
  assert.equal(r.ok, true);
  assert.deepEqual(r.failed, []);
  assert.equal(Object.keys(r.checks).length, 9);
});

test("bridge checks: each failure is named", () => {
  const opts = { requireBalance: true, minSolLamports: 8_000_000n };
  const fail = (patch, amount = 1000n * AKT) =>
    evaluateBridge(
      {
        akState: { ...SNAPSHOT.akState, ...patch.akState },
        solBridge: { ...SNAPSHOT.solBridge, ...patch.solBridge },
        solWallet: { ...SNAPSHOT.solWallet, ...patch.solWallet },
      },
      amount,
      opts,
    ).failed;
  assert.deepEqual(fail({ akState: { enabled: false } }), ["akashSinkEnabled"]);
  assert.deepEqual(fail({ solBridge: { bridgeEnabled: false } }), ["solanaBridgeEnabled"]);
  assert.deepEqual(fail({ solWallet: { sinkRecipientValid: false } }), ["solanaRecipientValid"]);
  assert.deepEqual(fail({}, 999n * AKT), ["amountAboveMin"]);
  assert.deepEqual(fail({ solBridge: { perTransferMaxUakt: 500n * AKT } }), ["amountBelowMax"]);
  assert.deepEqual(fail({ akState: { acctRemainingUakt: 10n * AKT } }), ["akashQuotaHeadroomOk"]);
  assert.deepEqual(fail({ solBridge: { remainingTodayUakt: 0n } }), ["solanaCapHeadroomOk"]);
  assert.deepEqual(fail({ solWallet: { solLamports: 1_000 } }), ["solanaGasEnough"]);
  assert.deepEqual(fail({ akState: { walletUakt: 1000n * AKT } }), ["akashBalanceEnough"], "amount + gas reserve is needed");
});

test("bridge checks: before buying only the gas reserve is required on Akash", () => {
  const snap = { ...SNAPSHOT, akState: { ...SNAPSHOT.akState, walletUakt: 20n * AKT } };
  assert.equal(evaluateBridge(snap, 1000n * AKT, { requireBalance: false, minSolLamports: 8_000_000n }).ok, true);
  const empty = { ...SNAPSHOT, akState: { ...SNAPSHOT.akState, walletUakt: 50_000n } };
  assert.deepEqual(evaluateBridge(empty, 1000n * AKT, { requireBalance: false, minSolLamports: 8_000_000n }).failed, ["akashGasEnough"]);
});

test("inventory invariants: any leftover AKT or a double-sized USDC balance blocks a new buy", () => {
  const clean = {
    cbAktUakt: 900_000n,
    cbAktDustMaxUakt: 100n * AKT,
    akashWalletUakt: 20n * AKT,
    sinkMinUakt: 1000n * AKT,
    solAktUakt: 0n,
    cbUsdcMicro: 500_000_000n,
    orderNotionalMicro: 383_000_000n,
  };
  assert.deepEqual(inventoryViolations(clean), []);
  assert.match(inventoryViolations({ ...clean, cbAktUakt: 1001n * AKT })[0], /earlier buy was not withdrawn/);
  assert.match(inventoryViolations({ ...clean, akashWalletUakt: 1020n * AKT })[0], /earlier cycle is unfinished/);
  assert.match(inventoryViolations({ ...clean, solAktUakt: 1000n * AKT })[0], /has not been sold/);
  assert.match(inventoryViolations({ ...clean, cbUsdcMicro: 800_000_000n })[0], /could fund two orders/);
  assert.deepEqual(inventoryViolations({ ...clean, cbUsdcMicro: 800_000_000n, allowLargeUsdcBalance: true }), []);
});
