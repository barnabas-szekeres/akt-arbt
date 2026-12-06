// Rebuilds every cycle from the bot's append-only journal (arb_state.journal.jsonl) and
// turns it into the short, explicit record the dashboard shows. Output is built field by
// field: nothing from the journal or the state file is passed through wholesale.

import { redact } from "./botlog.mjs";

export const TERMINAL_PHASES = new Set(["DONE", "ABORTED"]);

// Signed transactions and idempotency keys are of no use to a viewer; they are dropped on read.
const DROPPED_KEYS = new Set(["txBytesB64", "rawTxB64", "idem", "clientOrderId"]);

const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

function strip(value) {
  if (!isPlainObject(value)) return value;
  const out = {};
  for (const [k, v] of Object.entries(value)) if (!DROPPED_KEYS.has(k)) out[k] = strip(v);
  return out;
}

/** Same one-level-deep merge the bot's state store uses. */
function merge(prev, patch) {
  const next = { ...prev };
  for (const [key, value] of Object.entries(patch)) {
    next[key] = isPlainObject(value) && isPlainObject(prev[key]) ? { ...prev[key], ...value } : value;
  }
  return next;
}

const num = (v) => {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};
const units = (v) => {
  const n = num(v);
  return n === null ? null : n / 1e6;
};
const iso = (ms) => (num(ms) === null ? null : new Date(num(ms)).toISOString());
const seconds = (fromMs, toMs) => (num(fromMs) === null || num(toMs) === null ? null : Math.round((num(toMs) - num(fromMs)) / 1000));
const text = (v, max = 300) => (typeof v === "string" && v !== "" ? (v.length > max ? `${v.slice(0, max)}…` : v) : null);

export function shortAddress(value) {
  if (typeof value !== "string" || value === "") return null;
  return value.length <= 14 ? value : `${value.slice(0, 8)}…${value.slice(-4)}`;
}

export function createJournal() {
  let cycles = new Map();

  function entry(id) {
    let c = cycles.get(id);
    if (!c) {
      c = { id, state: {}, startedAtMs: null, lastAtMs: null, archived: null };
      cycles.set(id, c);
    }
    return c;
  }

  return {
    reset() {
      cycles = new Map();
    },
    onLine(line) {
      if (line === "") return;
      let ev;
      try {
        ev = JSON.parse(line);
      } catch {
        return;
      }
      if (!isPlainObject(ev) || typeof ev.cycleId !== "string") return;
      const c = entry(ev.cycleId);
      const tMs = Date.parse(ev.ts);
      if (Number.isFinite(tMs)) c.lastAtMs = tMs;
      if (ev.event === "begin") {
        if (Number.isFinite(tMs)) c.startedAtMs = tMs;
        c.state = merge(c.state, { phase: ev.phase, mode: ev.mode });
      } else if (ev.event === "update") {
        if (isPlainObject(ev.patch)) c.state = merge(c.state, strip(ev.patch));
        if (typeof ev.phase === "string") c.state.phase = ev.phase;
      } else if (ev.event === "archive") {
        c.archived = text(ev.label, 40) ?? "archived";
      }
    },

    /**
     * All cycles, oldest first. `stateFile` is the parsed arb_state.json (or null): it holds what the
     * journal does not record for the running cycle (the settings it was started with).
     */
    cycles(stateFile = null) {
      const list = [...cycles.values()].map((c) => ({ ...c }));
      if (isPlainObject(stateFile) && typeof stateFile.cycleId === "string") {
        const state = strip(stateFile);
        let c = list.find((x) => x.id === state.cycleId);
        if (!c) {
          c = { id: state.cycleId, state: {}, startedAtMs: null, lastAtMs: null, archived: null };
          list.push(c);
        }
        c.state = merge(c.state, state);
        c.startedAtMs ??= Number.isFinite(Date.parse(state.startedAt)) ? Date.parse(state.startedAt) : null;
        const updated = Date.parse(state.updatedAt);
        if (Number.isFinite(updated) && (c.lastAtMs === null || updated > c.lastAtMs)) c.lastAtMs = updated;
      }
      return list.sort((a, b) => (a.startedAtMs ?? 0) - (b.startedAtMs ?? 0)).map(publicCycle);
    },
  };
}

function publicCycle(c) {
  const s = c.state;
  const buy = s.buy ?? {};
  const withdraw = s.withdraw ?? {};
  const deposit = s.deposit ?? {};
  const mint = s.mint ?? {};
  const swap = s.swap ?? {};
  const ret = s.ret ?? {};

  const outUsd = units(swap.outMicro);
  let netUsd = units(s.netMicro);
  let costUsd = units(s.costMicro);
  if (costUsd === null && outUsd !== null && netUsd !== null) costUsd = outUsd - netUsd;
  if (netUsd === null && outUsd !== null && costUsd !== null) netUsd = outUsd - costUsd;

  const soldAkt = units(mint.amountUakt) ?? units(deposit.amountUakt) ?? units(s.amountUakt);
  const boughtAkt = units(buy.filledUakt) ?? units(buy.buyUakt);
  const phase = typeof s.phase === "string" ? s.phase : "UNKNOWN";

  return {
    id: c.id,
    mode: text(s.mode, 20),
    phase,
    haltedFrom: text(s.haltedFrom, 40),
    haltReason: text(s.haltReason) && redact(s.haltReason),
    abortReason: text(s.abortReason) && redact(s.abortReason),
    abandoned: c.archived,
    open: !TERMINAL_PHASES.has(phase) && c.archived === null,
    startedAt: iso(c.startedAtMs),
    updatedAt: iso(c.lastAtMs),
    finishedAt: iso(s.finishedAtMs),
    durationSec: seconds(c.startedAtMs, s.finishedAtMs),
    amountAkt: units(s.amountUakt) ?? soldAkt,
    boughtAkt,
    soldAkt: outUsd !== null ? soldAkt : null,
    costUsd,
    floorUsd: units(s.floorMicro),
    outUsd,
    netUsd,
    netPct: netUsd !== null && costUsd ? (netUsd / costUsd) * 100 : null,
    buyPrice: costUsd !== null && boughtAkt ? costUsd / boughtAkt : null,
    sellPrice: outUsd !== null && soldAkt ? outUsd / soldAkt : null,
    limitPrice: num(buy.limitPrice),
    withdrawSec: seconds(withdraw.submittedAtMs, withdraw.arrivedAtMs),
    bridgeSec: seconds(deposit.committedAtMs, mint.confirmedAtMs),
    gateOutUsd: units(deposit.gateOutMicro),
    depositTx: text(deposit.txHash, 80),
    depositHeight: num(deposit.height),
    swapTx: text(swap.signature, 100),
    swapAttempts: num(swap.attempt),
    swapMinOutUsd: units(swap.minOutMicro),
    returnTx: text(ret.signature, 100),
    returnUsd: units(ret.amountMicro),
    returnTo: shortAddress(ret.to ?? s.returnUsdcTo),
    returned: phase === "DONE" && ret.lastOutcome === "confirmed",
    times: {
      bought: iso(buy.filledAtMs),
      withdrawn: iso(withdraw.arrivedAtMs),
      deposited: iso(deposit.committedAtMs),
      minted: iso(mint.confirmedAtMs),
      sold: iso(swap.completedAtMs),
      returned: iso(ret.completedAtMs),
      halted: iso(s.haltedAtMs),
    },
  };
}
