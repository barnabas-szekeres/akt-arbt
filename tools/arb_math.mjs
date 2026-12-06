// Pure integer math for the arbitrage decision. No dependencies, no I/O.
//
// Units (all BigInt):
//   AKT amounts   -> uakt        (1e-6 AKT)
//   USDC amounts  -> micro-USDC  (1e-6 USDC)
//   prices        -> micro-USDC per whole AKT
//   rates         -> ppm (1e-6) for fees, bps (1e-4) for cushions and slippage
//
// Rounding is always against us: costs round up, proceeds round down.

export const UAKT_PER_AKT = 1_000_000n;
export const BPS = 10_000n;
export const PPM = 1_000_000n;

/**
 * Parse a plain decimal string ("382.5", "0.0001") into a scaled BigInt.
 * `round` decides what happens to digits beyond `decimals`:
 *   "error" (default) throws, "floor" truncates, "ceil" rounds away from zero.
 */
export function parseDecimal(input, decimals = 6, round = "error") {
  const s = String(input).trim();
  const m = /^(-?)(\d+)(?:\.(\d*))?$/.exec(s);
  if (!m) throw new Error(`Invalid decimal number: "${input}"`);
  const [, sign, whole, frac = ""] = m;
  const kept = frac.slice(0, decimals).padEnd(decimals, "0");
  const dropped = frac.slice(decimals);
  let scaled = BigInt(whole) * 10n ** BigInt(decimals) + BigInt(kept || "0");
  if (/[1-9]/.test(dropped)) {
    if (round === "error") throw new Error(`"${input}" has more than ${decimals} decimal places`);
    if (round === "ceil") scaled += 1n;
  }
  return sign ? -scaled : scaled;
}

/** Format a scaled BigInt as a decimal string, trimming trailing zeros down to `minFraction` digits. */
export function formatDecimal(value, decimals = 6, minFraction = 0) {
  const v = BigInt(value);
  const neg = v < 0n;
  const abs = neg ? -v : v;
  const base = 10n ** BigInt(decimals);
  const whole = abs / base;
  let frac = (abs % base).toString().padStart(decimals, "0");
  while (frac.length > minFraction && frac.endsWith("0")) frac = frac.slice(0, -1);
  return `${neg ? "-" : ""}${whole}${frac ? `.${frac}` : ""}`;
}

/** USD string with 2..6 decimals, for logs. */
export const fmtUsd = (micro) => formatDecimal(micro, 6, 2);
/** AKT string with 2..6 decimals, for logs. */
export const fmtAkt = (uakt) => formatDecimal(uakt, 6, 2);

export function ceilDiv(a, b) {
  if (b <= 0n) throw new Error("ceilDiv: divisor must be positive");
  if (a < 0n) throw new Error("ceilDiv: dividend must be non-negative");
  return (a + b - 1n) / b;
}

export function roundDownTo(value, step) {
  return value - (value % step);
}

export function roundUpTo(value, step) {
  const r = value % step;
  return r === 0n ? value : value + (step - r);
}

/** USDC needed to buy `sizeUakt` at `priceMicro`, rounded up. */
export function notionalMicro(sizeUakt, priceMicro) {
  return ceilDiv(sizeUakt * priceMicro, UAKT_PER_AKT);
}

/** Fee on a notional at `feePpm`, rounded up. */
export function feeMicro(notional, feePpm) {
  return ceilDiv(notional * feePpm, PPM);
}

/** "0.006" (a rate, as Coinbase reports it) -> 6000n ppm. Extra digits round up. */
export function rateToPpm(rate) {
  const ppm = parseDecimal(rate, 6, "ceil");
  if (ppm < 0n || ppm > 100_000n) throw new Error(`Implausible fee rate: ${rate}`);
  return ppm;
}

/** "0.6" (a percentage, as a human types it) -> 6000n ppm. */
export function pctToPpm(pct) {
  const ppm = parseDecimal(pct, 4, "ceil");
  if (ppm < 0n || ppm > 100_000n) throw new Error(`Implausible fee percentage: ${pct}`);
  return ppm;
}

/**
 * Normalise an exchange ask ladder: [{ price: "0.3825", size: "12.36" }, ...]
 * -> [{ priceMicro, sizeUakt }] sorted best (lowest) first, empty levels dropped.
 */
export function normalizeAsks(rawAsks) {
  const out = [];
  for (const level of rawAsks ?? []) {
    const priceMicro = parseDecimal(level.price, 6, "ceil");
    const sizeUakt = parseDecimal(level.size, 6, "floor");
    if (priceMicro > 0n && sizeUakt > 0n) out.push({ priceMicro, sizeUakt });
  }
  out.sort((a, b) => (a.priceMicro < b.priceMicro ? -1 : a.priceMicro > b.priceMicro ? 1 : 0));
  return out;
}

