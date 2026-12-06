import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, verify } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildJwt,
  buildTravelRule,
  CoinbaseError,
  createCoinbaseClient,
  loadCoinbaseCredentials,
} from "../coinbase.mjs";

const ec = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const SEC1_PEM = ec.privateKey.export({ type: "sec1", format: "pem" });
const KEY_NAME = "organizations/00000000-0000-0000-0000-000000000000/apiKeys/11111111-1111-1111-1111-111111111111";
const credentials = { keyName: KEY_NAME, privateKey: ec.privateKey };

const decodePart = (part) => JSON.parse(Buffer.from(part, "base64url").toString("utf8"));

/** Fake fetch: `routes` maps "METHOD /path" to a handler returning { status, json }. Records every call. */
function fakeFetch(routes) {
  const calls = [];
  const impl = async (url, init = {}) => {
    const u = new URL(url);
    const key = `${init.method ?? "GET"} ${u.pathname}`;
    const call = { key, url: u, headers: init.headers ?? {}, body: init.body ? JSON.parse(init.body) : null };
    calls.push(call);
    const handler = routes[key];
    if (!handler) throw new Error(`fakeFetch: no route for ${key}`);
    const out = await handler(call);
    if (out.throw) throw out.throw;
    const status = out.status ?? 200;
    const text = out.text ?? JSON.stringify(out.json ?? {});
    return { ok: status >= 200 && status < 300, status, text: async () => text, json: async () => JSON.parse(text) };
  };
  return { impl, calls };
}

const client = (routes, extra = {}) => {
  const f = fakeFetch(routes);
  return { cb: createCoinbaseClient({ credentials, fetchImpl: f.impl, now: () => 1_800_000_000_000, ...extra }), calls: f.calls };
};

test("JWT: ES256 signature verifies and claims match the Coinbase format", () => {
  const jwt = buildJwt({ ...credentials, method: "GET", path: "/api/v3/brokerage/accounts", nowSec: 1_800_000_000 });
  const [h, p, s] = jwt.split(".");
  const header = decodePart(h);
  const payload = decodePart(p);
  assert.equal(header.alg, "ES256");
  assert.equal(header.kid, KEY_NAME);
  assert.match(header.nonce, /^[0-9a-f]{32}$/);
  assert.deepEqual(payload, {
    iss: "cdp",
    sub: KEY_NAME,
    nbf: 1_800_000_000,
    exp: 1_800_000_120,
    uri: "GET api.coinbase.com/api/v3/brokerage/accounts",
  });
  const sig = Buffer.from(s, "base64url");
  assert.equal(sig.length, 64, "raw r||s signature, not DER");
  assert.ok(verify("sha256", Buffer.from(`${h}.${p}`), { key: ec.publicKey, dsaEncoding: "ieee-p1363" }, sig));
});

test("JWT nonce differs per request", () => {
  const a = buildJwt({ ...credentials, method: "GET", path: "/x", nowSec: 1 });
  const b = buildJwt({ ...credentials, method: "GET", path: "/x", nowSec: 1 });
  assert.notEqual(decodePart(a.split(".")[0]).nonce, decodePart(b.split(".")[0]).nonce);
});

test("credentials: loads the CDP JSON file, enforces 0600 and ECDSA", () => {
  const dir = mkdtempSync(join(tmpdir(), "cb-key-"));
  const file = join(dir, "cdp_api_key.json");
  writeFileSync(file, JSON.stringify({ name: KEY_NAME, privateKey: SEC1_PEM }), { mode: 0o600 });
  const creds = loadCoinbaseCredentials({ keyFile: file, env: {} });
  assert.equal(creds.keyName, KEY_NAME);
  assert.equal(creds.privateKey.asymmetricKeyType, "ec");

  chmodSync(file, 0o644);
  assert.throws(() => loadCoinbaseCredentials({ keyFile: file, env: {} }), /chmod 600/);

  const ed = generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" });
  writeFileSync(file, JSON.stringify({ name: KEY_NAME, privateKey: ed }), { mode: 0o600 });
  chmodSync(file, 0o600);
  assert.throws(() => loadCoinbaseCredentials({ keyFile: file, env: {} }), /ECDSA/);

  assert.equal(loadCoinbaseCredentials({ keyFile: join(dir, "missing.json"), env: {} }), null);
  const fromEnv = loadCoinbaseCredentials({
    env: { COINBASE_API_KEY_NAME: KEY_NAME, COINBASE_API_PRIVATE_KEY: SEC1_PEM.replace(/\n/g, "\\n") },
  });
  assert.equal(fromEnv.keyName, KEY_NAME);
  rmSync(dir, { recursive: true, force: true });
});

