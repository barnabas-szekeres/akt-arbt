// Minimal Coinbase client for the arbitrage bot. No dependencies.
//
//   Advanced Trade API (api.coinbase.com/api/v3/brokerage): order book, fee tier, orders
//   Coinbase App API  (api.coinbase.com/v2):                 crypto sends (withdrawals)
//
// Auth: one short-lived ES256 JWT per request, signed with a CDP API key.
// The key must be created with the ECDSA algorithm (Ed25519 is not accepted by
// every endpoint used here) and needs view + trade + transfer permissions.

import { createPrivateKey, randomBytes, sign as cryptoSign } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { formatDecimal, normalizeAsks, parseDecimal, rateToPpm } from "./arb_math.mjs";

export const COINBASE_HOST = "api.coinbase.com";

/**
 * `definite: true`  -> the request was rejected and had no effect (HTTP 4xx).
 * `definite: false` -> the outcome is unknown (timeout, network error, 429, 5xx):
 *                      a write may or may not have happened, so look before repeating it.
 */
export class CoinbaseError extends Error {
  constructor(message, { status = null, body = null, definite = false } = {}) {
    super(message);
    this.name = "CoinbaseError";
    this.status = status;
    this.body = body;
    this.definite = definite;
  }
}

const b64url = (value) => Buffer.from(value).toString("base64url");

/**
 * Load a CDP API key. Sources, in order: COINBASE_API_KEY_NAME + COINBASE_API_PRIVATE_KEY,
 * then the JSON file downloaded from the CDP portal ({ "name": ..., "privateKey": ... }).
 * Returns null when nothing is configured.
 */
export function loadCoinbaseCredentials({ keyFile = null, env = process.env } = {}) {
  let keyName;
  let pem;
  if (env.COINBASE_API_KEY_NAME && env.COINBASE_API_PRIVATE_KEY) {
    keyName = env.COINBASE_API_KEY_NAME;
    pem = env.COINBASE_API_PRIVATE_KEY.replace(/\\n/g, "\n");
  } else if (keyFile && existsSync(keyFile)) {
    if (statSync(keyFile).mode & 0o077) {
      throw new Error(`${keyFile} is readable by group/others. Run: chmod 600 ${keyFile}`);
    }
    const json = JSON.parse(readFileSync(keyFile, "utf8"));
    keyName = json.name ?? json.id;
    pem = json.privateKey ?? json.private_key;
    if (!keyName || !pem) throw new Error(`${keyFile} must contain "name" and "privateKey"`);
  } else {
    return null;
  }

  let privateKey;
  try {
    privateKey = createPrivateKey(pem);
  } catch (e) {
    throw new Error(
      `Coinbase API private key is not a PEM key (${e.message}). Create the CDP key with the ECDSA signature algorithm.`,
    );
  }
  if (privateKey.asymmetricKeyType !== "ec" || privateKey.asymmetricKeyDetails?.namedCurve !== "prime256v1") {
    throw new Error("Coinbase API key must be an ECDSA P-256 key (choose ECDSA, not Ed25519, when creating it).");
  }
  return { keyName, privateKey };
}

/** Build the per-request JWT. `path` must not contain the query string. */
export function buildJwt({ keyName, privateKey, method, path, nowSec, nonce = randomBytes(16).toString("hex") }) {
  const header = { alg: "ES256", typ: "JWT", kid: keyName, nonce };
  const payload = {
    iss: "cdp",
    sub: keyName,
    nbf: nowSec,
    exp: nowSec + 120,
    uri: `${method} ${COINBASE_HOST}${path}`,
  };
  const signingInput = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
  const signature = cryptoSign("sha256", Buffer.from(signingInput), { key: privateKey, dsaEncoding: "ieee-p1363" });
  return `${signingInput}.${signature.toString("base64url")}`;
}

/** EU travel-rule block for a send to your own self-hosted wallet. Returns null when not configured. */
export function buildTravelRule({ name = null, country = null } = {}) {
  if (!name && !country) return null;
  if (!name || !country) {
    throw new Error("--cb-beneficiary-name and --cb-beneficiary-country must be given together");
  }
  return {
    is_self: "IS_SELF_TRUE",
    beneficiary_name: name,
    beneficiary_address: { country },
    beneficiary_wallet_type: "WALLET_TYPE_SELF_HOSTED",
  };
}