/**
 * Walk the ask ladder for `baseUakt`.
 * Returns { ok: true, costMicro, bestPriceMicro, worstPriceMicro, levelsUsed }
 * or { ok: false, availableUakt } when the visible book is too thin.
 */
export function fillFromAsks(asks, baseUakt) {
  if (baseUakt <= 0n) throw new Error("fillFromAsks: amount must be positive");
  let remaining = baseUakt;
  let costMicro = 0n;
  let levelsUsed = 0;
  let worstPriceMicro = 0n;
  for (const level of asks) {
    if (remaining === 0n) break;
    const take = level.sizeUakt < remaining ? level.sizeUakt : remaining;
    costMicro += notionalMicro(take, level.priceMicro);
    worstPriceMicro = level.priceMicro;
    remaining -= take;
    levelsUsed += 1;
  }
  if (remaining > 0n) return { ok: false, availableUakt: baseUakt - remaining };
  return { ok: true, costMicro, bestPriceMicro: asks[0].priceMicro, worstPriceMicro, levelsUsed };
}

/** How much to buy so that `targetUakt` can be withdrawn after the network fee. */
export function buySizeUakt({ targetUakt, feeBufferUakt, baseStepUakt = 10_000n }) {
  return roundUpTo(targetUakt + feeBufferUakt, baseStepUakt);
}

/**
 * The one profitability rule, used both for the buy trigger and for the gate
 * before the one-way bridge deposit:
 *
 *     out * (1 - cushion)  >=  cost + minProfit
 *
 * The cushion is what lets the later swap (which enforces `floor = cost`
 * on-chain through its slippage threshold) still be sendable after an adverse
 * move of up to `cushionBps`. Keep cushionBps >= the swap slippage and
 * "gate passed" implies "swap sendable at an unchanged quote".
 */
export function gatePasses({ outMicro, costMicro, minProfitMicro = 0n, cushionBps }) {
  return outMicro * (BPS - cushionBps) >= (costMicro + minProfitMicro) * BPS;
}

/** Worst acceptable swap output for a quote at a slippage setting (rounded down, i.e. pessimistic). */
export function minOutForSlippage(outMicro, slippageBps) {
  return (outMicro * (BPS - slippageBps)) / BPS;
}

/** The swap may be signed only if its on-chain minimum output is at or above the floor. */
export function swapSendable({ thresholdMicro, floorMicro }) {
  return thresholdMicro >= floorMicro;
}

/**
 * Decide whether to buy right now.
 *
 * The limit price is the deepest ask level needed for the whole size, and the
 * decision assumes the entire fill happens at that price (a Fill-Or-Kill limit
 * order can never cost more than that).
 */
export function evaluateEntry({
  asks,
  buyUakt,
  takerFeePpm,
  outMicro,
  fixedCostsMicro = 0n,
  minProfitMicro = 0n,
  cushionBps,
  minPremiumBps = 0n,
  maxNotionalMicro = null,
}) {
  const fill = fillFromAsks(asks, buyUakt);
  if (!fill.ok) {
    return { ok: false, reason: "insufficient_depth", availableUakt: fill.availableUakt };
  }
  const limitPriceMicro = fill.worstPriceMicro;
  const worstNotional = notionalMicro(buyUakt, limitPriceMicro);
  const worstCostMicro = worstNotional + feeMicro(worstNotional, takerFeePpm) + fixedCostsMicro;
  const expectedCostMicro = fill.costMicro + feeMicro(fill.costMicro, takerFeePpm) + fixedCostsMicro;

  const cushionedOutMicro = minOutForSlippage(outMicro, cushionBps);
  const worstNetMicro = cushionedOutMicro - worstCostMicro;
  const expectedNetMicro = outMicro - expectedCostMicro;
  const premiumBps = ((outMicro - worstCostMicro) * BPS) / worstCostMicro;

  let reason = null;
  if (maxNotionalMicro !== null && worstCostMicro > maxNotionalMicro) reason = "above_max_notional";
  else if (!gatePasses({ outMicro, costMicro: worstCostMicro, minProfitMicro, cushionBps })) reason = "not_profitable";
  else if (premiumBps < minPremiumBps) reason = "premium_below_minimum";

  return {
    ok: reason === null,
    reason,
    limitPriceMicro,
    bestPriceMicro: fill.bestPriceMicro,
    levelsUsed: fill.levelsUsed,
    worstNotionalMicro: worstNotional,
    worstCostMicro,
    expectedCostMicro,
    cushionedOutMicro,
    worstNetMicro,
    expectedNetMicro,
    premiumBps,
  };
}
