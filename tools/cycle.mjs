// The arbitrage cycle as one resumable state machine. No dependencies beyond arb_math.
//
//   BUY_SUBMITTED -> BUY_FILLED -> WITHDRAW_SUBMITTED -> FUNDS_ON_AKASH -> DEPOSIT_SIGNED
//     -> DEPOSIT_COMMITTED -> MINT_CONFIRMED -> SWAP_SUBMITTED -> SWAP_COMPLETED
//     -> RETURN_SUBMITTED -> DONE            (+ ABORTED, HALTED_NEEDS_OPERATOR)
//
// A fresh run and a resumed run execute exactly the same code: `runCycle` looks at the
// persisted phase and continues from there. Manual mode enters at FUNDS_ON_AKASH,
// swap-only mode at MINT_CONFIRMED.
//
// Every step follows the same pattern: observe the outside world by a key that was
// persisted BEFORE the side effect (client order id, idempotency key, tx hash, signature),
// act only if the effect is absent, then record what happened. An effect whose outcome is
// unknown is never repeated blindly.
//
// All I/O goes through `ports` (see the bottom of this file), so the whole machine can be
// driven against a simulated world in tests.

import { fmtAkt, fmtUsd, gatePasses, swapSendable } from "./arb_math.mjs";

export class CycleHaltedError extends Error {
  constructor(reason, haltedFrom) {
    super(reason);
    this.name = "CycleHaltedError";
    this.haltedFrom = haltedFrom;
  }
}

export const DEFAULT_TIMING = {
  // Coinbase buy
  buyRetryWindowMs: 5_000, // an unanswered order POST may be repeated only this long after the decision
  buySettleMs: 20_000, // how long an order may stay unlisted before the intent is declared dead
  orderPollMs: 300,
  orderSettlePollMs: 1_000,
  orderTimeoutMs: 30_000,
  // Coinbase withdrawal
  cbBalancePollMs: 1_000,
  cbBalanceWaitMs: 60_000,
  arrivalPollMs: 2_000,
  sendStatusPollMs: 10_000,
  withdrawTimeoutMs: 60 * 60_000,
  // Gate before the one-way deposit
  gatePollMs: 3_000,
  maxHoldMs: 120 * 60_000,
  // Akash deposit
  timeoutBlocks: 25,
  timeoutMarginBlocks: 2,
  depositPollMs: 1_000,
  rebroadcastMs: 6_000,
  // Solana mint
  mintPollMs: 1_500,
  akashTransferPollMs: 15_000,
  mintTimeoutMs: 30 * 60_000,
  // Swap and USDC return
  swapQuotePollMs: 5_000,
  maxSwapWaitMs: 60 * 60_000,
  maxSwapAttempts: 5,
  maxReturnAttempts: 5,
  txPollMs: 2_000,
  // Plumbing
  maxTransientErrors: 5,
  transientDelayMs: 2_000,
  logEveryMs: 15_000,
};

const TERMINAL_ORDER = new Set(["FILLED", "CANCELLED", "EXPIRED", "FAILED"]);
const FAILED_SEND = new Set(["failed", "canceled", "expired"]);
const BAD_AKASH_STATUS = new Set(["STATUS_VOIDED", "STATUS_REFUND_PENDING", "STATUS_REFUNDED"]);

const big = (v) => BigInt(v);

/** What `--resume` will do next, for humans. */
export const PHASE_DESCRIPTIONS = {
  BUY_SUBMITTED: "look up the Coinbase buy order and wait for its final status",
  BUY_FILLED: "withdraw the bought AKT from Coinbase to the Akash wallet",
  WITHDRAW_SUBMITTED: "wait for the Coinbase withdrawal to arrive on Akash",
  FUNDS_ON_AKASH: "re-check profitability, then sign the one-way bridge deposit",
  DEPOSIT_SIGNED: "broadcast the signed deposit and wait for it to be committed",
  DEPOSIT_COMMITTED: "wait for the bridged AKT to be minted on Solana",
  MINT_CONFIRMED: "quote and sign the AKT -> USDC swap (never below the floor)",
  SWAP_SUBMITTED: "wait for the swap transaction to confirm or expire",
  SWAP_COMPLETED: "send the USDC back to the return address",
  RETURN_SUBMITTED: "wait for the USDC return transaction to confirm or expire",
  DONE: "nothing: the cycle is finished",
  ABORTED: "nothing: the cycle ended before any funds moved",
  HALTED_NEEDS_OPERATOR: "nothing until you resolve the halt reason; then --resume continues",
};

