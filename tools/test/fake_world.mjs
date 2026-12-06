// A simulated Coinbase + Akash + Solana world for driving cycle.mjs in tests.
//
// It models the real idempotency keys (client_order_id, idem, tx hash + account sequence,
// Solana signature + blockhash expiry), virtual time, and counts every real-world effect,
// so tests can assert "exactly one buy / withdrawal / deposit / swap / return".
//
// Crash injection: every port call is numbered. With crash = { at: N, when: "before"|"after" }
// the Nth call throws CrashError either before the effect happens or right after it.

export class CrashError extends Error {
  constructor(where) {
    super(`injected crash ${where}`);
    this.name = "CrashError";
    this.noRetry = true;
  }
}

const AKT = 1_000_000n;
const ceilDiv = (a, b) => (a + b - 1n) / b;
const parseDec = (s) => {
  const [w, f = ""] = String(s).split(".");
  return BigInt(w) * 1_000_000n + BigInt(f.padEnd(6, "0").slice(0, 6));
};

export function createWorld(overrides = {}) {
  const w = {
    nowMs: 1_800_000_000_000,
    callLatencyMs: 40,
    callNo: 0,
    crash: null,
    logs: [],

    // Coinbase
    cbUsdcMicro: 1_000_000_000n,
    cbAktUakt: 0n,
    askPriceMicro: 382_900n,
    takerFeePpm: 6000n,
    withdrawFeeUakt: 100_000n,
    withdrawLatencyMs: 120_000,
    aktHoldMs: 0, // freshly bought AKT unavailable for this long
    orderListLagMs: 0, // order invisible in the list endpoint for this long
    fokPartial: false,
    sendRejects: null, // message -> sendAkt throws a definite error
    orders: new Map(),
    sends: new Map(),
    arrivals: [],

    // Akash
    akashAddress: "akash1owner",
    akashBalanceUakt: 20n * AKT,
    akashSequence: 7,
    akashAccountNumber: 4242n,
    akashBaseHeight: 30_000_000,
    akashBlockMs: 6_000,
    akashGasFeeUakt: 10_000n,
    dropBroadcasts: 0, // swallow this many broadcasts
    hideTxFromIndex: false, // findTx never finds anything
    mempool: [],
    akashTxs: new Map(),
    signedDeposits: 0,
    bridgeOk: true,
    akashTransferState: { status: "STATUS_TRANSFER_PENDING", hold: "HOLD_NONE" },

    // Solana
    solanaAddress: "SoLRecipient1111111111111111111111111111111",
    solAktUakt: 0n,
    solUsdcMicro: 0n,
    returnedMicro: 0n,
    mintLatencyMs: 134_000,
    mintOutcome: "Minted", // or "Voided"
    mintAmountDelta: 0n,
    solBaseBlockHeight: 300_000_000,
    solBlockMs: 400,
    solLandDelayMs: 800,
    dropSends: 0, // swallow this many sendRaw calls per transaction
    neverLand: new Set(), // signatures the network drops every time
    pendingMints: [],
    pda: new Map(),
    solTxs: new Map(),
    solSigCounter: 0,
    priceMicroPerAkt: () => 392_000n, // Solana executable price as a function of world time
    priceImpactBps: 55,

    counters: { buys: 0, withdrawals: 0, deposits: 0, swaps: 0, returns: 0, buyPosts: 0, sendPosts: 0, broadcasts: 0 },
    ...overrides,
  };

  const t0 = w.nowMs;
  const akashHeight = () => w.akashBaseHeight + Math.floor((w.nowMs - t0) / w.akashBlockMs);
  const solHeight = () => w.solBaseBlockHeight + Math.floor((w.nowMs - t0) / w.solBlockMs);
  const nextAkashBlockTime = (ms) => t0 + (Math.floor((ms - t0) / w.akashBlockMs) + 1) * w.akashBlockMs;

  /** Let everything that should have happened by `nowMs` happen. */
  function advance() {
    // Coinbase withdrawals landing on Akash
    for (const a of w.arrivals) {
      if (!a.done && w.nowMs >= a.atMs) {
        a.done = true;
        w.akashBalanceUakt += a.amountUakt;
        a.tx.status = "completed";
        a.tx.networkHash = `AKASHHASH-${a.tx.txId}`;
      }
    }
    // Akash mempool inclusion
    for (const m of w.mempool) {
      if (m.done || w.nowMs < m.includeAtMs) continue;
      m.done = true;
      const height = akashHeight();
      const ok =
        m.sequence === w.akashSequence &&
        height <= m.timeoutHeight &&
        w.akashBalanceUakt >= m.amountUakt + w.akashGasFeeUakt;
      if (!ok) continue; // dropped from the mempool: never lands
      w.akashBalanceUakt -= m.amountUakt + w.akashGasFeeUakt;
      w.akashSequence += 1;
      w.counters.deposits += 1;
      const sinkId = { owner: w.akashAddress, height: String(height), sequence: "3" };
      w.akashTxs.set(m.txHash, {
        height,
        code: 0,
        rawLog: "",
        sinkId,
        transfer: { recipient: w.eventRecipientOverride ?? m.dest, amountUakt: String(m.amountUakt) },
      });
      w.pendingMints.push({
        atMs: w.nowMs + w.mintLatencyMs,
        canonical: `${sinkId.owner}/${sinkId.height}/${sinkId.sequence}`,
        amountUakt: m.amountUakt,
        dest: m.dest,
      });
    }
    // Solana mints
    for (const mint of w.pendingMints) {
      if (mint.done || w.nowMs < mint.atMs) continue;
      mint.done = true;
      if (w.mintOutcome === "Minted") {
        const amount = mint.amountUakt + w.mintAmountDelta;
        w.solAktUakt += amount;
        w.pda.set(mint.canonical, { outcome: "Minted", amountUakt: amount, recipient: mint.dest });
      } else {
        w.pda.set(mint.canonical, { outcome: "Voided", voidReason: "InvalidRecipient" });
      }
    }
    // Solana transactions landing or expiring
    for (const tx of w.solTxs.values()) {
      if (tx.state === "unsent") {
        // Never propagated: once its blockhash is too old it can never land.
        if (solHeight() > tx.lastValidBlockHeight) tx.state = "expired";
        continue;
      }
      if (tx.state !== "sent" || w.nowMs < tx.landAtMs) continue;
      tx.slot = solHeight() + 1_000;
      if (tx.kind === "swap") {
        const out = (tx.amountUakt * w.priceMicroPerAkt(w.nowMs)) / AKT;
        if (w.solAktUakt >= tx.amountUakt && out >= tx.minOutMicro) {
          w.solAktUakt -= tx.amountUakt;
          w.solUsdcMicro += out;
          tx.outMicro = out;
          tx.state = "confirmed";
          w.counters.swaps += 1;
        } else {
          tx.state = "failed";
          tx.err = { InstructionError: [3, { Custom: 6001 }] };
        }
      } else if (w.solUsdcMicro >= tx.amountMicro && tx.amountMicro > 0n) {
        w.solUsdcMicro -= tx.amountMicro;
        w.returnedMicro += tx.amountMicro;
        tx.state = "confirmed";
        w.counters.returns += 1;
      } else {
        tx.state = "failed";
        tx.err = { InstructionError: [1, "InsufficientFunds"] };
      }
    }
  }

  const raw = {
    cb: {
      async placeFokBuy({ clientOrderId, baseSize, limitPrice }) {
        w.counters.buyPosts += 1;
        const existing = w.orders.get(clientOrderId);
        if (existing) return { orderId: existing.orderId };
        const size = parseDec(baseSize);
        const limit = parseDec(limitPrice);
        const order = {
          orderId: `ord-${w.orders.size + 1}`,
          clientOrderId,
          status: "CANCELLED",
          filledUakt: 0n,
          costMicro: 0n,
          createdMs: w.nowMs,
          rejectReason: null,
        };
        if (w.askPriceMicro <= limit) {
          const fillSize = w.fokPartial ? size / 2n : size;
          const notional = ceilDiv(fillSize * w.askPriceMicro, AKT);
          const cost = notional + ceilDiv(notional * w.takerFeePpm, 1_000_000n);
          if (cost > w.cbUsdcMicro) return { rejected: "INSUFFICIENT_FUND" };
          w.cbUsdcMicro -= cost;
          w.cbAktUakt += fillSize;
          order.status = w.fokPartial ? "CANCELLED" : "FILLED";
          order.filledUakt = fillSize;
          order.costMicro = cost;
          order.filledAtMs = w.nowMs;
          w.counters.buys += 1;
        }
        w.orders.set(clientOrderId, order);
        return { orderId: order.orderId };
      },
      async findOrderByClientId({ clientOrderId }) {
        const o = w.orders.get(clientOrderId);
        if (!o || w.nowMs < o.createdMs + w.orderListLagMs) return null;
        return { ...o };
      },
      async getOrder(orderId) {
        const o = [...w.orders.values()].find((x) => x.orderId === orderId);
        if (!o) throw new Error(`fake: unknown order ${orderId}`);
        return { ...o };
      },
      async getAktAvailableUakt() {
        const held = [...w.orders.values()]
          .filter((o) => o.filledAtMs !== undefined && w.nowMs < o.filledAtMs + w.aktHoldMs)
          .reduce((sum, o) => sum + o.filledUakt, 0n);
        return w.cbAktUakt - held;
      },
      async findSendByIdem(idem) {
        const tx = w.sends.get(idem);
        return tx ? { ...tx } : null;
      },
      async sendAkt({ idem, to, amountUakt }) {
        w.counters.sendPosts += 1;
        const existing = w.sends.get(idem);
        if (existing) return { ...existing };
        if (w.sendRejects) {
          const e = new Error(w.sendRejects);
          e.definite = true;
          throw e;
        }
        const total = BigInt(amountUakt) + w.withdrawFeeUakt;
        if (total > w.cbAktUakt) {
          const e = new Error("insufficient AKT for send");
          e.definite = true;
          throw e;
        }
        w.cbAktUakt -= total;
        w.counters.withdrawals += 1;
        const tx = { txId: `cbtx-${w.sends.size + 1}`, status: "pending", idem, to, networkHash: null };
        w.sends.set(idem, tx);
        w.arrivals.push({ atMs: w.nowMs + w.withdrawLatencyMs, amountUakt: BigInt(amountUakt), tx });
        return { ...tx };
      },
      async getSend(txId) {
        const tx = [...w.sends.values()].find((x) => x.txId === txId);
        if (!tx) throw new Error(`fake: unknown send ${txId}`);
        return { ...tx };
      },
    },

    akash: {
      async getBalanceUakt() {
        return w.akashBalanceUakt;
      },
      async getAccount() {
        return { accountNumber: w.akashAccountNumber, sequence: w.akashSequence };
      },
      async getHeight() {
        return akashHeight();
      },
      async signDeposit({ dest, amountUakt, accountNumber, sequence, timeoutHeight }) {
        w.signedDeposits += 1;
        const txHash = `DEPHASH${w.signedDeposits}`;
        const body = { txHash, dest, amountUakt: String(amountUakt), accountNumber: String(accountNumber), sequence, timeoutHeight };
        return { txHash, txBytesB64: Buffer.from(JSON.stringify(body)).toString("base64") };
      },
      async broadcast(txBytesB64) {
        w.counters.broadcasts += 1;
        const body = JSON.parse(Buffer.from(txBytesB64, "base64").toString("utf8"));
        if (w.dropBroadcasts > 0) {
          w.dropBroadcasts -= 1;
          throw new Error("fake: broadcast connection reset");
        }
        if (w.akashTxs.has(body.txHash) || w.mempool.some((m) => m.txHash === body.txHash && !m.done)) {
          return { code: 19, log: "tx already in mempool cache" };
        }
        if (body.sequence !== w.akashSequence) return { code: 32, log: "account sequence mismatch" };
        if (akashHeight() > body.timeoutHeight) return { code: 30, log: "tx timeout height" };
        w.mempool.push({
          txHash: body.txHash,
          dest: body.dest,
          amountUakt: BigInt(body.amountUakt),
          sequence: body.sequence,
          timeoutHeight: body.timeoutHeight,
          includeAtMs: nextAkashBlockTime(w.nowMs),
        });
        return { code: 0, log: "" };
      },
      async findTx(txHash) {
        if (w.hideTxFromIndex) return null;
        const tx = w.akashTxs.get(txHash);
        return tx ? { ...tx } : null;
      },
      async getTransferState() {
        return { ...w.akashTransferState };
      },
    },

    bridge: {
      async check() {
        return w.bridgeOk ? { ok: true, failed: [] } : { ok: false, failed: ["solanaBridgeEnabled"] };
      },
    },

    jup: {
      async quote(amountUakt, slippageBps) {
        const outMicro = (BigInt(amountUakt) * w.priceMicroPerAkt(w.nowMs)) / AKT;
        return {
          amountUakt: BigInt(amountUakt),
          outMicro,
          thresholdMicro: (outMicro * (10_000n - BigInt(slippageBps))) / 10_000n,
          priceImpactBps: w.priceImpactBps,
        };
      },
    },

    sol: {
      async getTransferStatus(sinkId) {
        const s = w.pda.get(sinkId.canonical);
        return s ? { ...s } : null;
      },
      async buildSwap(quote) {
        const signature = `SWAPSIG${++w.solSigCounter}`;
        const lastValidBlockHeight = solHeight() + 150;
        w.solTxs.set(signature, {
          kind: "swap",
          state: "unsent",
          amountUakt: BigInt(quote.amountUakt),
          minOutMicro: BigInt(quote.thresholdMicro),
          lastValidBlockHeight,
          dropsLeft: w.dropSends,
        });
        return { signature, rawTxB64: Buffer.from(signature).toString("base64"), lastValidBlockHeight };
      },
      async buildReturn({ to, amountMicro }) {
        const signature = `RETSIG${++w.solSigCounter}`;
        const lastValidBlockHeight = solHeight() + 150;
        w.solTxs.set(signature, {
          kind: "return",
          state: "unsent",
          to,
          amountMicro: BigInt(amountMicro),
          lastValidBlockHeight,
          dropsLeft: w.dropSends,
        });
        return { signature, rawTxB64: Buffer.from(signature).toString("base64"), lastValidBlockHeight };
      },
      async sendRaw(rawTxB64) {
        const tx = w.solTxs.get(Buffer.from(rawTxB64, "base64").toString("utf8"));
        if (!tx) throw new Error("fake: unknown raw tx");
        if (tx.state !== "unsent") return; // already propagating / decided: resending is a no-op
        if (solHeight() > tx.lastValidBlockHeight) throw new Error("fake: blockhash not found");
        if (w.neverLand.has(Buffer.from(rawTxB64, "base64").toString("utf8"))) return;
        if (tx.dropsLeft > 0) {
          tx.dropsLeft -= 1;
          return; // accepted by the RPC node, silently dropped by the network
        }
        tx.state = "sent";
        tx.landAtMs = w.nowMs + w.solLandDelayMs;
      },
      async getOutcome(signature, lastValidBlockHeight) {
        const tx = w.solTxs.get(signature);
        if (!tx) return solHeight() > lastValidBlockHeight ? { state: "expired" } : { state: "pending" };
        if (tx.state === "confirmed") return { state: "confirmed", slot: tx.slot };
        if (tx.state === "failed") return { state: "failed", slot: tx.slot, err: tx.err };
        if (tx.state === "expired") return { state: "expired" };
        return { state: "pending" };
      },
      async getUsdcReceived(signature) {
        return w.solTxs.get(signature).outMicro;
      },
      async getUsdcBalanceMicro() {
        return w.solUsdcMicro;
      },
    },
  };

  /** Wrap a port method so it is numbered, advances the world, and can crash before/after. */
  const instrument = (name, fn) => async (...args) => {
    const n = ++w.callNo;
    const c = w.crash;
    if (c && c.at === n && c.when === "before") throw new CrashError(`before #${n} ${name}`);
    w.nowMs += w.callLatencyMs;
    advance();
    const result = await fn(...args);
    if (c && c.at === n && c.when === "after") throw new CrashError(`after #${n} ${name}`);
    return result;
  };

  const wrapGroup = (group, prefix) =>
    Object.fromEntries(Object.entries(group).map(([k, fn]) => [k, instrument(`${prefix}.${k}`, fn)]));

  /** Build the ports object for one process lifetime against a given store. */
  w.ports = (store) => {
    let uuidCounter = 0;
    return {
      store,
      log: (step, msg) => w.logs.push(`[${step}] ${msg}`),
      now: () => w.nowMs,
      sleep: async (ms) => {
        w.nowMs += ms;
        advance();
      },
      uuid: () => `uuid-${store.state?.cycleId ?? "x"}-${w.callNo}-${++uuidCounter}`,
      cb: wrapGroup(raw.cb, "cb"),
      akash: wrapGroup(raw.akash, "akash"),
      bridge: wrapGroup(raw.bridge, "bridge"),
      jup: wrapGroup(raw.jup, "jup"),
      sol: wrapGroup(raw.sol, "sol"),
    };
  };
  w.advance = advance;
  w.akashHeight = akashHeight;
  w.solHeight = solHeight;
  return w;
}

/** The state the bot persists right before it submits the Coinbase order (auto mode). */
export function autoIntent(w, extra = {}) {
  return {
    mode: "auto",
    phase: "BUY_SUBMITTED",
    productId: "AKT-USDC",
    amountUakt: 1000n * AKT,
    akashAddress: w.akashAddress,
    solanaAddress: w.solanaAddress,
    returnUsdcTo: "CoinbaseDeposit1111111111111111111111111111",
    swapSlippageBps: 50,
    cushionBps: 100,
    gateMinNetMicro: 0n,
    floorMarginMicro: 0n,
    maxImpactBps: 250,
    buy: {
      clientOrderId: "cid-1",
      buyUakt: 1001n * AKT,
      baseSize: "1001",
      limitPrice: "0.3829",
      decidedAtMs: w.nowMs,
      preAktAvailUakt: w.cbAktUakt,
    },
    ...extra,
  };
}
