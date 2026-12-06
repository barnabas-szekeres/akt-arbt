// Reads the bot's own log (stdout of sink_arb_bot.mjs). Keeps the latest evaluation, a
// per-minute history of the premium, the settings the bot printed at start, and a short
// list of notable lines with anything secret-looking removed.

const LINE = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z) \[(DRY-RUN|LIVE)\] \[([A-Za-z0-9_-]+)\] (.*)$/;
const WATCH =
  /^limit ([\d.]+) \((\d+) levels?\) \| cost (-?[\d.]+) \| Solana out (-?[\d.]+) \| net after cushion (-?[\d.]+) \| premium (-?[\d.]+)%(?: \| blocked: (.*)| \| OK)$/;

const SETTINGS_KEYS = [
  "product",
  "bridgeAkt",
  "buyAkt",
  "takerFeePct",
  "takerFeeSource",
  "minNetUsd",
  "cushionBps",
  "slippageBps",
  "maxUsdcPerCycle",
  "confirmTicks",
  "pollMs",
  "jupPollMs",
];

const MAX_EVENTS = 300;
const MAX_BLOCK_LINES = 300;
const MAX_TEXT = 400;
const HIDDEN = "[rejtve]";
const shorten = (value) => `${value.slice(0, 8)}…${value.slice(-4)}`;