function halt(ctx, reason) {
  const { p } = ctx;
  const from = p.store.state.phase;
  p.store.update({ phase: "HALTED_NEEDS_OPERATOR", haltedFrom: from, haltReason: reason, haltedAtMs: p.now() });
  p.log("HALT", `Cycle halted in ${from}: ${reason}`);
  throw new CycleHaltedError(reason, from);
}

/** Put a halted cycle back into the phase it stopped in (the operator has resolved the cause). */
export function resumeHalted(store) {
  const st = store.state;
  if (st?.phase !== "HALTED_NEEDS_OPERATOR") return st;
  if (!st.haltedFrom) throw new Error("Halted cycle has no haltedFrom phase; cannot resume automatically.");
  return store.update({ phase: st.haltedFrom, haltedFrom: null, haltReason: null, haltedAtMs: null });
}

/** Retry a read (or an idempotent call) through transient failures. */
async function retry(ctx, label, fn) {
  const { p, t } = ctx;
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (e) {
      if (e?.noRetry || e?.definite || e instanceof CycleHaltedError || attempt >= t.maxTransientErrors) throw e;
      p.log("RETRY", `${label}: ${e.message} (attempt ${attempt}/${t.maxTransientErrors})`);
      await p.sleep(t.transientDelayMs);
    }
  }
}

/** True at most once per `intervalMs` for a given key within the current phase. */
function due(ctx, key, intervalMs) {
  const last = ctx.marks.get(key);
  const now = ctx.p.now();
  if (last !== undefined && now - last < intervalMs) return false;
  ctx.marks.set(key, now);
  return true;
}

function logThrottled(ctx, step, msg) {
  if (due(ctx, `log:${step}`, ctx.t.logEveryMs)) ctx.p.log(step, msg);
}

/** Keep waiting in the current phase, or halt once the phase has lasted longer than `limitMs`. */
async function waitOrHalt(ctx, step, limitMs, pollMs, message) {
  if (ctx.elapsed() > limitMs) halt(ctx, `${message} (gave up after ${Math.round(limitMs / 60_000)} min)`);
  logThrottled(ctx, step, message);
  await ctx.p.sleep(pollMs);
}

function finish(ctx, phase, extra = {}) {
  const { p } = ctx;
  const st = p.store.state;
  const patch = { phase, finishedAtMs: p.now(), ...extra };
  if (phase === "DONE" && st.costMicro != null && st.swap?.outMicro != null) {
    patch.netMicro = big(st.swap.outMicro) - big(st.costMicro);
  }
  p.store.update(patch);
  if (phase === "DONE") {
    const net = patch.netMicro !== undefined ? `, net ${fmtUsd(patch.netMicro)} USDC` : "";
    p.log("DONE", `Cycle finished${net}.`);
  } else {
    p.log(phase, `Cycle ended: ${extra.abortReason ?? phase}`);
  }
}