test("order book: private uncached endpoint with a key, public endpoint without; uri claim has no query", async () => {
  const pricebook = { pricebook: { asks: [{ price: "0.3829", size: "5" }, { price: "0.3825", size: "12.36" }], bids: [], time: "t" } };
  const withKey = client({ "GET /api/v3/brokerage/product_book": () => ({ json: pricebook }) });
  const book = await withKey.cb.getOrderBook({ limit: 25 });
  assert.deepEqual(book.asks.map((a) => a.priceMicro), [382_500n, 382_900n], "sorted best first");
  const call = withKey.calls[0];
  assert.equal(call.url.searchParams.get("product_id"), "AKT-USDC");
  assert.equal(call.url.searchParams.get("limit"), "25");
  const payload = decodePart(call.headers.Authorization.replace("Bearer ", "").split(".")[1]);
  assert.equal(payload.uri, "GET api.coinbase.com/api/v3/brokerage/product_book");

  const f = fakeFetch({ "GET /api/v3/brokerage/market/product_book": () => ({ json: pricebook }) });
  const anon = createCoinbaseClient({ fetchImpl: f.impl });
  await anon.getOrderBook();
  assert.equal(f.calls[0].headers.Authorization, undefined);
});

test("private call without a key is a definite error, not a network call", async () => {
  const f = fakeFetch({});
  const anon = createCoinbaseClient({ fetchImpl: f.impl });
  await assert.rejects(anon.getFeeTier(), (e) => e instanceof CoinbaseError && e.definite === true);
  assert.equal(f.calls.length, 0);
});

test("fee tier and balances are parsed into integer units", async () => {
  const { cb } = client({
    "GET /api/v3/brokerage/transaction_summary": () => ({
      json: { fee_tier: { pricing_tier: "Intro 1", taker_fee_rate: "0.012", maker_fee_rate: "0.006" } },
    }),
    "GET /api/v3/brokerage/accounts": () => ({
      json: {
        accounts: [
          { currency: "AKT", available_balance: { value: "1001.1234567" }, hold: { value: "0" } },
          { currency: "USDC", available_balance: { value: "500.25" }, hold: { value: "1.5" } },
          { currency: "BTC", available_balance: { value: "1" }, hold: { value: "0" } },
        ],
        has_next: false,
      },
    }),
  });
  assert.deepEqual(await cb.getFeeTier(), { pricingTier: "Intro 1", takerFeePpm: 12_000n, makerFeePpm: 6000n });
  assert.deepEqual(await cb.getBalances(), {
    aktAvailableUakt: 1_001_123_456n,
    aktHoldUakt: 0n,
    usdcAvailableMicro: 500_250_000n,
    usdcHoldMicro: 1_500_000n,
  });
});

test("placeFokBuy: sends the documented body and returns the order id", async () => {
  const { cb, calls } = client({
    "POST /api/v3/brokerage/orders": () => ({
      json: { success: true, failure_reason: "UNKNOWN_FAILURE_REASON", success_response: { order_id: "ord-1" } },
    }),
  });
  const res = await cb.placeFokBuy({ clientOrderId: "cid-1", baseSize: "1001", limitPrice: "0.3829" });
  assert.deepEqual(res, { orderId: "ord-1" });
  assert.deepEqual(calls[0].body, {
    client_order_id: "cid-1",
    product_id: "AKT-USDC",
    side: "BUY",
    order_configuration: { limit_limit_fok: { base_size: "1001", limit_price: "0.3829" } },
  });
});

