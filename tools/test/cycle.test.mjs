import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CycleHaltedError, resumeHalted, runCycle } from "../cycle.mjs";
import { createStateStore } from "../state_store.mjs";
import { autoIntent, CrashError, createWorld } from "./fake_world.mjs";

const AKT = 1_000_000n;
const big = (v) => BigInt(v);

function setup(worldOverrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), "arb-cycle-"));
  const file = join(dir, "arb_state.json");
  const w = createWorld(worldOverrides);
  const open = () => {
    const store = createStateStore({ file, now: () => new Date(w.nowMs) });
    store.load();
    return store;
  };
  return { w, file, open, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

/** Run like the real bot would: each loop iteration is one process lifetime; a crash ends it. */
async function runWithRestarts(ctx, timing = {}, { onRestart = null, maxRestarts = 10 } = {}) {
  for (let restarts = 0; restarts <= maxRestarts; restarts++) {
    const store = ctx.open();
    try {
      const state = await runCycle(ctx.w.ports(store), timing);
      return { state, restarts };
    } catch (e) {
      if (!(e instanceof CrashError)) throw e;
      ctx.w.crash = ctx.w.nextCrash ?? null;
      ctx.w.nextCrash = null;
      if (onRestart) onRestart(ctx.w);
    }
  }
  throw new Error("too many restarts");
}

function assertExactlyOnce(w, state, label = "") {
  const c = w.counters;
  assert.equal(state.phase, "DONE", `${label} phase`);
  assert.deepEqual(
    { buys: c.buys, withdrawals: c.withdrawals, deposits: c.deposits, swaps: c.swaps, returns: c.returns },
    { buys: 1, withdrawals: 1, deposits: 1, swaps: 1, returns: 1 },
    `${label} every effect exactly once`,
  );
  const out = big(state.swap.outMicro);
  assert.ok(out >= big(state.floorMicro), `${label} sold at ${out}, floor ${state.floorMicro}`);
  assert.equal(w.returnedMicro, out, `${label} all proceeds returned`);
  assert.equal(w.solAktUakt, 0n, `${label} no AKT left on Solana`);
  assert.equal(w.solUsdcMicro, 0n, `${label} no USDC left on Solana`);
  assert.equal(w.akashBalanceUakt, 20n * AKT - w.akashGasFeeUakt, `${label} Akash wallet back to its gas reserve`);
  assert.equal(w.cbAktUakt, 1001n * AKT - 1000n * AKT - w.withdrawFeeUakt, `${label} only fee-buffer dust on Coinbase`);
  assert.equal(big(state.netMicro), out - big(state.costMicro), `${label} net`);
}

function assertNothingHappened(w, state, label = "") {
  assert.equal(state.phase, "ABORTED", `${label} phase`);
  assert.deepEqual(
    { ...w.counters, buyPosts: 0, sendPosts: 0, broadcasts: 0 },
    { buys: 0, withdrawals: 0, deposits: 0, swaps: 0, returns: 0, buyPosts: 0, sendPosts: 0, broadcasts: 0 },
    `${label} no effects`,
  );
  assert.equal(w.cbUsdcMicro, 1_000_000_000n, `${label} USDC untouched`);
}

// ---------------------------------------------------------------------------
// Happy path
// ---------------------------------------------------------------------------
test("auto cycle runs end to end and every effect happens exactly once", async () => {
  const ctx = setup();
  ctx.open().begin(autoIntent(ctx.w));
  const { state, restarts } = await runWithRestarts(ctx);
  assert.equal(restarts, 0);
  assertExactlyOnce(ctx.w, state);
  assert.equal(state.deposit.sinkId.canonical, `akash1owner/${state.deposit.height}/3`, "transfer id comes from the tx, not a guess");
  assert.equal(state.costMicro, "385582598"); // 1001 * 0.3829 = 383.2829, + 0.6% fee (rounded up)
  assert.equal(state.floorMicro, state.costMicro);
  ctx.cleanup();
});

// ---------------------------------------------------------------------------
// Crash injection: kill the process at every single port call, before and after the effect
// ---------------------------------------------------------------------------
test("crash at any point, then resume: still exactly one of everything", async () => {
  const clean = setup();
  clean.open().begin(autoIntent(clean.w));
  await runWithRestarts(clean);
  const totalCalls = clean.w.callNo;
  clean.cleanup();
  assert.ok(totalCalls > 100, `clean run made ${totalCalls} port calls`);

  let scenarios = 0;
  for (let at = 1; at <= totalCalls; at++) {
    for (const when of ["before", "after"]) {
      const ctx = setup();
      ctx.open().begin(autoIntent(ctx.w));
      ctx.w.crash = { at, when };
      const { state, restarts } = await runWithRestarts(ctx);
      assert.equal(restarts, 1, `crash ${when} #${at} should cause exactly one restart`);
      assertExactlyOnce(ctx.w, state, `crash ${when} call #${at}:`);
      ctx.cleanup();
      scenarios++;
    }
  }
  assert.equal(scenarios, totalCalls * 2);
});

test("crash at any point, come back 10 minutes later: exactly once, or cleanly nothing", async () => {
  const clean = setup();
  clean.open().begin(autoIntent(clean.w));
  await runWithRestarts(clean);
  const totalCalls = clean.w.callNo;
  clean.cleanup();

  let done = 0;
  let aborted = 0;
  for (let at = 1; at <= totalCalls; at++) {
    for (const when of ["before", "after"]) {
      const ctx = setup();
      ctx.open().begin(autoIntent(ctx.w));
      ctx.w.crash = { at, when };
      const { state } = await runWithRestarts(ctx, {}, {
        onRestart: (w) => {
          w.nowMs += 10 * 60_000;
          w.advance();
        },
      });
      if (state.phase === "ABORTED") {
        // Only possible when the order never reached the exchange: a stale intent is never placed late.
        assertNothingHappened(ctx.w, state, `crash ${when} call #${at} + outage:`);
        aborted++;
      } else {
        assertExactlyOnce(ctx.w, state, `crash ${when} call #${at} + outage:`);
        done++;
      }
      ctx.cleanup();
    }
  }
  assert.equal(aborted, 1, "only a crash before the very first order POST leaves nothing bought");
  assert.equal(done, totalCalls * 2 - 1);
});

test("two crashes in one cycle: still exactly once", async () => {
  const clean = setup();
  clean.open().begin(autoIntent(clean.w));
  await runWithRestarts(clean);
  const totalCalls = clean.w.callNo;
  clean.cleanup();

  let seed = 7;
  const rnd = (n) => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed % n;
  };
  for (let i = 0; i < 300; i++) {
    const ctx = setup();
    ctx.open().begin(autoIntent(ctx.w));
    const first = 1 + rnd(totalCalls);
    ctx.w.crash = { at: first, when: rnd(2) ? "before" : "after" };
    ctx.w.nextCrash = { at: first + 1 + rnd(40), when: rnd(2) ? "before" : "after" };
    const { state } = await runWithRestarts(ctx);
    assertExactlyOnce(ctx.w, state, `double crash #${i} (first at ${first}):`);
    ctx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// Buy leg
// ---------------------------------------------------------------------------
test("a stale buy intent is never placed after a long outage", async () => {
  const ctx = setup();
  ctx.open().begin(autoIntent(ctx.w));
  ctx.w.nowMs += 60_000;
  const { state } = await runWithRestarts(ctx);
  assertNothingHappened(ctx.w, state);
  assert.match(state.abortReason, /expired without an order/);
  ctx.cleanup();
});

test("a killed FOK order aborts the cycle with nothing bought", async () => {
  const ctx = setup({ askPriceMicro: 383_500n }); // market moved above our limit
  ctx.open().begin(autoIntent(ctx.w));
  const { state } = await runWithRestarts(ctx);
  assert.equal(state.phase, "ABORTED");
  assert.match(state.abortReason, /CANCELLED/);
  assert.equal(ctx.w.counters.buys, 0);
  assert.equal(ctx.w.counters.withdrawals, 0);
  assert.equal(ctx.w.cbUsdcMicro, 1_000_000_000n);
  ctx.cleanup();
});

test("a rejected order (insufficient USDC) aborts cleanly", async () => {
  const ctx = setup({ cbUsdcMicro: 100_000_000n });
  ctx.open().begin(autoIntent(ctx.w));
  const { state } = await runWithRestarts(ctx);
  assert.equal(state.phase, "ABORTED");
  assert.match(state.abortReason, /INSUFFICIENT_FUND/);
  ctx.cleanup();
});

test("a partial fill halts instead of bridging an unexpected amount", async () => {
  const ctx = setup({ fokPartial: true });
  ctx.open().begin(autoIntent(ctx.w));
  await assert.rejects(runWithRestarts(ctx), CycleHaltedError);
  const st = ctx.open().state;
  assert.equal(st.phase, "HALTED_NEEDS_OPERATOR");
  assert.equal(st.haltedFrom, "BUY_SUBMITTED");
  assert.match(st.haltReason, /unexpected fill/);
  assert.equal(ctx.w.counters.withdrawals, 0);
  ctx.cleanup();
});

test("lost order response + lagging order list: waits for the listing, does not buy twice or halt", async () => {
  const ctx = setup({ orderListLagMs: 10_000 });
  ctx.open().begin(autoIntent(ctx.w));
  ctx.w.crash = { at: 1, when: "after" }; // the POST went through, the response never arrived
  const { state } = await runWithRestarts(ctx, {}, { onRestart: (w) => (w.nowMs += 8_000) });
  assertExactlyOnce(ctx.w, state);
  assert.equal(ctx.w.counters.buyPosts, 1, "the order was not re-submitted once the decision was stale");
  ctx.cleanup();
});

test("order filled but never listed: halts on the balance evidence instead of declaring 'nothing bought'", async () => {
  const ctx = setup({ orderListLagMs: 10 * 3_600_000 });
  ctx.open().begin(autoIntent(ctx.w));
  ctx.w.crash = { at: 1, when: "after" };
  await assert.rejects(
    runWithRestarts(ctx, {}, { onRestart: (w) => (w.nowMs += 30_000) }),
    CycleHaltedError,
  );
  const st = ctx.open().state;
  assert.equal(st.haltedFrom, "BUY_SUBMITTED");
  assert.match(st.haltReason, /no order with client id/);
  assert.equal(ctx.w.counters.buys, 1);
  assert.equal(ctx.w.counters.buyPosts, 1);
  ctx.cleanup();
});

// ---------------------------------------------------------------------------
// Withdrawal leg
// ---------------------------------------------------------------------------
test("a 2FA demand on the withdrawal halts with the AKT still on Coinbase", async () => {
  const ctx = setup({ sendRejects: "HTTP 402 two_factor_required" });
  ctx.open().begin(autoIntent(ctx.w));
  await assert.rejects(runWithRestarts(ctx), CycleHaltedError);
  const st = ctx.open().state;
  assert.equal(st.haltedFrom, "WITHDRAW_SUBMITTED");
  assert.match(st.haltReason, /two_factor_required/);
  assert.equal(ctx.w.cbAktUakt, 1001n * AKT);
  assert.equal(ctx.w.counters.deposits, 0);
  ctx.cleanup();
});

test("a hold on freshly bought AKT halts instead of waiting forever", async () => {
  const ctx = setup({ aktHoldMs: 3_600_000 });
  ctx.open().begin(autoIntent(ctx.w));
  await assert.rejects(runWithRestarts(ctx), CycleHaltedError);
  const st = ctx.open().state;
  assert.equal(st.haltedFrom, "BUY_FILLED");
  assert.match(st.haltReason, /hold may apply/);
  assert.equal(ctx.w.counters.sendPosts, 0);
  ctx.cleanup();
});

test("resume after a halt continues from the halted phase with the same idempotency key", async () => {
  const ctx = setup({ sendRejects: "HTTP 402 two_factor_required" });
  ctx.open().begin(autoIntent(ctx.w));
  await assert.rejects(runWithRestarts(ctx), CycleHaltedError);
  const idem = ctx.open().state.withdraw.idem;

  await assert.rejects(runCycle(ctx.w.ports(ctx.open())), CycleHaltedError, "a halted cycle does not run by itself");

  ctx.w.sendRejects = null; // operator fixed the cause
  const store = ctx.open();
  resumeHalted(store);
  assert.equal(store.state.phase, "WITHDRAW_SUBMITTED");
  const state = await runCycle(ctx.w.ports(store));
  assertExactlyOnce(ctx.w, state);
  assert.equal(state.withdraw.idem, idem, "never a new idempotency key");
  ctx.cleanup();
});

// ---------------------------------------------------------------------------
// Gate (last reversible point)
// ---------------------------------------------------------------------------
test("gate holds the AKT on Akash while the premium is gone, and bridges once it is back", async () => {
  const ctx = setup();
  const t0 = ctx.w.nowMs;
  ctx.w.priceMicroPerAkt = (now) => (now < t0 + 400_000 ? 384_000n : 392_000n);
  ctx.open().begin(autoIntent(ctx.w));
  const { state } = await runWithRestarts(ctx);
  assertExactlyOnce(ctx.w, state);
  assert.ok(Number(state.deposit.signedAtMs) >= t0 + 400_000, "deposit was signed only after the premium returned");
  assert.ok(ctx.w.logs.some((l) => l.includes("gate closed")));
  ctx.cleanup();
});

test("gate never opens: halts with the AKT safely on Akash, nothing bridged", async () => {
  const ctx = setup();
  ctx.w.priceMicroPerAkt = () => 384_000n;
  ctx.open().begin(autoIntent(ctx.w));
  await assert.rejects(runWithRestarts(ctx, { maxHoldMs: 5 * 60_000 }), CycleHaltedError);
  const st = ctx.open().state;
  assert.equal(st.haltedFrom, "FUNDS_ON_AKASH");
  assert.match(st.haltReason, /gate closed/);
  assert.equal(ctx.w.counters.deposits, 0);
  assert.equal(ctx.w.signedDeposits, 0, "nothing was even signed");
  assert.equal(ctx.w.akashBalanceUakt, 1020n * AKT);
  ctx.cleanup();
});

test("gate requires the cushion, not just break-even", async () => {
  // cost 385.58; a quote of 388 is +0.6% above cost but inside the 1% cushion -> stay on Akash
  const ctx = setup();
  ctx.w.priceMicroPerAkt = () => 388_000n;
  ctx.open().begin(autoIntent(ctx.w));
  await assert.rejects(runWithRestarts(ctx, { maxHoldMs: 60_000 }), CycleHaltedError);
  assert.equal(ctx.open().state.haltedFrom, "FUNDS_ON_AKASH");
  assert.equal(ctx.w.counters.deposits, 0);
  ctx.cleanup();
});

test("failing bridge checks keep the funds on Akash", async () => {
  const ctx = setup({ bridgeOk: false });
  ctx.open().begin(autoIntent(ctx.w));
  await assert.rejects(runWithRestarts(ctx, { maxHoldMs: 60_000 }), CycleHaltedError);
  const st = ctx.open().state;
  assert.equal(st.haltedFrom, "FUNDS_ON_AKASH");
  assert.match(st.haltReason, /bridge checks failing: solanaBridgeEnabled/);
  assert.equal(ctx.w.signedDeposits, 0);
  ctx.cleanup();
});

// ---------------------------------------------------------------------------
// Akash deposit
// ---------------------------------------------------------------------------
test("broadcast errors are advisory: the rebroadcast lands the deposit once", async () => {
  const ctx = setup({ dropBroadcasts: 3 });
  ctx.open().begin(autoIntent(ctx.w));
  const { state } = await runWithRestarts(ctx);
  assertExactlyOnce(ctx.w, state);
  assert.equal(ctx.w.signedDeposits, 1);
  assert.ok(ctx.w.counters.broadcasts >= 4);
  ctx.cleanup();
});

test("a deposit that never reaches the chain expires and is re-signed with the same sequence", async () => {
  const ctx = setup({ dropBroadcasts: 30 });
  ctx.open().begin(autoIntent(ctx.w));
  const { state } = await runWithRestarts(ctx);
  assertExactlyOnce(ctx.w, state);
  assert.equal(ctx.w.signedDeposits, 2);
  assert.equal(state.deposit.expiredTxHash, "DEPHASH1");
  assert.equal(state.deposit.txHash, "DEPHASH2");
  assert.equal(state.deposit.sequence, 7);
  ctx.cleanup();
});

test("sequence advanced but the tx cannot be found: halts, never signs a second deposit", async () => {
  const ctx = setup({ hideTxFromIndex: true });
  ctx.open().begin(autoIntent(ctx.w));
  await assert.rejects(runWithRestarts(ctx), CycleHaltedError);
  const st = ctx.open().state;
  assert.equal(st.haltedFrom, "DEPOSIT_SIGNED");
  assert.match(st.haltReason, /sequence moved from 7 to 8/);
  assert.equal(ctx.w.counters.deposits, 1);
  assert.equal(ctx.w.signedDeposits, 1);
  ctx.cleanup();
});

test("a committed deposit whose event names another recipient halts before anything is sold", async () => {
  const ctx = setup({ eventRecipientOverride: "SomeoneElse11111111111111111111111111111111" });
  ctx.open().begin(autoIntent(ctx.w));
  await assert.rejects(runWithRestarts(ctx), CycleHaltedError);
  const st = ctx.open().state;
  assert.equal(st.haltedFrom, "DEPOSIT_SIGNED");
  assert.match(st.haltReason, /names recipient SomeoneElse/);
  ctx.cleanup();
});

test("Akash-side record that disagrees with the deposit halts while waiting for the mint", async () => {
  const ctx = setup({
    mintLatencyMs: 3_600_000,
    akashTransferState: { status: "STATUS_TRANSFER_PENDING", hold: "HOLD_NONE", dest: "Elsewhere", amountUakt: "1000000000" },
  });
  ctx.open().begin(autoIntent(ctx.w));
  await assert.rejects(runWithRestarts(ctx), CycleHaltedError);
  assert.match(ctx.open().state.haltReason, /with destination Elsewhere/);
  ctx.cleanup();
});

// ---------------------------------------------------------------------------
// Mint
// ---------------------------------------------------------------------------
test("a voided transfer halts", async () => {
  const ctx = setup({ mintOutcome: "Voided" });
  ctx.open().begin(autoIntent(ctx.w));
  await assert.rejects(runWithRestarts(ctx), CycleHaltedError);
  const st = ctx.open().state;
  assert.equal(st.haltedFrom, "DEPOSIT_COMMITTED");
  assert.match(st.haltReason, /voided on Solana \(InvalidRecipient\)/);
  assert.equal(ctx.w.counters.swaps, 0);
  ctx.cleanup();
});

test("a minted amount that differs from the deposit halts", async () => {
  const ctx = setup({ mintAmountDelta: -5n });
  ctx.open().begin(autoIntent(ctx.w));
  await assert.rejects(runWithRestarts(ctx), CycleHaltedError);
  assert.match(ctx.open().state.haltReason, /minted 999999995 uakt but deposited 1000000000 uakt/);
  ctx.cleanup();
});

test("an Akash-side hold on the transfer is detected while waiting for the mint", async () => {
  const ctx = setup({ mintLatencyMs: 3_600_000, akashTransferState: { status: "STATUS_TRANSFER_PENDING", hold: "HOLD_CONFLICT" } });
  ctx.open().begin(autoIntent(ctx.w));
  await assert.rejects(runWithRestarts(ctx), CycleHaltedError);
  assert.match(ctx.open().state.haltReason, /on hold on Akash \(HOLD_CONFLICT\)/);
  ctx.cleanup();
});

// ---------------------------------------------------------------------------
// Swap floor and transaction handling
// ---------------------------------------------------------------------------
test("price collapses during the bridge: the swap is never signed below the floor", async () => {
  const ctx = setup();
  ctx.w.priceMicroPerAkt = () => (ctx.w.counters.deposits > 0 ? 384_000n : 392_000n);
  ctx.open().begin(autoIntent(ctx.w));
  await assert.rejects(runWithRestarts(ctx, { maxSwapWaitMs: 5 * 60_000 }), CycleHaltedError);
  const st = ctx.open().state;
  assert.equal(st.haltedFrom, "MINT_CONFIRMED");
  assert.match(st.haltReason, /blocked by the floor/);
  assert.equal(ctx.w.counters.swaps, 0);
  assert.equal(ctx.w.solTxs.size, 0, "no swap transaction was even built");
  assert.equal(ctx.w.solAktUakt, 1000n * AKT, "AKT is intact in the Solana wallet");

  // The price recovers; the operator resumes; the same floor still applies.
  ctx.w.priceMicroPerAkt = () => 390_000n;
  const store = ctx.open();
  resumeHalted(store);
  const state = await runCycle(ctx.w.ports(store));
  assertExactlyOnce(ctx.w, state);
  ctx.cleanup();
});

test("a swap the network drops expires and only then is a second attempt signed", async () => {
  const ctx = setup();
  ctx.w.neverLand.add("SWAPSIG1");
  ctx.open().begin(autoIntent(ctx.w));
  const { state } = await runWithRestarts(ctx);
  assertExactlyOnce(ctx.w, state);
  assert.equal(state.swap.attempt, 2);
  assert.equal(ctx.w.solTxs.get("SWAPSIG1").state, "expired");
  const attempts = [...ctx.w.solTxs.entries()].filter(([, tx]) => tx.kind === "swap");
  assert.equal(attempts.length, 2, "exactly two swap transactions ever existed");
  ctx.cleanup();
});

test("a swap that fails on-chain (slippage) is re-quoted and still respects the floor", async () => {
  const ctx = setup();
  ctx.w.priceMicroPerAkt = () => (ctx.w.solSigCounter >= 1 ? 388_000n : 392_000n);
  ctx.open().begin(autoIntent(ctx.w));
  const { state } = await runWithRestarts(ctx);
  assertExactlyOnce(ctx.w, state);
  assert.equal(state.swap.attempt, 2);
  assert.equal(ctx.w.solTxs.get("SWAPSIG1").state, "failed");
  assert.equal(state.swap.outMicro, "388000000");
  ctx.cleanup();
});

test("swap attempts are bounded", async () => {
  const ctx = setup();
  for (let i = 1; i <= 10; i++) ctx.w.neverLand.add(`SWAPSIG${i}`);
  ctx.open().begin(autoIntent(ctx.w));
  await assert.rejects(runWithRestarts(ctx, { maxSwapAttempts: 3 }), CycleHaltedError);
  const st = ctx.open().state;
  assert.equal(st.haltedFrom, "MINT_CONFIRMED");
  assert.match(st.haltReason, /did not land in 3 attempts/);
  assert.equal(ctx.w.counters.swaps, 0);
  ctx.cleanup();
});

test("a dropped USDC return expires and is rebuilt; the money is sent once", async () => {
  const ctx = setup();
  ctx.w.neverLand.add("RETSIG2"); // signature counter is shared: swap is 1, first return is 2
  ctx.open().begin(autoIntent(ctx.w));
  const { state } = await runWithRestarts(ctx);
  assertExactlyOnce(ctx.w, state);
  assert.equal(state.ret.attempt, 2);
  ctx.cleanup();
});

// ---------------------------------------------------------------------------
// Other entry points
// ---------------------------------------------------------------------------
test("manual mode enters at FUNDS_ON_AKASH and uses the same machine", async () => {
  const ctx = setup({ akashBalanceUakt: 1020n * AKT });
  const w = ctx.w;
  ctx.open().begin({
    mode: "manual",
    phase: "FUNDS_ON_AKASH",
    amountUakt: 1000n * AKT,
    akashAddress: w.akashAddress,
    solanaAddress: w.solanaAddress,
    returnUsdcTo: "CoinbaseDeposit1111111111111111111111111111",
    swapSlippageBps: 50,
    cushionBps: 100,
    costMicro: 376_000_000n,
    floorMicro: 376_000_000n,
    deposit: { amountUakt: 1000n * AKT },
  });
  const { state } = await runWithRestarts(ctx);
  assert.equal(state.phase, "DONE");
  assert.deepEqual(
    { buys: w.counters.buys, withdrawals: w.counters.withdrawals, deposits: w.counters.deposits, swaps: w.counters.swaps, returns: w.counters.returns },
    { buys: 0, withdrawals: 0, deposits: 1, swaps: 1, returns: 1 },
  );
  assert.equal(state.netMicro, String(392_000_000n - 376_000_000n));
  ctx.cleanup();
});

test("swap-only mode enters at MINT_CONFIRMED; without a return address the USDC stays put", async () => {
  const ctx = setup({ solAktUakt: 1330n * AKT });
  ctx.open().begin({
    mode: "swap-only",
    phase: "MINT_CONFIRMED",
    solanaAddress: ctx.w.solanaAddress,
    swapSlippageBps: 50,
    noFloor: true,
    mint: { amountUakt: 1330n * AKT },
  });
  const { state } = await runWithRestarts(ctx);
  assert.equal(state.phase, "DONE");
  assert.equal(ctx.w.counters.swaps, 1);
  assert.equal(ctx.w.counters.returns, 0);
  assert.equal(ctx.w.solUsdcMicro, big(state.swap.outMicro));
  ctx.cleanup();
});

test("selling without a recorded floor requires an explicit noFloor", async () => {
  const ctx = setup({ solAktUakt: 1000n * AKT });
  ctx.open().begin({
    mode: "swap-only",
    phase: "MINT_CONFIRMED",
    solanaAddress: ctx.w.solanaAddress,
    swapSlippageBps: 50,
    mint: { amountUakt: 1000n * AKT },
  });
  await assert.rejects(runWithRestarts(ctx), CycleHaltedError);
  assert.match(ctx.open().state.haltReason, /no capital floor recorded/);
  assert.equal(ctx.w.counters.swaps, 0);
  ctx.cleanup();
});

test("swap-only with a floor above the market waits instead of selling", async () => {
  const ctx = setup({ solAktUakt: 1000n * AKT });
  ctx.open().begin({
    mode: "swap-only",
    phase: "MINT_CONFIRMED",
    solanaAddress: ctx.w.solanaAddress,
    swapSlippageBps: 50,
    floorMicro: 395_000_000n,
    mint: { amountUakt: 1000n * AKT },
  });
  await assert.rejects(runWithRestarts(ctx, { maxSwapWaitMs: 60_000 }), CycleHaltedError);
  assert.equal(ctx.w.counters.swaps, 0);
  ctx.cleanup();
});

test("an unknown phase is an error, never a fresh cycle", async () => {
  const ctx = setup();
  ctx.open().begin({ phase: "STARTING_DEPOSIT" }); // a phase name from the old bot
  await assert.rejects(runCycle(ctx.w.ports(ctx.open())), /Unknown cycle phase "STARTING_DEPOSIT"/);
  assert.equal(ctx.w.callNo, 0, "nothing was touched");
  ctx.cleanup();
});