// ---------------------------------------------------------------------------
// Coinbase: buy
// ---------------------------------------------------------------------------
async function resolveBuy(ctx) {
  const { p, t } = ctx;
  const st = p.store.state;
  const buy = st.buy;
  const decidedAtMs = Number(buy.decidedAtMs);
  const ageMs = p.now() - decidedAtMs;
  const sinceMs = decidedAtMs - 60_000;
  let order;

  if (buy.orderId) {
    order = await retry(ctx, "get order", () => p.cb.getOrder(buy.orderId));
  } else if (ageMs <= t.buyRetryWindowMs) {
    // The decision is still fresh: submitting (or re-submitting) the identical order is safe,
    // because the exchange de-duplicates on client_order_id.
    let res;
    try {
      res = await p.cb.placeFokBuy({
        clientOrderId: buy.clientOrderId,
        baseSize: buy.baseSize,
        limitPrice: buy.limitPrice,
        sinceMs,
      });
    } catch (e) {
      if (e?.noRetry) throw e;
      p.log("BUY", `Order submission outcome unknown (${e.message}); checking before doing anything else.`);
      await p.sleep(t.orderPollMs);
      return;
    }
    if (res.rejected) return finish(ctx, "ABORTED", { abortReason: `buy rejected: ${res.rejected}` });
    p.store.update({ buy: { orderId: res.orderId } });
    return;
  } else {
    // The decision is stale (restart, long outage). Never place it now: only find out what happened.
    order = await retry(ctx, "find order", () =>
      p.cb.findOrderByClientId({ clientOrderId: buy.clientOrderId, sinceMs }),
    );
    if (!order) {
      // The order list can lag behind a just-placed order: give it time before concluding anything.
      if (ageMs < t.buySettleMs) {
        await p.sleep(t.orderSettlePollMs);
        return;
      }
      const available = big(await retry(ctx, "Coinbase AKT balance", () => p.cb.getAktAvailableUakt()));
      if (available >= big(buy.preAktAvailUakt ?? 0) + big(buy.buyUakt) / 2n) {
        halt(
          ctx,
          `Coinbase AKT balance is ${fmtAkt(available)} but no order with client id ${buy.clientOrderId} is listed`,
        );
      }
      return finish(ctx, "ABORTED", { abortReason: "buy intent expired without an order on the exchange" });
    }
    p.store.update({ buy: { orderId: order.orderId } });
  }

  if (order.createdMs != null && Number(order.createdMs) < sinceMs) {
    halt(ctx, `order ${order.orderId} predates the buy intent; refusing to treat it as this cycle's fill`);
  }
  if (!TERMINAL_ORDER.has(order.status)) {
    if (ageMs > t.orderTimeoutMs) halt(ctx, `order ${order.orderId} is still ${order.status} after ${Math.round(ageMs / 1000)}s`);
    await p.sleep(t.orderPollMs);
    return;
  }

  const filled = big(order.filledUakt);
  if (order.status === "FILLED" && filled === big(buy.buyUakt)) {
    const cost = big(order.costMicro);
    if (cost <= 0n) halt(ctx, `order ${order.orderId} is FILLED but reports no cost`);
    p.store.update({
      phase: "BUY_FILLED",
      buy: { status: order.status, filledUakt: filled, costMicro: cost, filledAtMs: p.now() },
      costMicro: cost,
      floorMicro: cost + big(st.floorMarginMicro ?? 0),
    });
    p.log("BUY", `Filled ${fmtAkt(filled)} AKT for ${fmtUsd(cost)} USDC all-in (order ${order.orderId}).`);
    return;
  }
  if (filled === 0n) {
    const why = order.rejectReason ? ` (${order.rejectReason})` : "";
    return finish(ctx, "ABORTED", { abortReason: `buy order ${order.status}${why}: nothing was bought` });
  }
  halt(ctx, `order ${order.orderId} is ${order.status} with an unexpected fill of ${fmtAkt(filled)} AKT`);
}

// ---------------------------------------------------------------------------
// Coinbase: withdrawal to Akash
// ---------------------------------------------------------------------------
async function submitWithdraw(ctx) {
  const { p, t } = ctx;
  const st = p.store.state;
  const available = big(await retry(ctx, "Coinbase AKT balance", () => p.cb.getAktAvailableUakt()));
  const need = big(st.buy.buyUakt);
  if (available < need) {
    return waitOrHalt(
      ctx,
      "WITHDRAW",
      t.cbBalanceWaitMs,
      t.cbBalancePollMs,
      `bought AKT is not yet available for withdrawal (available ${fmtAkt(available)} of ${fmtAkt(need)}; a hold may apply)`,
    );
  }
  // Arrival is detected as an increase over this balance, so read it before the send exists.
  const preAkashBalanceUakt = big(await retry(ctx, "Akash balance", () => p.akash.getBalanceUakt()));
  p.store.update({
    phase: "WITHDRAW_SUBMITTED",
    withdraw: { idem: p.uuid(), amountUakt: big(st.amountUakt), preAkashBalanceUakt, submittedAtMs: p.now() },
  });
}