test("placeFokBuy: success=false and HTTP 4xx are definite rejections; 5xx and timeouts are unknown", async () => {
  const rejected = client({
    "POST /api/v3/brokerage/orders": () => ({
      json: { success: false, error_response: { new_order_failure_reason: "INSUFFICIENT_FUND", message: "no funds" } },
    }),
  });
  assert.deepEqual(await rejected.cb.placeFokBuy({ clientOrderId: "c", baseSize: "1", limitPrice: "1" }), {
    rejected: "INSUFFICIENT_FUND: no funds",
  });

  const http400 = client({ "POST /api/v3/brokerage/orders": () => ({ status: 400, json: { error: "INVALID_ARGUMENT" } }) });
  const r400 = await http400.cb.placeFokBuy({ clientOrderId: "c", baseSize: "1", limitPrice: "1" });
  assert.match(r400.rejected, /HTTP 400/);

  const http500 = client({ "POST /api/v3/brokerage/orders": () => ({ status: 503, text: "upstream" }) });
  await assert.rejects(
    http500.cb.placeFokBuy({ clientOrderId: "c", baseSize: "1", limitPrice: "1" }),
    (e) => e instanceof CoinbaseError && e.definite === false && e.status === 503,
  );

  const dropped = client({ "POST /api/v3/brokerage/orders": () => ({ throw: new TypeError("fetch failed") }) });
  await assert.rejects(
    dropped.cb.placeFokBuy({ clientOrderId: "c", baseSize: "1", limitPrice: "1" }),
    (e) => e instanceof CoinbaseError && e.definite === false,
  );

  const throttled = client({ "POST /api/v3/brokerage/orders": () => ({ status: 429, text: "slow down" }) });
  await assert.rejects(
    throttled.cb.placeFokBuy({ clientOrderId: "c", baseSize: "1", limitPrice: "1" }),
    (e) => e.definite === false,
  );
});

test("placeFokBuy: a duplicate client_order_id resolves to the existing order instead of a new buy", async () => {
  const { cb, calls } = client({
    "POST /api/v3/brokerage/orders": () => ({
      json: { success: false, error_response: { new_order_failure_reason: "DUPLICATE_CLIENT_ORDER_ID" } },
    }),
    "GET /api/v3/brokerage/orders/historical/batch": () => ({
      json: { orders: [{ order_id: "other", client_order_id: "x" }, { order_id: "ord-9", client_order_id: "cid-9" }] },
    }),
  });
  assert.deepEqual(await cb.placeFokBuy({ clientOrderId: "cid-9", baseSize: "1", limitPrice: "1" }), { orderId: "ord-9" });
  assert.equal(calls.filter((c) => c.key.startsWith("POST")).length, 1, "exactly one POST");
});

test("getOrder: cost is filled value plus fees, rounded up; sizes round down", async () => {
  const { cb } = client({
    "GET /api/v3/brokerage/orders/historical/ord-1": () => ({
      json: {
        order: {
          order_id: "ord-1",
          client_order_id: "cid-1",
          status: "FILLED",
          filled_size: "1001",
          filled_value: "383.1932051",
          total_fees: "2.29915923",
          total_value_after_fees: "385.4923643",
          average_filled_price: "0.3828103",
          created_time: "2026-12-06T10:00:00Z",
        },
      },
    }),
  });
  const o = await cb.getOrder("ord-1");
  assert.equal(o.status, "FILLED");
  assert.equal(o.filledUakt, 1_001_000_000n);
  assert.equal(o.filledValueMicro, 383_193_206n);
  assert.equal(o.totalFeesMicro, 2_299_160n);
  assert.equal(o.costMicro, 385_492_366n, "max(sum of rounded parts, reported total)");
  assert.equal(o.createdMs, Date.parse("2026-12-06T10:00:00Z"));
});

test("findOrderByClientId: filters by product, side and start date; null when absent", async () => {
  const { cb, calls } = client({
    "GET /api/v3/brokerage/orders/historical/batch": () => ({ json: { orders: [{ order_id: "a", client_order_id: "nope" }], has_next: false } }),
  });
  assert.equal(await cb.findOrderByClientId({ clientOrderId: "cid", sinceMs: Date.parse("2026-12-06T10:00:00Z") }), null);
  const q = calls[0].url.searchParams;
  assert.equal(q.get("product_ids"), "AKT-USDC");
  assert.equal(q.get("order_side"), "BUY");
  assert.equal(q.get("start_date"), "2026-12-06T10:00:00.000Z");
});