const TERMINAL_ORDER_STATUSES = new Set(["FILLED", "CANCELLED", "EXPIRED", "FAILED"]);
export const isTerminalOrderStatus = (status) => TERMINAL_ORDER_STATUSES.has(status);

const FAILED_SEND_STATUSES = new Set(["failed", "canceled", "expired"]);
export const isFailedSendStatus = (status) => FAILED_SEND_STATUSES.has(status);

function normalizeOrder(o) {
  const filledValueMicro = parseDecimal(o.filled_value || "0", 6, "ceil");
  const totalFeesMicro = parseDecimal(o.total_fees || "0", 6, "ceil");
  const afterFeesMicro = parseDecimal(o.total_value_after_fees || "0", 6, "ceil");
  const summed = filledValueMicro + totalFeesMicro;
  return {
    orderId: o.order_id,
    clientOrderId: o.client_order_id,
    productId: o.product_id,
    side: o.side,
    status: o.status,
    filledUakt: parseDecimal(o.filled_size || "0", 6, "floor"),
    filledValueMicro,
    totalFeesMicro,
    // What actually left the USDC balance. Take the larger of the two views so a
    // reporting quirk can only make the capital floor stricter, never looser.
    costMicro: afterFeesMicro > summed ? afterFeesMicro : summed,
    averageFilledPrice: o.average_filled_price ?? null,
    createdMs: o.created_time ? Date.parse(o.created_time) : null,
    rejectReason: o.reject_reason ?? null,
  };
}

function normalizeSend(d) {
  return {
    txId: d.id,
    type: d.type,
    status: d.status,
    idem: d.idem ?? null,
    amount: d.amount?.amount ?? null,
    networkStatus: d.network?.status ?? null,
    networkHash: d.network?.hash ?? null,
    networkFee: d.network?.transaction_fee?.amount ?? null,
  };
}