async function resolveWithdraw(ctx) {
  const { p, t } = ctx;
  const st = p.store.state;
  const w = st.withdraw;

  if (!w.txId) {
    let tx = await retry(ctx, "find withdrawal", () => p.cb.findSendByIdem(w.idem));
    if (!tx) {
      try {
        tx = await p.cb.sendAkt({ idem: w.idem, to: st.akashAddress, amountUakt: big(w.amountUakt) });
      } catch (e) {
        if (e?.noRetry) throw e;
        if (e?.definite) halt(ctx, `Coinbase rejected the withdrawal: ${e.message}`);
        p.log("WITHDRAW", `Send outcome unknown (${e.message}); checking by idempotency key.`);
        await p.sleep(t.transientDelayMs);
        return;
      }
    }
    p.store.update({ withdraw: { txId: tx.txId } });
    p.log("WITHDRAW", `Withdrawal of ${fmtAkt(w.amountUakt)} AKT submitted (Coinbase tx ${tx.txId}).`);
    return;
  }

  const balance = big(await retry(ctx, "Akash balance", () => p.akash.getBalanceUakt()));
  if (balance >= big(w.preAkashBalanceUakt) + big(w.amountUakt)) {
    p.store.update({
      phase: "FUNDS_ON_AKASH",
      withdraw: { arrivedAtMs: p.now() },
      deposit: { amountUakt: big(w.amountUakt) },
    });
    p.log("WITHDRAW", `Funds arrived on Akash after ${Math.round((p.now() - Number(w.submittedAtMs)) / 1000)}s.`);
    return;
  }

  if (due(ctx, "sendStatus", t.sendStatusPollMs)) {
    let tx = null;
    try {
      tx = await p.cb.getSend(w.txId);
    } catch (e) {
      if (e?.noRetry) throw e; // status is advisory; the Akash balance is what decides
    }
    if (tx?.networkHash && tx.networkHash !== w.networkHash) p.store.update({ withdraw: { networkHash: tx.networkHash } });
    if (tx && FAILED_SEND.has(tx.status)) halt(ctx, `Coinbase withdrawal ${w.txId} ended as "${tx.status}"`);
  }
  await waitOrHalt(
    ctx,
    "WITHDRAW",
    t.withdrawTimeoutMs,
    t.arrivalPollMs,
    `waiting for the withdrawal to arrive on Akash (balance ${fmtAkt(balance)} AKT)`,
  );
}

// ---------------------------------------------------------------------------
// Gate (last reversible point) and Akash deposit
// ---------------------------------------------------------------------------
async function gateAndSignDeposit(ctx) {
  const { p, t } = ctx;
  const st = p.store.state;
  const amount = big(st.deposit.amountUakt);

  const health = await retry(ctx, "bridge checks", () => p.bridge.check(amount));
  if (!health.ok) {
    return waitOrHalt(ctx, "GATE", t.maxHoldMs, t.gatePollMs, `bridge checks failing: ${health.failed.join(", ")}`);
  }

  const quote = await retry(ctx, "quote", () => p.jup.quote(amount, Number(st.swapSlippageBps)));
  const out = big(quote.outMicro);
  const floor = big(st.floorMicro);
  const pass = gatePasses({
    outMicro: out,
    costMicro: floor,
    minProfitMicro: big(st.gateMinNetMicro ?? 0),
    cushionBps: big(st.cushionBps),
  });
  const impactOk = st.maxImpactBps == null || Number(quote.priceImpactBps) <= Number(st.maxImpactBps);
  if (!pass || !impactOk) {
    return waitOrHalt(
      ctx,
      "GATE",
      t.maxHoldMs,
      t.gatePollMs,
      `gate closed, AKT stays on Akash: quote ${fmtUsd(out)} USDC vs cost ${fmtUsd(floor)} USDC ` +
        `(cushion ${st.cushionBps} bps, impact ${quote.priceImpactBps} bps)`,
    );
  }

  const [account, height] = await retry(ctx, "Akash account", () =>
    Promise.all([p.akash.getAccount(), p.akash.getHeight()]),
  );
  const timeoutHeight = Number(height) + t.timeoutBlocks;
  const signed = await retry(ctx, "sign deposit", () =>
    p.akash.signDeposit({
      dest: st.solanaAddress,
      amountUakt: amount,
      accountNumber: account.accountNumber,
      sequence: account.sequence,
      timeoutHeight,
    }),
  );
  p.store.update({
    phase: "DEPOSIT_SIGNED",
    deposit: {
      txHash: signed.txHash,
      txBytesB64: signed.txBytesB64,
      accountNumber: String(account.accountNumber),
      sequence: Number(account.sequence),
      timeoutHeight,
      gateOutMicro: out,
      signedAtMs: p.now(),
    },
  });
  p.log("DEPOSIT", `Gate open (quote ${fmtUsd(out)} USDC). Signed deposit ${signed.txHash}, valid until height ${timeoutHeight}.`);
}

