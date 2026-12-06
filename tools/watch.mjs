// The buy trigger for --auto: poll the Coinbase book and the Solana quote, and report a
// signal only when the full round trip is profitable on several consecutive looks and is
// re-confirmed with a quote fetched at the last moment. No dependencies beyond arb_math.

import { evaluateEntry, fmtUsd, formatDecimal } from "./arb_math.mjs";

export const WATCH_DEFAULTS = {
  healthEveryMs: 30_000,
  statusEveryMs: 15_000,
  maxConsecutiveErrors: 20,
};

function evaluate(params, book, quote) {
  return evaluateEntry({
    asks: book.asks,
    buyUakt: params.buyUakt,
    takerFeePpm: params.takerFeePpm,
    outMicro: quote.outMicro,
    fixedCostsMicro: params.fixedCostsMicro,
    minProfitMicro: params.minNetMicro,
    cushionBps: params.cushionBps,
    minPremiumBps: params.minPremiumBps,
    maxNotionalMicro: params.maxNotionalMicro,
  });
}

export function describeEvaluation(ev, quote, blockers) {
  if (ev.reason === "insufficient_depth") {
    return `book too thin (${formatDecimal(ev.availableUakt, 6, 2)} AKT visible) | blocked: ${blockers.join(", ")}`;
  }
  return (
    `limit ${formatDecimal(ev.limitPriceMicro, 6, 4)} (${ev.levelsUsed} level${ev.levelsUsed === 1 ? "" : "s"}) | ` +
    `cost ${fmtUsd(ev.worstCostMicro)} | Solana out ${fmtUsd(quote.outMicro)} | ` +
    `net after cushion ${fmtUsd(ev.worstNetMicro)} | premium ${(Number(ev.premiumBps) / 100).toFixed(2)}%` +
    (blockers.length ? ` | blocked: ${blockers.join(", ")}` : " | OK")
  );
}

/**
 * Resolves with { ev, quote, book } when a buy signal is confirmed, or with null when
 * `shouldStop()` turns true. Throws after too many consecutive failures.
 *
 * deps = {
 *   params: { pollMs, jupPollMs, confirmTicks, buyUakt, takerFeePpm, fixedCostsMicro, minNetMicro,
 *             cushionBps, minPremiumBps, maxNotionalMicro, maxImpactBps, ...WATCH_DEFAULTS },
 *   getBook() -> { asks }, getQuote() -> { outMicro, priceImpactBps, fetchedAtMs },
 *   getHealth() -> { ok, failed: [] }, now(), sleep(ms), log(step, msg), shouldStop(),
 *   onTick?({ ev, quote, book, good, blockers, streak })
 * }
 */
export async function watchForEntry({ params, getBook, getQuote, getHealth, now, sleep, log, shouldStop, onTick = null }) {
  const c = { ...WATCH_DEFAULTS, ...params };
  const maxQuoteAgeMs = c.maxQuoteAgeMs ?? 2 * c.jupPollMs + 1_500;
  let quote = null;
  let health = null;
  let healthAt = -Infinity;
  let streak = 0;
  let errors = 0;
  let lastStatusAt = -Infinity;
  let lastGood = null;

  for (;;) {
    const tickStart = now();
    if (shouldStop()) return null;
    try {
      const needQuote = quote === null || tickStart - quote.fetchedAtMs >= c.jupPollMs;
      const [book, q] = await Promise.all([getBook(), needQuote ? getQuote() : null]);
      if (q) quote = q;
      if (tickStart - healthAt >= c.healthEveryMs) {
        health = await getHealth();
        healthAt = now();
      }

      const ev = evaluate(c, book, quote);
      const blockers = [];
      if (!ev.ok) blockers.push(ev.reason);
      if (!health.ok) blockers.push(`health: ${health.failed.join(", ")}`);
      if (now() - quote.fetchedAtMs > maxQuoteAgeMs) blockers.push("stale_quote");
      if (quote.priceImpactBps > c.maxImpactBps) blockers.push("price_impact");
      const good = blockers.length === 0;
      streak = good ? streak + 1 : 0;

      if (onTick) await onTick({ ev, quote, book, good, blockers, streak });
      if (good !== lastGood || tickStart - lastStatusAt >= c.statusEveryMs) {
        log("WATCH", describeEvaluation(ev, quote, blockers));
        lastStatusAt = tickStart;
        lastGood = good;
      }

      if (streak >= c.confirmTicks) {
        // Last look: the order goes out only against a quote fetched right now.
        const fresh = await getQuote();
        quote = fresh;
        const confirmed = evaluate(c, book, fresh);
        if (confirmed.ok && fresh.priceImpactBps <= c.maxImpactBps) return { ev: confirmed, quote: fresh, book };
        log("WATCH", `signal not confirmed by the fresh quote (${confirmed.reason ?? "price_impact"}); still watching`);
        streak = 0;
      }
      errors = 0;
    } catch (e) {
      errors += 1;
      streak = 0;
      if (errors >= c.maxConsecutiveErrors) {
        throw new Error(`watch loop gave up after ${errors} consecutive errors; last: ${e.message}`);
      }
      log("WATCH", `transient error (${errors}/${c.maxConsecutiveErrors}): ${e.message}`);
    }
    await sleep(Math.max(0, c.pollMs - (now() - tickStart)));
  }
}
