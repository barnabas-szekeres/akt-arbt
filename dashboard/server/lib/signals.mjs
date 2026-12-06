// Shadow-mode signals (reports/data/signals.csv): every "signal" row and, when it exists, the
// follow-up row written once the withdrawal + bridge time has passed.

const num = (v) => {
  if (v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

export function createSignals() {
  let cols = null;
  let bySignalTs = new Map();

  return {
    reset() {
      cols = null;
      bySignalTs = new Map();
    },
    onLine(line) {
      if (line === "") return;
      const cells = line.split(",");
      if (cols === null) {
        cols = Object.fromEntries(cells.map((name, i) => [name, i]));
        return;
      }
      const get = (name) => (cols[name] === undefined ? undefined : cells[cols[name]]);
      const signalTs = get("signal_ts");
      const tMs = Date.parse(signalTs);
      if (!Number.isFinite(tMs)) return;
      const key = new Date(tMs).toISOString();
      if (get("type") === "signal") {
        bySignalTs.set(key, {
          t: tMs,
          at: key,
          buyAkt: num(get("buy_akt")),
          limitPrice: num(get("limit_price")),
          takerFeePct: num(get("taker_fee_pct")),
          worstCostUsd: num(get("worst_cost_usd")),
          expectedCostUsd: num(get("expected_cost_usd")),
          outUsd: num(get("jup_out_usd")),
          netAfterCushionUsd: num(get("net_after_cushion_usd")),
          expectedNetUsd: num(get("expected_net_usd")),
          premiumPct: num(get("premium_pct")),
          followUp: null,
        });
      } else if (get("type") === "followup") {
        const signal = bySignalTs.get(key);
        if (!signal) return;
        signal.followUp = {
          delaySec: num(get("delay_sec")),
          outUsd: num(get("later_out_usd")),
          netUsd: num(get("later_net_usd")),
          gateOpen: get("later_gate_open") === "true",
        };
      }
    },
    /** Signals oldest first. */
    list: () => [...bySignalTs.values()].sort((a, b) => a.t - b.t),
  };
}