function commitDeposit(ctx, found) {
  const { p } = ctx;
  const st = p.store.state;
  const d = st.deposit;
  if (Number(found.code) !== 0) {
    halt(ctx, `deposit tx ${d.txHash} failed on-chain (code ${found.code}): ${found.rawLog ?? ""}`);
  }
  const id = found.sinkId;
  if (!id?.owner || id.height == null || id.sequence == null) {
    halt(ctx, `deposit tx ${d.txHash} is committed but carries no EventTransferCreated id`);
  }
  if (id.owner !== st.akashAddress) halt(ctx, `transfer owner ${id.owner} is not our Akash address`);
  const tr = found.transfer;
  if (tr?.recipient != null && tr.recipient !== st.solanaAddress) {
    halt(ctx, `deposit tx ${d.txHash} names recipient ${tr.recipient}, not our Solana wallet`);
  }
  if (tr?.amountUakt != null && big(tr.amountUakt) !== big(d.amountUakt)) {
    halt(ctx, `deposit tx ${d.txHash} moved ${tr.amountUakt} uakt, expected ${d.amountUakt}`);
  }
  const sinkId = {
    owner: id.owner,
    height: String(id.height),
    sequence: String(id.sequence),
    canonical: `${id.owner}/${id.height}/${id.sequence}`,
  };
  p.store.update({
    phase: "DEPOSIT_COMMITTED",
    deposit: { height: Number(found.height), sinkId, committedAtMs: p.now() },
  });
  p.log("DEPOSIT", `Committed on Akash at height ${found.height}. Transfer ${sinkId.canonical}.`);
}

async function resolveDeposit(ctx) {
  const { p, t } = ctx;
  const d = p.store.state.deposit;

  const found = await retry(ctx, "find deposit tx", () => p.akash.findTx(d.txHash));
  if (found) return commitDeposit(ctx, found);

  const height = Number(await retry(ctx, "Akash height", () => p.akash.getHeight()));
  if (height > Number(d.timeoutHeight) + t.timeoutMarginBlocks) {
    // The tx can no longer be included. Decide by the account sequence what really happened.
    const again = await retry(ctx, "find deposit tx", () => p.akash.findTx(d.txHash));
    if (again) return commitDeposit(ctx, again);
    const account = await retry(ctx, "Akash account", () => p.akash.getAccount());
    if (Number(account.sequence) === Number(d.sequence)) {
      p.log("DEPOSIT", `Deposit ${d.txHash} expired without landing; going back to the gate.`);
      p.store.update({
        phase: "FUNDS_ON_AKASH",
        deposit: { txHash: null, txBytesB64: null, sequence: null, timeoutHeight: null, expiredTxHash: d.txHash },
      });
      return;
    }
    halt(
      ctx,
      `account sequence moved from ${d.sequence} to ${account.sequence} but deposit tx ${d.txHash} cannot be found`,
    );
  }

  if (due(ctx, "broadcast", t.rebroadcastMs)) {
    try {
      const res = await p.akash.broadcast(d.txBytesB64);
      if (res && Number(res.code) !== 0 && Number(res.code) !== 19) {
        p.log("DEPOSIT", `Broadcast returned code ${res.code}: ${res.log ?? ""} (advisory; the chain decides).`);
      }
    } catch (e) {
      if (e?.noRetry) throw e;
      p.log("DEPOSIT", `Broadcast error: ${e.message} (advisory; will retry).`);
    }
  }
  await p.sleep(t.depositPollMs);
}

