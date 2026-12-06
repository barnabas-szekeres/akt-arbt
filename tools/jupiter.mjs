// Jupiter Swap API v1 client (quote + swap transaction). No dependencies.
//
// With JUP_API_KEY the documented host api.jup.ag is used. Without it the bot falls back
// to lite-api.jup.ag, which Jupiter has deprecated and is progressively throttling.

const KEYED_BASE = "https://api.jup.ag/swap/v1";
const LITE_BASE = "https://lite-api.jup.ag/swap/v1";

export class JupiterError extends Error {
  constructor(message, { status = null } = {}) {
    super(message);
    this.name = "JupiterError";
    this.status = status;
  }
}

export function createJupiterClient({
  inputMint,
  outputMint,
  apiKey = null,
  baseUrl = null,
  fetchImpl = fetch,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  now = Date.now,
  timeoutMs = 12_000,
  maxRateLimitRetries = 3,
} = {}) {
  const base = baseUrl ?? (apiKey ? KEYED_BASE : LITE_BASE);

  async function request(url, init = {}) {
    for (let attempt = 0; ; attempt++) {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), timeoutMs);
      let res;
      let text;
      try {
        res = await fetchImpl(url, {
          ...init,
          headers: {
            "User-Agent": "akt-arb-bot/2.0",
            ...(apiKey ? { "x-api-key": apiKey } : {}),
            ...(init.headers ?? {}),
          },
          signal: ctrl.signal,
        });
        text = await res.text();
      } catch (e) {
        throw new JupiterError(`Jupiter request ${e.name === "AbortError" ? "timed out" : `failed: ${e.message}`}`);
      } finally {
        clearTimeout(timer);
      }
      if (res.status === 429 && attempt < maxRateLimitRetries) {
        await sleep(1_000 * 2 ** attempt);
        continue;
      }
      if (!res.ok) throw new JupiterError(`Jupiter HTTP ${res.status}: ${String(text).slice(0, 200)}`, { status: res.status });
      try {
        return JSON.parse(text);
      } catch {
        throw new JupiterError("Jupiter returned a non-JSON response");
      }
    }
  }

  return {
    base,
    usingDeprecatedHost: base === LITE_BASE,

    /** Executable quote for selling `amountUakt` of the input mint. Validated before it is trusted. */
    async quote(amountUakt, slippageBps) {
      const amount = BigInt(amountUakt).toString();
      const url =
        `${base}/quote?inputMint=${inputMint}&outputMint=${outputMint}` +
        `&amount=${amount}&slippageBps=${slippageBps}&swapMode=ExactIn`;
      const raw = await request(url);
      if (raw.inputMint !== inputMint || raw.outputMint !== outputMint) {
        throw new JupiterError(`Quote is for the wrong pair (${raw.inputMint} -> ${raw.outputMint})`);
      }
      if (raw.inAmount !== amount) throw new JupiterError(`Quote is for ${raw.inAmount}, asked for ${amount}`);
      if (raw.swapMode && raw.swapMode !== "ExactIn") throw new JupiterError(`Unexpected swap mode ${raw.swapMode}`);
      if (raw.platformFee) throw new JupiterError("Quote carries a platform fee; refusing it");
      if (Number(raw.slippageBps) !== Number(slippageBps)) {
        throw new JupiterError(`Quote slippage is ${raw.slippageBps} bps, asked for ${slippageBps}`);
      }
      const outMicro = BigInt(raw.outAmount);
      const thresholdMicro = BigInt(raw.otherAmountThreshold);
      if (outMicro <= 0n || thresholdMicro <= 0n || thresholdMicro > outMicro) {
        throw new JupiterError(`Implausible quote amounts (out ${outMicro}, minimum ${thresholdMicro})`);
      }
      return {
        amountUakt: BigInt(amount),
        outMicro,
        thresholdMicro,
        slippageBps: Number(slippageBps),
        priceImpactBps: Math.round(Number(raw.priceImpactPct ?? 0) * 10_000),
        routeLabels: (raw.routePlan ?? []).map((r) => r.swapInfo?.label ?? "?"),
        fetchedAtMs: now(),
        raw,
      };
    },

    /** Ask Jupiter to build the (unsigned) swap transaction for a quote. */
    async buildSwapTransaction({ quote, userPublicKey, maxPriorityLamports = 500_000 }) {
      const res = await request(`${base}/swap`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          quoteResponse: quote.raw,
          userPublicKey,
          wrapAndUnwrapSol: true,
          dynamicComputeUnitLimit: true,
          prioritizationFeeLamports: {
            priorityLevelWithMaxLamports: { maxLamports: maxPriorityLamports, priorityLevel: "veryHigh" },
          },
        }),
      });
      if (!res.swapTransaction) throw new JupiterError("Swap response has no transaction");
      return {
        swapTransactionB64: res.swapTransaction,
        prioritizationFeeLamports: res.prioritizationFeeLamports ?? null,
        simulationError: res.simulationError ?? null,
      };
    },
  };
}
