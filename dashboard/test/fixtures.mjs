// Test and demo data made with the bot's real code: cycles run through tools/cycle.mjs against
// the simulated world of the bot's own tests, so the journal and state files have exactly the
// shape the live bot writes.

import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { CycleHaltedError, runCycle } from "../../tools/cycle.mjs";
import { createStateStore } from "../../tools/state_store.mjs";
import { autoIntent, createWorld } from "../../tools/test/fake_world.mjs";

export function reportPaths(dir) {
  const state = join(dir, "data", "arb_state.json");
  return {
    log: join(dir, "arb_bot_live.log"),
    state,
    journal: join(dir, "data", "arb_state.journal.jsonl"),
    lock: `${state}.lock`,
    signals: join(dir, "data", "signals.csv"),
    stop: join(dir, "data", "STOP"),
    priceLog: join(dir, "data", "price_log_v2.csv"),
  };
}

export function ensureDirs(paths) {
  mkdirSync(dirname(paths.state), { recursive: true });
  mkdirSync(dirname(paths.log), { recursive: true });
}

export const logLine = (tMs, tag, step, msg) => `${new Date(tMs).toISOString()} [${tag}] [${step}] ${msg}\n`;

class StopHere extends Error {}

/**
 * One auto-mode cycle from the buy intent to its end (DONE, ABORTED or a halt).
 * `intent(w)` overrides parts of the buy intent; `stopAtPhase` leaves the cycle in flight there,
 * as if the page were opened while the bot is still working.
 */
export async function simulateCycle(paths, { startMs, world = {}, prepare = null, timing = {}, intent = null, stopAtPhase = null }) {
  ensureDirs(paths);
  const w = createWorld({ nowMs: startMs, ...world });
  if (prepare) prepare(w);
  const store = createStateStore({ file: paths.state, now: () => new Date(w.nowMs) });
  store.load();
  store.begin(autoIntent(w, intent ? intent(w) : {}));
  const ports = w.ports(store);
  ports.log = (step, msg) => appendFileSync(paths.log, logLine(w.nowMs, "LIVE", step, msg));
  if (stopAtPhase) {
    const sleep = ports.sleep;
    ports.sleep = async (ms) => {
      if (store.state.phase === stopAtPhase) throw new StopHere();
      return sleep(ms);
    };
  }
  try {
    const state = await runCycle(ports, timing);
    return { w, state, halted: false, inFlight: false };
  } catch (e) {
    if (e instanceof StopHere) return { w, state: store.state, halted: false, inFlight: true };
    if (!(e instanceof CycleHaltedError)) throw e;
    return { w, state: store.state, halted: true, inFlight: false };
  }
}

export const SETTINGS = {
  product: "AKT-USDC",
  bridgeAkt: "1000.00",
  buyAkt: "1000.04",
  takerFeePct: "0.5",
  takerFeeSource: 'Coinbase fee tier "Intro"',
  minNetUsd: "3.00",
  cushionBps: "100",
  slippageBps: 50,
  maxUsdcPerCycle: "450.00",
  confirmTicks: 2,
  pollMs: 1000,
  jupPollMs: 2500,
  akashAddress: "akash1exampleexampleexampleexampleexample00",
  solanaAddress: "So1anaExampleExampleExampleExampleExample0000",
  stopFile: "/somewhere/reports/data/STOP",
  signalsFile: "/somewhere/reports/data/signals.csv",
};

/** The line the bot prints at start, followed by its settings object. */
export function initBlock(tMs, { live = false, settings = SETTINGS } = {}) {
  const tag = live ? "LIVE" : "DRY-RUN";
  const msg = live ? "Auto mode, LIVE" : "Auto mode, SHADOW run: signals are logged, nothing is bought";
  return `${logLine(tMs, tag, "INIT", msg)}${JSON.stringify(settings, null, 2)}\n`;
}

/** A routine evaluation line in the bot's format, from a cost and a premium. */
export function watchLine(tMs, { costUsd = 402.5, premiumPct, cushion = 0.01, minNetUsd = 3, live = false }) {
  const out = costUsd * (1 + premiumPct / 100);
  const net = out * (1 - cushion) - costUsd;
  const ok = net >= minNetUsd;
  const premium = (Math.trunc(premiumPct * 100) / 100).toFixed(2);
  const msg =
    `limit ${(costUsd / 1005.19).toFixed(4)} (3 levels) | cost ${costUsd.toFixed(6)} | Solana out ${out.toFixed(6)} | ` +
    `net after cushion ${net.toFixed(6)} | premium ${premium}%${ok ? " | OK" : " | blocked: not_profitable"}`;
  return logLine(tMs, live ? "LIVE" : "DRY-RUN", "WATCH", msg);
}

export const SIGNALS_HEADER =
  "ts,type,signal_ts,buy_akt,limit_price,taker_fee_pct,worst_cost_usd,expected_cost_usd,jup_out_usd," +
  "net_after_cushion_usd,expected_net_usd,premium_pct,delay_sec,later_out_usd,later_net_usd,later_gate_open";

export function signalRows(tMs, { costUsd = 402.5, premiumPct = 2.4, laterPremiumPct = null, delaySec = 144 }) {
  const ts = new Date(tMs).toISOString();
  const out = costUsd * (1 + premiumPct / 100);
  const rows = [
    [ts, "signal", ts, "1000.04", "0.4004", "0.5", costUsd.toFixed(6), (costUsd - 0.2).toFixed(6), out.toFixed(6),
      (out * 0.99 - costUsd).toFixed(6), (out - costUsd + 0.2).toFixed(6), premiumPct.toFixed(2), "", "", "", ""].join(","),
  ];
  if (laterPremiumPct !== null) {
    const later = costUsd * (1 + laterPremiumPct / 100);
    rows.push(
      [new Date(tMs + delaySec * 1000).toISOString(), "followup", ts, "", "", "", costUsd.toFixed(6), "", "", "", "", "",
        delaySec, later.toFixed(6), (later - costUsd).toFixed(6), later * 0.99 >= costUsd].join(","),
    );
  }
  return `${rows.join("\n")}\n`;
}

export function writeFile(file, content) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
}