// ---------------------------------------------------------------------------
// Solana mint
// ---------------------------------------------------------------------------
async function waitMint(ctx) {
  const { p, t } = ctx;
  const st = p.store.state;
  const id = st.deposit.sinkId;

  const status = await retry(ctx, "transfer status", () => p.sol.getTransferStatus(id));
  if (status) {
    if (status.outcome !== "Minted") {
      halt(ctx, `transfer ${id.canonical} was voided on Solana (${status.voidReason}); the Akash refund path needs you`);
    }
    if (big(status.amountUakt) !== big(st.deposit.amountUakt)) {
      halt(ctx, `minted ${status.amountUakt} uakt but deposited ${st.deposit.amountUakt} uakt`);
    }
    if (status.recipient !== st.solanaAddress) halt(ctx, `minted to ${status.recipient}, not to our Solana wallet`);
    p.store.update({ phase: "MINT_CONFIRMED", mint: { amountUakt: big(status.amountUakt), confirmedAtMs: p.now() } });
    const sec = st.deposit.committedAtMs ? Math.round((p.now() - Number(st.deposit.committedAtMs)) / 1000) : "?";
    p.log("MINT", `Minted ${fmtAkt(status.amountUakt)} AKT on Solana ${sec}s after the deposit.`);
    return;
  }

  if (p.akash?.getTransferState && due(ctx, "akashTransfer", t.akashTransferPollMs)) {
    let a = null;
    try {
      a = await p.akash.getTransferState(id);
    } catch (e) {
      if (e?.noRetry) throw e; // advisory
    }
    if (a?.hold && a.hold !== "HOLD_NONE") halt(ctx, `transfer ${id.canonical} is on hold on Akash (${a.hold})`);
    if (a && BAD_AKASH_STATUS.has(a.status)) halt(ctx, `transfer ${id.canonical} is ${a.status} on Akash`);
    if (a?.dest != null && a.dest !== st.solanaAddress) {
      halt(ctx, `Akash records ${id.canonical} with destination ${a.dest}, not our Solana wallet`);
    }
    if (a?.amountUakt != null && big(a.amountUakt) !== big(st.deposit.amountUakt)) {
      halt(ctx, `Akash records ${id.canonical} with ${a.amountUakt} uakt, expected ${st.deposit.amountUakt}`);
    }
  }
  await waitOrHalt(ctx, "MINT", t.mintTimeoutMs, t.mintPollMs, `waiting for ${id.canonical} to be minted on Solana`);
}

// ---------------------------------------------------------------------------
// Swap and USDC return
// ---------------------------------------------------------------------------
async function signSwap(ctx) {
  const { p, t } = ctx;
  const st = p.store.state;
  const amount = big(st.mint.amountUakt);
  const attempt = Number(st.swap?.attempt ?? 0);
  if (attempt >= t.maxSwapAttempts) {
    halt(ctx, `swap did not land in ${attempt} attempts (last outcome: ${st.swap?.lastOutcome ?? "unknown"})`);
  }

  const quote = await retry(ctx, "quote", () => p.jup.quote(amount, Number(st.swapSlippageBps)));
  const threshold = big(quote.thresholdMicro);
  if (!st.noFloor) {
    if (st.floorMicro == null) halt(ctx, "no capital floor recorded for this cycle; refusing to sell without one");
    if (!swapSendable({ thresholdMicro: threshold, floorMicro: big(st.floorMicro) })) {
      return waitOrHalt(
        ctx,
        "SWAP",
        t.maxSwapWaitMs,
        t.swapQuotePollMs,
        `swap blocked by the floor, AKT stays in the Solana wallet: minimum out ${fmtUsd(threshold)} < floor ${fmtUsd(st.floorMicro)} USDC`,
      );
    }
  }

  let built;
  try {
    built = await p.sol.buildSwap(quote);
  } catch (e) {
    if (e?.noRetry) throw e;
    return waitOrHalt(ctx, "SWAP", t.maxSwapWaitMs, t.swapQuotePollMs, `could not build the swap: ${e.message}`);
  }
  // Intent first: from here on the signature is the key that says whether this attempt landed.
  p.store.update({
    phase: "SWAP_SUBMITTED",
    swap: {
      attempt: attempt + 1,
      signature: built.signature,
      rawTxB64: built.rawTxB64,
      lastValidBlockHeight: Number(built.lastValidBlockHeight),
      minOutMicro: threshold,
      expectedOutMicro: big(quote.outMicro),
      submittedAtMs: p.now(),
      outMicro: null,
      slot: null,
    },
  });
  p.log("SWAP", `Swap attempt ${attempt + 1}: ${fmtAkt(amount)} AKT -> at least ${fmtUsd(threshold)} USDC (${built.signature}).`);
}