test("sendAkt: exact amount string, idempotency key and travel-rule block", async () => {
  const travelRule = buildTravelRule({ name: "Test Person", country: "HU" });
  const { cb, calls } = client(
    {
      "GET /v2/accounts/AKT": () => ({ json: { data: { id: "acct-akt" } } }),
      "POST /v2/accounts/acct-akt/transactions": () => ({
        json: { data: { id: "tx-1", type: "send", status: "pending", idem: "idem-1", network: { status: "pending" } } },
      }),
      "GET /v2/accounts/acct-akt/transactions/tx-1": () => ({
        json: { data: { id: "tx-1", status: "completed", network: { status: "confirmed", hash: "ABCDEF" } } },
      }),
      "GET /v2/accounts/acct-akt/transactions": () => ({
        json: { data: [{ id: "tx-0", idem: "other" }, { id: "tx-1", idem: "idem-1", status: "pending" }] },
      }),
    },
    { travelRule },
  );
  const sent = await cb.sendAkt({ idem: "idem-1", to: "akash1dest", amountUakt: 1_000_000_000n });
  assert.equal(sent.txId, "tx-1");
  const post = calls.find((c) => c.key.startsWith("POST"));
  assert.deepEqual(post.body, {
    type: "send",
    to: "akash1dest",
    amount: "1000",
    currency: "AKT",
    idem: "idem-1",
    travel_rule_data: {
      is_self: "IS_SELF_TRUE",
      beneficiary_name: "Test Person",
      beneficiary_address: { country: "HU" },
      beneficiary_wallet_type: "WALLET_TYPE_SELF_HOSTED",
    },
  });
  const payload = decodePart(post.headers.Authorization.replace("Bearer ", "").split(".")[1]);
  assert.equal(payload.uri, "POST api.coinbase.com/v2/accounts/acct-akt/transactions");

  assert.equal((await cb.getSend("tx-1")).networkHash, "ABCDEF");
  assert.equal((await cb.findSendByIdem("idem-1")).txId, "tx-1");
  assert.equal(await cb.findSendByIdem("unknown"), null);
  assert.equal(calls.filter((c) => c.key === "GET /v2/accounts/AKT").length, 1, "account id is cached");
});

test("sendAkt: a 2FA demand is a definite error the cycle can halt on", async () => {
  const { cb } = client({
    "GET /v2/accounts/AKT": () => ({ json: { data: { id: "acct-akt" } } }),
    "POST /v2/accounts/acct-akt/transactions": () => ({
      status: 402,
      json: { errors: [{ id: "two_factor_required", message: "Two-step verification code required" }] },
    }),
  });
  await assert.rejects(
    cb.sendAkt({ idem: "i", to: "akash1dest", amountUakt: 1n }),
    (e) => e instanceof CoinbaseError && e.definite === true && /two_factor_required/.test(e.message),
  );
});

test("travel rule: both fields or neither", () => {
  assert.equal(buildTravelRule({}), null);
  assert.throws(() => buildTravelRule({ name: "A" }), /together/);
  assert.throws(() => buildTravelRule({ country: "HU" }), /together/);
});

test("product: tradable only when online and not restricted", async () => {
  const base = {
    product_id: "AKT-USDC", status: "online", trading_disabled: false, is_disabled: false, cancel_only: false,
    post_only: false, view_only: false, limit_only: true, base_increment: "0.01", price_increment: "0.0001",
    base_min_size: "0.01", quote_min_size: "1",
  };
  const ok = client({ "GET /api/v3/brokerage/products/AKT-USDC": () => ({ json: base }) });
  const p = await ok.cb.getProduct();
  assert.equal(p.tradable, true, "limit_only does not block limit orders");
  assert.equal(p.baseIncrementUakt, 10_000n);
  assert.equal(p.priceIncrementMicro, 100n);
  const off = client({ "GET /api/v3/brokerage/products/AKT-USDC": () => ({ json: { ...base, cancel_only: true } }) });
  assert.equal((await off.cb.getProduct()).tradable, false);
});
