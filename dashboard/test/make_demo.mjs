#!/usr/bin/env node
// Writes a made-up reports folder so the dashboard can be looked at without a running bot:
//
//   node test/make_demo.mjs /tmp/arb-demo [watching|in-flight|halted]
//   ARB_REPORTS_DIR=/tmp/arb-demo DASHBOARD_TOKEN=<24+ characters> node server/server.mjs
//
// The cycles are produced by the bot's real state machine against its simulated world; the
// prices are invented. Nothing here touches real files of the bot.

import { appendFileSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { initBlock, logLine, reportPaths, SIGNALS_HEADER, signalRows, simulateCycle, watchLine, writeFile } from "./fixtures.mjs";

const dir = resolve(process.argv[2] ?? "demo-reports");
const scenario = process.argv[3] ?? "watching";
const files = reportPaths(dir);
rmSync(dir, { recursive: true, force: true });

const AKT = 1_000_000n;
const HOUR = 3_600_000;
const now = Date.now();
const start = now - 4 * 24 * HOUR;

// Premium path: usually a little below zero, with one afternoon where Solana ran ahead.
const episodeFrom = now - 31 * HOUR;
const episodeTo = now - 24 * HOUR;
function premiumAt(t) {
  const wobble = Math.sin(t / 1_700_000) * 0.22 + Math.sin(t / 290_000) * 0.12 + Math.sin(t / 61_000) * 0.07;
  let base = -1.75 + Math.sin(t / 21_600_000) * 0.35;
  if (t >= episodeFrom && t <= episodeTo) {
    const x = (t - episodeFrom) / (episodeTo - episodeFrom);
    base += 4.6 * Math.exp(-((x - 0.12) ** 2) / 0.004) + 3.9 * Math.sin(Math.PI * x) ** 0.6;
  }
  return base + wobble;
}

let log = initBlock(start);
let signals = `${SIGNALS_HEADER}\n`;
let lastSignal = -Infinity;
const outage = [now - 58 * HOUR, now - 55 * HOUR]; // the bot was stopped for three hours
const shadowUntil = now - 20 * HOUR;
for (let t = start + 1000; t < shadowUntil; t += 15_000) {
  if (t > outage[0] && t < outage[1]) continue;
  if (t - 15_000 <= outage[1] && t > outage[1]) log += initBlock(t - 500);
  const premiumPct = premiumAt(t);
  log += watchLine(t, { costUsd: 402.5 + Math.sin(t / 9_000_000) * 3, premiumPct });
  if (premiumPct >= 1.8 && t - lastSignal > 20 * 60_000) {
    lastSignal = t;
    signals += signalRows(t, { premiumPct, laterPremiumPct: premiumAt(t + 144_000) - 0.25 });
    log += logLine(t + 200, "DRY-RUN", "SHADOW", `SIGNAL: would buy 1000.04 AKT (premium ${premiumPct.toFixed(2)}%). Follow-up quote in 144s.`);
  }
}
writeFile(files.log, log);
writeFile(files.signals, signals);

// Live from 20 hours ago: a few completed cycles, one order that did not fill.
appendFileSync(files.log, initBlock(shadowUntil, { live: true }));
const buyAt = (price) => (w) => ({
  buy: { clientOrderId: `cid-${w.nowMs}`, buyUakt: 1001n * AKT, baseSize: "1001", limitPrice: price, decidedAtMs: w.nowMs, preAktAvailUakt: w.cbAktUakt },
});
const live = [
  { at: now - 19 * HOUR, ask: 399_000n, limit: "0.3990", sol: 410_600n },
  { at: now - 17.5 * HOUR, ask: 400_800n, limit: "0.4008", sol: 409_900n },
  { at: now - 16 * HOUR, ask: 401_500n, limit: "0.4010", sol: 409_000n }, // the market moved above the limit: nothing bought
  { at: now - 9 * HOUR, ask: 398_200n, limit: "0.3982", sol: 406_300n },
];
for (const c of live) {
  appendFileSync(files.log, logLine(c.at - 300, "LIVE", "AUTO", `SIGNAL: buying 1001.00 AKT, FOK limit ${c.limit}.`));
  await simulateCycle(files, {
    startMs: c.at,
    world: { askPriceMicro: c.ask, takerFeePpm: 5000n, withdrawLatencyMs: 11_000, priceMicroPerAkt: () => c.sol },
    intent: buyAt(c.limit),
  });
}
let tail = "";
for (let t = now - 8.9 * HOUR; t < now - 20_000; t += 15_000) tail += watchLine(t, { costUsd: 403.2, premiumPct: premiumAt(t), live: true });
appendFileSync(files.log, tail);

if (scenario === "in-flight" || scenario === "halted") {
  appendFileSync(files.log, logLine(now - 200_000, "LIVE", "AUTO", "SIGNAL: buying 1001.00 AKT, FOK limit 0.4004."));
  await simulateCycle(files, {
    startMs: now - 195_000,
    world: {
      askPriceMicro: 400_400n,
      takerFeePpm: 5000n,
      withdrawLatencyMs: 11_000,
      priceMicroPerAkt: () => 411_000n,
      ...(scenario === "halted" ? { sendRejects: "HTTP 402 two_factor_required" } : {}),
    },
    intent: buyAt("0.4004"),
    stopAtPhase: scenario === "in-flight" ? "DEPOSIT_COMMITTED" : null,
  });
} else {
  appendFileSync(files.log, watchLine(now - 4000, { costUsd: 403.2, premiumPct: premiumAt(now), live: true }));
}

console.log(`Demo data (${scenario}) written to ${dir}`);