async function resolveSwap(ctx) {
  const { p, t } = ctx;
  const s = p.store.state.swap;
  const outcome = await retry(ctx, "swap status", () => p.sol.getOutcome(s.signature, Number(s.lastValidBlockHeight)));

  if (outcome.state === "confirmed") {
    const out = big(await retry(ctx, "swap proceeds", () => p.sol.getUsdcReceived(s.signature)));
    p.store.update({
      phase: "SWAP_COMPLETED",
      swap: { outMicro: out, slot: outcome.slot ?? null, completedAtMs: p.now(), lastOutcome: "confirmed" },
    });
    p.log("SWAP", `Swap confirmed: received ${fmtUsd(out)} USDC.`);
    return;
  }
  if (outcome.state === "failed" || outcome.state === "expired") {
    // Only now is it certain this attempt cannot land any more, so a new one may be signed.
    p.log("SWAP", `Swap attempt ${s.attempt} ${outcome.state}${outcome.err ? `: ${JSON.stringify(outcome.err)}` : ""}; re-quoting.`);
    p.store.update({
      phase: "MINT_CONFIRMED",
      swap: { lastOutcome: outcome.state, lastError: outcome.err ? JSON.stringify(outcome.err) : null },
    });
    return;
  }
  try {
    await p.sol.sendRaw(s.rawTxB64);
  } catch (e) {
    if (e?.noRetry) throw e;
    logThrottled(ctx, "SWAP", `send error (advisory, the signature status decides): ${e.message}`);
  }
  await p.sleep(t.txPollMs);
}

async function signReturn(ctx) {
  const { p, t } = ctx;
  const st = p.store.state;
  if (!st.returnUsdcTo) return finish(ctx, "DONE");

  const attempt = Number(st.ret?.attempt ?? 0);
  if (attempt >= t.maxReturnAttempts) halt(ctx, `USDC return did not land in ${attempt} attempts`);

  const proceeds = big(st.swap.outMicro);
  const balance = big(await retry(ctx, "USDC balance", () => p.sol.getUsdcBalanceMicro(st.swap.slot ?? null)));
  if (balance <= 0n || balance < proceeds) {
    halt(ctx, `USDC balance ${fmtUsd(balance)} is below the swap proceeds ${fmtUsd(proceeds)}; not sending anything`);
  }

  let built;
  try {
    built = await p.sol.buildReturn({ to: st.returnUsdcTo, amountMicro: balance });
  } catch (e) {
    if (e?.noRetry) throw e;
    return waitOrHalt(ctx, "RETURN", t.maxSwapWaitMs, t.swapQuotePollMs, `could not build the USDC return: ${e.message}`);
  }
  p.store.update({
    phase: "RETURN_SUBMITTED",
    ret: {
      attempt: attempt + 1,
      signature: built.signature,
      rawTxB64: built.rawTxB64,
      lastValidBlockHeight: Number(built.lastValidBlockHeight),
      amountMicro: balance,
      to: st.returnUsdcTo,
      submittedAtMs: p.now(),
    },
  });
  p.log("RETURN", `Returning ${fmtUsd(balance)} USDC to ${st.returnUsdcTo} (${built.signature}).`);
}