export function createCoinbaseClient({
  credentials = null,
  productId = "AKT-USDC",
  travelRule = null,
  fetchImpl = fetch,
  now = Date.now,
  timeoutMs = 10_000,
} = {}) {
  let aktAccountId = null;

  async function request(method, path, { query = null, body = null, auth = true } = {}) {
    const headers = { "Content-Type": "application/json", "User-Agent": "akt-arb-bot/2.0" };
    if (auth) {
      if (!credentials) throw new CoinbaseError(`No Coinbase API key configured for ${method} ${path}`, { definite: true });
      const jwt = buildJwt({ ...credentials, method, path, nowSec: Math.floor(now() / 1000) });
      headers.Authorization = `Bearer ${jwt}`;
    }
    const qs = query ? `?${new URLSearchParams(query).toString()}` : "";
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    let res;
    let text;
    try {
      res = await fetchImpl(`https://${COINBASE_HOST}${path}${qs}`, {
        method,
        headers,
        body: body === null ? undefined : JSON.stringify(body),
        signal: ctrl.signal,
      });
      text = await res.text();
    } catch (e) {
      throw new CoinbaseError(`${method} ${path}: ${e.name === "AbortError" ? "timed out" : e.message}`, {
        definite: false,
      });
    } finally {
      clearTimeout(timer);
    }
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      // non-JSON body; handled below
    }
    if (!res.ok) {
      const definite = res.status >= 400 && res.status < 500 && res.status !== 429 && res.status !== 408;
      throw new CoinbaseError(`${method} ${path}: HTTP ${res.status} ${String(text).slice(0, 300)}`, {
        status: res.status,
        body: json,
        definite,
      });
    }
    if (json === null) throw new CoinbaseError(`${method} ${path}: empty or non-JSON response`, { status: res.status });
    return json;
  }

  async function getAktAccountId() {
    if (!aktAccountId) {
      const res = await request("GET", "/v2/accounts/AKT");
      if (!res.data?.id) throw new CoinbaseError("Coinbase returned no AKT account", { definite: true });
      aktAccountId = res.data.id;
    }
    return aktAccountId;
  }

  async function findOrderByClientId({ clientOrderId, sinceMs }) {
    let cursor = null;
    for (let page = 0; page < 5; page++) {
      const query = {
        product_ids: productId,
        order_side: "BUY",
        start_date: new Date(sinceMs).toISOString(),
        limit: "100",
      };
      if (cursor) query.cursor = cursor;
      const res = await request("GET", "/api/v3/brokerage/orders/historical/batch", { query });
      const hit = (res.orders ?? []).find((o) => o.client_order_id === clientOrderId);
      if (hit) return normalizeOrder(hit);
      if (!res.has_next || !res.cursor) break;
      cursor = res.cursor;
    }
    return null;
  }

  return {
    productId,
    hasCredentials: Boolean(credentials),

    /** Ask ladder, best first. Uses the uncached private endpoint when a key is configured. */
    async getOrderBook({ limit = 50 } = {}) {
      const path = credentials ? "/api/v3/brokerage/product_book" : "/api/v3/brokerage/market/product_book";
      const res = await request("GET", path, {
        query: { product_id: productId, limit: String(limit) },
        auth: Boolean(credentials),
      });
      const book = res.pricebook;
      if (!book) throw new CoinbaseError("Order book response has no pricebook");
      return { asks: normalizeAsks(book.asks), rawBids: book.bids ?? [], time: book.time ?? null };
    },

    async getProduct() {
      const path = credentials
        ? `/api/v3/brokerage/products/${productId}`
        : `/api/v3/brokerage/market/products/${productId}`;
      const p = await request("GET", path, { auth: Boolean(credentials) });
      return {
        productId: p.product_id,
        status: p.status,
        tradable:
          p.status === "online" &&
          !p.trading_disabled &&
          !p.is_disabled &&
          !p.cancel_only &&
          !p.post_only &&
          !p.view_only,
        baseIncrementUakt: parseDecimal(p.base_increment, 6),
        priceIncrementMicro: parseDecimal(p.price_increment ?? p.quote_increment, 6),
        baseMinUakt: parseDecimal(p.base_min_size, 6),
        quoteMinMicro: parseDecimal(p.quote_min_size, 6),
      };
    },

    /** Your actual fee tier. FOK orders always take liquidity, so the taker rate applies. */
    async getFeeTier() {
      const res = await request("GET", "/api/v3/brokerage/transaction_summary");
      const tier = res.fee_tier;
      if (!tier?.taker_fee_rate) throw new CoinbaseError("transaction_summary has no fee_tier.taker_fee_rate");
      return {
        pricingTier: tier.pricing_tier ?? null,
        takerFeePpm: rateToPpm(tier.taker_fee_rate),
        makerFeePpm: rateToPpm(tier.maker_fee_rate ?? "0"),
      };
    },

    async getKeyPermissions() {
      const res = await request("GET", "/api/v3/brokerage/key_permissions");
      return {
        canView: Boolean(res.can_view),
        canTrade: Boolean(res.can_trade),
        canTransfer: Boolean(res.can_transfer),
        portfolioUuid: res.portfolio_uuid ?? null,
        portfolioType: res.portfolio_type ?? null,
      };
    },

    async getBalances() {
      const out = { aktAvailableUakt: 0n, aktHoldUakt: 0n, usdcAvailableMicro: 0n, usdcHoldMicro: 0n };
      let cursor = null;
      for (let page = 0; page < 10; page++) {
        const query = { limit: "250" };
        if (cursor) query.cursor = cursor;
        const res = await request("GET", "/api/v3/brokerage/accounts", { query });
        for (const a of res.accounts ?? []) {
          const available = parseDecimal(a.available_balance?.value || "0", 6, "floor");
          const hold = parseDecimal(a.hold?.value || "0", 6, "ceil");
          if (a.currency === "AKT") {
            out.aktAvailableUakt += available;
            out.aktHoldUakt += hold;
          } else if (a.currency === "USDC") {
            out.usdcAvailableMicro += available;
            out.usdcHoldMicro += hold;
          }
        }
        if (!res.has_next || !res.cursor) break;
        cursor = res.cursor;
      }
      return out;
    },

    async getAktAvailableUakt() {
      return (await this.getBalances()).aktAvailableUakt;
    },

    /** Validate an order without placing it: eligibility, geofencing, commission. */
    async previewFokBuy({ baseSize, limitPrice }) {
      return request("POST", "/api/v3/brokerage/orders/preview", {
        body: {
          product_id: productId,
          side: "BUY",
          order_configuration: { limit_limit_fok: { base_size: baseSize, limit_price: limitPrice } },
        },
      });
    },

    /**
     * Place a Fill-Or-Kill limit buy. Returns { orderId } when the exchange accepted it,
     * { rejected: reason } when it definitely did not, and throws a non-definite
     * CoinbaseError when the outcome is unknown.
     */
    async placeFokBuy({ clientOrderId, baseSize, limitPrice, sinceMs = now() - 300_000 }) {
      let res;
      try {
        res = await request("POST", "/api/v3/brokerage/orders", {
          body: {
            client_order_id: clientOrderId,
            product_id: productId,
            side: "BUY",
            order_configuration: { limit_limit_fok: { base_size: baseSize, limit_price: limitPrice } },
          },
        });
      } catch (e) {
        if (e.definite) return { rejected: e.message };
        throw e;
      }
      const orderId = res.success_response?.order_id ?? res.order_id ?? null;
      if (res.success === true && orderId) return { orderId };

      const err = res.error_response ?? {};
      const reason = err.new_order_failure_reason ?? err.error ?? res.failure_reason ?? "UNKNOWN_FAILURE_REASON";
      if (JSON.stringify(err).includes("DUPLICATE_CLIENT_ORDER_ID")) {
        // The same intent was already submitted (a retry after a lost response).
        const existing = await findOrderByClientId({ clientOrderId, sinceMs });
        if (existing) return { orderId: existing.orderId };
        throw new CoinbaseError("Duplicate client_order_id reported, but the order is not listed yet", {
          definite: false,
        });
      }
      if (orderId) return { orderId }; // the API returned the pre-existing order for this client id
      return { rejected: `${reason}${err.message ? `: ${err.message}` : ""}` };
    },

    async getOrder(orderId) {
      const res = await request("GET", `/api/v3/brokerage/orders/historical/${orderId}`);
      if (!res.order) throw new CoinbaseError(`Order ${orderId} response has no order`);
      return normalizeOrder(res.order);
    },

    findOrderByClientId,

    getAktAccountId,

    /**
     * Withdraw AKT to an external address. `idem` makes the request idempotent on
     * Coinbase's side: repeating it returns the first transaction instead of sending twice.
     */
    async sendAkt({ idem, to, amountUakt }) {
      const accountId = await getAktAccountId();
      const body = { type: "send", to, amount: formatDecimal(amountUakt, 6), currency: "AKT", idem };
      if (travelRule) body.travel_rule_data = travelRule;
      const res = await request("POST", `/v2/accounts/${accountId}/transactions`, { body });
      if (!res.data?.id) throw new CoinbaseError("Send response has no transaction id");
      return normalizeSend(res.data);
    },

    async getSend(txId) {
      const accountId = await getAktAccountId();
      const res = await request("GET", `/v2/accounts/${accountId}/transactions/${txId}`);
      return normalizeSend(res.data);
    },

    async findSendByIdem(idem) {
      const accountId = await getAktAccountId();
      const res = await request("GET", `/v2/accounts/${accountId}/transactions`, { query: { limit: "50" } });
      const hit = (res.data ?? []).find((t) => t.idem === idem);
      return hit ? normalizeSend(hit) : null;
    },

    /** Is the Akash network open for AKT transfers on Coinbase? Public endpoint; null when unknown. */
    async getAktNetworkStatus() {
      try {
        const res = await fetchImpl("https://api.exchange.coinbase.com/currencies/AKT", {
          headers: { "User-Agent": "akt-arb-bot/2.0" },
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (!res.ok) return null;
        const json = await res.json();
        const network = (json.supported_networks ?? []).find((n) => n.id === (json.default_network ?? "akash"));
        return network?.status ?? json.status ?? null;
      } catch {
        return null;
      }
    },
  };
}
