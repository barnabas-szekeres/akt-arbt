// Everything the dashboard shows, computed from the bot's files. Read-only: this module
// opens files for reading and never writes, signs, or calls any network service.

import { existsSync, readFileSync } from "node:fs";
import { createBotLog, createPriceLog, redact } from "./botlog.mjs";
import { createJournal } from "./journal.mjs";
import { createSignals } from "./signals.mjs";
import { createTail } from "./tail.mjs";

export const RANGES = { "24h": 86_400_000, "7d": 7 * 86_400_000, "30d": 30 * 86_400_000, all: null };

const LOG_FRESH_SEC = 120; // the watch loop prints a status line every 15 s
const CYCLE_FRESH_SEC = 600; // during a cycle the bot can be quiet while it waits for the bridge
const MAX_ROWS = 100;
const MAX_EVENTS = 40;

const round = (value, digits = 6) => (value === null || value === undefined ? null : Math.round(value * 10 ** digits) / 10 ** digits);
const sum = (list, pick) => list.reduce((acc, item) => acc + (pick(item) ?? 0), 0);
const isoOrNull = (ms) => (ms === null || ms === undefined ? null : new Date(ms).toISOString());

export function createDashboardData({ files, now = Date.now }) {
  const botLog = createBotLog();
  const priceLog = createPriceLog();
  const journal = createJournal();
  const signals = createSignals();

  const tails = {
    log: createTail(files.log, { onLine: botLog.onLine, onReset: botLog.reset }),
    journal: createTail(files.journal, { onLine: journal.onLine, onReset: journal.reset }),
    signals: createTail(files.signals, { onLine: signals.onLine, onReset: signals.reset }),
    priceLog: createTail(files.priceLog, { onLine: priceLog.onLine, onReset: priceLog.reset }),
  };

  let info = {};
  let stateFile = null;
  let stateUnreadable = false;

  /** Pick up whatever was appended to the files since the last call. */
  function refresh() {
    for (const [name, tail] of Object.entries(tails)) {
      try {
        info[name] = tail.poll();
      } catch (e) {
        info[name] = { exists: false, error: e.code ?? "read_error" };
      }
    }
    stateFile = null;
    stateUnreadable = false;
    if (existsSync(files.state)) {
      try {
        const parsed = JSON.parse(readFileSync(files.state, "utf8"));
        if (parsed && typeof parsed === "object" && typeof parsed.phase === "string") stateFile = parsed;
        else stateUnreadable = true;
      } catch {
        stateUnreadable = true; // possibly caught mid-write; the next refresh reads it again
      }
    }
    info.state = { exists: stateFile !== null || stateUnreadable };
    info.stop = { exists: existsSync(files.stop) };
    info.lock = { exists: existsSync(files.lock) };
  }

  function summary(rangeKey = "all") {
    const range = Object.hasOwn(RANGES, rangeKey) ? rangeKey : "all";
    const nowMs = now();
    const fromMs = RANGES[range] === null ? null : nowMs - RANGES[range];
    const inRange = (ms) => fromMs === null || (ms !== null && ms >= fromMs);

    const log = botLog.snapshot();
    const allCycles = journal.cycles(stateFile);
    const current = allCycles.findLast((c) => c.open) ?? null;
    const cycles = allCycles.filter((c) => inRange(c.startedAt ? Date.parse(c.startedAt) : null));

    // --- bot status, from the log's freshness and the cycle on disk ---
    const logAgeSec = log.lastLineAtMs === null ? null : Math.max(0, Math.round((nowMs - log.lastLineAtMs) / 1000));
    let status;
    if (current?.phase === "HALTED_NEEDS_OPERATOR") status = "halted";
    else if (current) status = logAgeSec !== null && logAgeSec <= CYCLE_FRESH_SEC ? "in_cycle" : "cycle_stale";
    else if (logAgeSec === null) status = "no_log";
    else if (logAgeSec <= LOG_FRESH_SEC) status = info.stop?.exists ? "stop_requested" : "watching";
    else status = "not_running";

    // --- market: the bot's latest evaluation and how far it is from a signal ---
    const w = log.latestWatch;
    const s = log.settings;
    let market = null;
    if (w) {
      const minNet = s ? Number(s.minNetUsd) : NaN;
      const cushion = s ? Number(s.cushionBps) / 10_000 : NaN;
      const known = Number.isFinite(minNet) && Number.isFinite(cushion) && w.costUsd > 0;
      const signalPremiumPct = known ? ((1 + minNet / w.costUsd) / (1 - cushion) - 1) * 100 : null;
      market = {
        at: isoOrNull(w.atMs),
        ageSec: Math.max(0, Math.round((nowMs - w.atMs) / 1000)),
        ok: w.ok,
        blockers: w.blockers,
        limitPrice: w.limitPrice,
        levels: w.levels,
        costUsd: w.costUsd,
        outUsd: w.outUsd,
        netAfterCushionUsd: w.netAfterCushionUsd,
        premiumPct: w.premiumPct,
        signalPremiumPct: round(signalPremiumPct, 2),
        gapPct: signalPremiumPct === null ? null : round(signalPremiumPct - w.premiumPct, 2),
        gapUsd: known ? round(minNet - w.netAfterCushionUsd, 2) : null,
      };
    }

    // --- totals over the cycles of the selected period ---
    const sold = cycles.filter((c) => c.outUsd !== null);
    const withNet = sold.filter((c) => c.netUsd !== null);
    const done = cycles.filter((c) => c.phase === "DONE");
    const nets = withNet.map((c) => c.netUsd);
    const lastSale = sold.map((c) => c.times.sold).filter(Boolean).sort().at(-1) ?? null;
    const durations = done.map((c) => c.durationSec).filter((d) => d !== null);
    const totals = {
      sales: sold.length,
      salesWithoutCost: sold.length - withNet.length,
      realizedUsd: round(sum(withNet, (c) => c.netUsd)),
      soldAkt: round(sum(sold, (c) => c.soldAkt)),
      soldUsd: round(sum(sold, (c) => c.outUsd)),
      costUsd: round(sum(withNet, (c) => c.costUsd)),
      avgNetUsd: nets.length ? round(sum(withNet, (c) => c.netUsd) / nets.length) : null,
      bestNetUsd: nets.length ? Math.max(...nets) : null,
      worstNetUsd: nets.length ? Math.min(...nets) : null,
      cyclesStarted: cycles.length,
      cyclesDone: done.length,
      cyclesAborted: cycles.filter((c) => c.phase === "ABORTED").length,
      cyclesAbandoned: cycles.filter((c) => c.abandoned !== null).length,
      avgDurationSec: durations.length ? Math.round(sum(durations, (d) => d) / durations.length) : null,
      lastSaleAt: lastSale,
    };

    // --- shadow-mode signals ---
    const sig = signals.list().filter((x) => inRange(x.t));
    const followed = sig.filter((x) => x.followUp !== null);
    const signalStats = {
      count: sig.length,
      followedUp: followed.length,
      gateOpenLater: followed.filter((x) => x.followUp.gateOpen).length,
      avgLaterNetUsd: followed.length ? round(sum(followed, (x) => x.followUp.netUsd) / followed.length, 2) : null,
      lastAt: sig.at(-1)?.at ?? null,
      rows: sig.slice(-MAX_ROWS).reverse().map(({ t, ...row }) => row),
    };

    // --- premium history: the bot's own evaluations, or price_watch when the bot logged none ---
    let source = "bot";
    let series = botLog.series.range(fromMs, nowMs);
    if (series.points.length === 0) {
      const alt = priceLog.series.range(fromMs, nowMs);
      if (alt.points.length > 0) {
        series = alt;
        source = "price_watch";
      } else source = null;
    }

    return {
      generatedAt: new Date(nowMs).toISOString(),
      range,
      rangeFrom: isoOrNull(fromMs),
      bot: {
        status,
        mode: log.lastTag === null ? null : log.lastTag === "LIVE" ? "live" : "shadow",
        lastLogAt: isoOrNull(log.lastLineAtMs),
        logAgeSec,
        stopRequested: Boolean(info.stop?.exists),
        stateUnreadable,
        settings: s,
        settingsAt: isoOrNull(log.settingsAtMs),
      },
      market,
      cycle: current,
      totals,
      cycles: cycles.slice(-MAX_ROWS).reverse(),
      signals: signalStats,
      series: {
        source,
        bucketSec: series.bucketMs / 1000,
        points: series.points,
        peak: series.peak ? { at: isoOrNull(series.peak.t), premiumPct: series.peak.value } : null,
        signalPremiumPct: market?.signalPremiumPct ?? null,
      },
      events: log.events
        .filter((e) => inRange(e.t))
        .slice(-MAX_EVENTS)
        .reverse()
        .map((e) => ({ at: isoOrNull(e.t), step: e.step, live: e.live, text: redact(e.text) })),
      sources: {
        log: Boolean(info.log?.exists),
        journal: Boolean(info.journal?.exists),
        signals: Boolean(info.signals?.exists),
        state: Boolean(info.state?.exists),
        priceLog: Boolean(info.priceLog?.exists),
      },
    };
  }

  return { refresh, summary };
}