async function resolveReturn(ctx) {
  const { p, t } = ctx;
  const r = p.store.state.ret;
  const outcome = await retry(ctx, "return status", () => p.sol.getOutcome(r.signature, Number(r.lastValidBlockHeight)));

  if (outcome.state === "confirmed") {
    return finish(ctx, "DONE", { ret: { slot: outcome.slot ?? null, completedAtMs: p.now(), lastOutcome: "confirmed" } });
  }
  if (outcome.state === "failed") {
    halt(ctx, `USDC return ${r.signature} failed on-chain: ${JSON.stringify(outcome.err ?? null)}`);
  }
  if (outcome.state === "expired") {
    p.log("RETURN", `Return attempt ${r.attempt} expired without landing; building a new one.`);
    p.store.update({ phase: "SWAP_COMPLETED", ret: { lastOutcome: "expired" } });
    return;
  }
  try {
    await p.sol.sendRaw(r.rawTxB64);
  } catch (e) {
    if (e?.noRetry) throw e;
    logThrottled(ctx, "RETURN", `send error (advisory, the signature status decides): ${e.message}`);
  }
  await p.sleep(t.txPollMs);
}

const HANDLERS = {
  BUY_SUBMITTED: resolveBuy,
  BUY_FILLED: submitWithdraw,
  WITHDRAW_SUBMITTED: resolveWithdraw,
  FUNDS_ON_AKASH: gateAndSignDeposit,
  DEPOSIT_SIGNED: resolveDeposit,
  DEPOSIT_COMMITTED: waitMint,
  MINT_CONFIRMED: signSwap,
  SWAP_SUBMITTED: resolveSwap,
  SWAP_COMPLETED: signReturn,
  RETURN_SUBMITTED: resolveReturn,
};

/**
 * Drive the loaded cycle to a terminal phase. Returns the final state for DONE / ABORTED,
 * throws CycleHaltedError when the operator is needed (the halt is persisted first), and
 * lets other errors propagate with the state intact so `--resume` can continue.
 *
 * ports = {
 *   store,                         state store with a loaded cycle
 *   log(step, message), now(), sleep(ms), uuid(),
 *   cb:     { placeFokBuy, findOrderByClientId, getOrder, getAktAvailableUakt,
 *             findSendByIdem, sendAkt, getSend }                    (auto mode only)
 *   akash:  { getBalanceUakt, getAccount, getHeight, signDeposit, broadcast, findTx,
 *             getTransferState? }
 *   bridge: { check(amountUakt) -> { ok, failed: [] } }
 *   jup:    { quote(amountUakt, slippageBps) -> { outMicro, thresholdMicro, priceImpactBps, ... } }
 *   sol:    { getTransferStatus, buildSwap, buildReturn, sendRaw, getOutcome,
 *             getUsdcReceived, getUsdcBalanceMicro }
 * }
 */
export async function runCycle(ports, timing = {}) {
  const ctx = {
    p: ports,
    t: { ...DEFAULT_TIMING, ...timing },
    marks: new Map(),
    phase: null,
    phaseStartedMs: 0,
    elapsed: () => ports.now() - ctx.phaseStartedMs,
  };
  if (!ports.store.state) throw new Error("runCycle: no cycle state loaded");

  for (;;) {
    const st = ports.store.state;
    if (st.phase === "DONE" || st.phase === "ABORTED") return st;
    if (st.phase === "HALTED_NEEDS_OPERATOR") throw new CycleHaltedError(st.haltReason ?? "halted", st.haltedFrom);
    const handler = HANDLERS[st.phase];
    if (!handler) {
      throw new Error(`Unknown cycle phase "${st.phase}" in ${ports.store.file}; refusing to guess what to do.`);
    }
    if (st.phase !== ctx.phase) {
      ctx.phase = st.phase;
      ctx.phaseStartedMs = ports.now();
      ctx.marks.clear();
    }
    await handler(ctx);
  }
}