/** Remove anything that could be a credential from a log line before it leaves the server. */
export function redact(text) {
  let out = String(text);
  out = out.replace(/-----BEGIN [^-]+-----[\s\S]*?(?:-----END [^-]+-----|$)/g, HIDDEN);
  out = out.replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, HIDDEN);
  // URLs keep only scheme and host: RPC providers put API keys into the path or the query.
  out = out.replace(/\b(https?:\/\/)([^\s/"'<>?#]+)[^\s"'<>]*/gi, (_m, scheme, host) => `${scheme}${host.replace(/^.*@/, "")}`);
  // Wallet addresses are shortened; transaction ids (longer) stay whole so they can be looked up.
  out = out.replace(/\bakash1[0-9a-z]{38}\b/g, shorten);
  out = out.replace(/(?<![1-9A-HJ-NP-Za-km-z])[1-9A-HJ-NP-Za-km-z]{32,44}(?![1-9A-HJ-NP-Za-km-z])/g, shorten);
  out = out.replace(/\bbearer\s+\S+/gi, `Bearer ${HIDDEN}`);
  out = out.replace(/\b(mnemonic|seed(?: phrase)?)\b["']?\s*[:=].*/gi, (_m, name) => `${name}=${HIDDEN}`);
  out = out.replace(
    /\b(api[-_ ]?key|x-api-key|secret|token|password|passphrase|authorization|private[-_ ]?key)\b["']?\s*[:=]\s*("[^"]*"|'[^']*'|[^\s,;}]+)/gi,
    (_m, name) => `${name}=${HIDDEN}`,
  );
  return out.length > MAX_TEXT ? `${out.slice(0, MAX_TEXT)}…` : out;
}

const BUCKET_STEPS_SEC = [60, 120, 300, 600, 900, 1800, 3600, 7200, 14_400, 21_600, 43_200, 86_400];

/** Per-minute aggregates of one measured value, re-bucketed on demand for a chart. */
export function createMinuteSeries() {
  let minutes = new Map();
  let firstMs = null;

  return {
    add(tMs, value) {
      if (!Number.isFinite(tMs) || !Number.isFinite(value)) return;
      const key = Math.floor(tMs / 60_000) * 60_000;
      const m = minutes.get(key);
      if (m) {
        m.n += 1;
        m.sum += value;
        if (value < m.min) m.min = value;
        if (value > m.max) m.max = value;
      } else {
        minutes.set(key, { n: 1, sum: value, min: value, max: value });
        if (firstMs === null || key < firstMs) firstMs = key;
      }
    },
    clear() {
      minutes = new Map();
      firstMs = null;
    },
    get firstMs() {
      return firstMs;
    },
    /** { bucketMs, points: [{ t, mean, min, max }], peak: { t, value } | null } for [fromMs, toMs]. */
    range(fromMs, toMs, maxBuckets = 360) {
      const from = fromMs ?? firstMs ?? toMs;
      const spanSec = Math.max(60, (toMs - from) / 1000);
      const stepSec = BUCKET_STEPS_SEC.find((s) => spanSec / s <= maxBuckets) ?? BUCKET_STEPS_SEC.at(-1);
      const bucketMs = stepSec * 1000;
      const buckets = new Map();
      let peak = null;
      for (const [key, m] of minutes) {
        if (key < from - 60_000 || key > toMs) continue;
        const b = Math.floor(key / bucketMs) * bucketMs;
        const agg = buckets.get(b);
        if (agg) {
          agg.n += m.n;
          agg.sum += m.sum;
          if (m.min < agg.min) agg.min = m.min;
          if (m.max > agg.max) agg.max = m.max;
        } else {
          buckets.set(b, { n: m.n, sum: m.sum, min: m.min, max: m.max });
        }
        if (peak === null || m.max > peak.value) peak = { t: key, value: m.max };
      }
      const points = [...buckets.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([t, a]) => ({ t, mean: round(a.sum / a.n, 4), min: a.min, max: a.max }));
      return { bucketMs, points, peak };
    },
  };
}

const round = (value, digits) => Math.round(value * 10 ** digits) / 10 ** digits;

export function createBotLog() {
  const series = createMinuteSeries();
  let lastLineAtMs = null;
  let lastTag = null;
  let lastStep = null;
  let latestWatch = null;
  let settings = null;
  let settingsAtMs = null;
  let events = [];
  let block = null;

  function reset() {
    series.clear();
    lastLineAtMs = null;
    lastTag = null;
    lastStep = null;
    latestWatch = null;
    settings = null;
    settingsAtMs = null;
    events = [];
    block = null;
  }

  function finishBlock() {
    const text = block.lines.join("\n");
    const step = block.step;
    const atMs = block.atMs;
    block = null;
    if (step !== "INIT") return;
    try {
      const parsed = JSON.parse(text);
      const picked = {};
      for (const key of SETTINGS_KEYS) {
        const v = parsed[key];
        if (typeof v === "string" || typeof v === "number") picked[key] = v;
      }
      if (Object.keys(picked).length > 0) {
        settings = picked;
        settingsAtMs = atMs;
      }
    } catch {
      // not a settings object
    }
  }

  function onLine(line) {
    const m = LINE.exec(line);
    if (!m) {
      // The bot prints objects as indented JSON right after the line they belong to.
      if (block) {
        block.lines.push(line);
        if (line === "}") finishBlock();
        else if (block.lines.length > MAX_BLOCK_LINES) block = null;
      } else if (line === "{" && lastStep !== null) {
        block = { step: lastStep, atMs: lastLineAtMs, lines: [line] };
      }
      return;
    }
    block = null;
    const tMs = Date.parse(m[1]);
    if (!Number.isFinite(tMs)) return;
    lastLineAtMs = tMs;
    lastTag = m[2];
    lastStep = m[3];
    const msg = m[4];

    if (lastStep === "WATCH") {
      const w = WATCH.exec(msg);
      if (w) {
        const premiumPct = Number(w[6]);
        latestWatch = {
          atMs: tMs,
          limitPrice: Number(w[1]),
          levels: Number(w[2]),
          costUsd: Number(w[3]),
          outUsd: Number(w[4]),
          netAfterCushionUsd: Number(w[5]),
          premiumPct,
          ok: w[7] === undefined,
          blockers: w[7] ? w[7].split(", ").map((b) => redact(b)) : [],
        };
        series.add(tMs, premiumPct);
        return; // routine evaluation: not an event
      }
    }
    events.push({ t: tMs, step: lastStep, live: lastTag === "LIVE", text: redact(msg) });
    if (events.length > MAX_EVENTS) events = events.slice(-MAX_EVENTS);
  }

  return {
    onLine,
    reset,
    series,
    snapshot: () => ({ lastLineAtMs, lastTag, latestWatch, settings, settingsAtMs, events }),
  };
}

/** price_watch.mjs output: used for the chart only when the bot itself logged no evaluations. */
export function createPriceLog() {
  const series = createMinuteSeries();
  let cols = null;
  return {
    series,
    reset() {
      series.clear();
      cols = null;
    },
    onLine(line) {
      if (line === "") return;
      const cells = line.split(",");
      if (cols === null) {
        cols = { ts: cells.indexOf("ts"), premium: cells.indexOf("premium_vs_cb_cost_pct") };
        return;
      }
      if (cols.ts < 0 || cols.premium < 0) return;
      series.add(Date.parse(cells[cols.ts]), Number(cells[cols.premium]));
    },
  };
}
