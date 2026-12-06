import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { ConfigError, parseConfig } from "../config.mjs";
import { createJupiterClient, JupiterError } from "../jupiter.mjs";
import {
  base58Encode,
  decodeBridgeConfig,
  decodeLaunchConfig,
  decodeTokenAccountAmount,
  decodeTransferStatusAccount,
  parseTransferCreatedEvent,
  txHashFromBase64,
} from "../sink_layout.mjs";

const AKT_MINT = "5d3fjPDdkYbtYcAMR9PC2TANaEyhzuyP8JxTEwqjVgBZ";
const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const ENV = { HOME: "/home/tester" };

// ---------------------------------------------------------------------------
// config
// ---------------------------------------------------------------------------
test("config: defaults are a dry run of the manual cycle", () => {
  const c = parseConfig([], ENV);
  assert.equal(c.mode, "manual");
  assert.equal(c.dryRun, true);
  assert.equal(c.execute, false);
  assert.equal(c.amountUakt, 1_000_000_000n);
  assert.equal(c.cushionBps, 100n);
  assert.equal(c.swapSlippageBps, 50);
  assert.equal(c.minNetMicro, 3_000_000n);
  assert.equal(c.maxCycles, 1);
  assert.equal(c.solanaKeypair, "/home/tester/.akash/solana-wallet.json");
  assert.equal(c.coinbaseKeyFile, "/home/tester/.akash/coinbase_cdp_key.json");
});

test("config: a mistyped flag is an error instead of being ignored", () => {
  assert.throws(() => parseConfig(["--min-net-usdc", "5"], ENV), ConfigError);
  assert.throws(() => parseConfig(["--excute"], ENV), ConfigError);
  assert.throws(() => parseConfig(["stray-positional"], ENV), ConfigError);
});

test("config: malformed numbers fail fast instead of looping forever", () => {
  assert.throws(() => parseConfig(["--amount-akt", "abc"], ENV), /--amount-akt/);
  assert.throws(() => parseConfig(["--amount-akt", "0"], ENV), /positive/);
  assert.throws(() => parseConfig(["--slippage-bps", "1.5"], ENV), /whole number/);
  assert.throws(() => parseConfig(["--taker-fee-pct", "60"], ENV), /Implausible/);
  assert.throws(() => parseConfig(["--ref-price", "-1"], ENV), /--ref-price/);
});

test("config: --dry-run wins over --execute", () => {
  const c = parseConfig(["--execute", "--dry-run", "--ref-price", "0.38"], ENV);
  assert.equal(c.execute, false);
  assert.equal(c.dryRun, true);
});

test("config: cushion must cover the swap slippage (keeps gate and floor consistent)", () => {
  assert.throws(() => parseConfig(["--cushion-bps", "40", "--slippage-bps", "50"], ENV), /must be >= --slippage-bps/);
  assert.equal(parseConfig(["--cushion-bps", "50", "--slippage-bps", "50"], ENV).cushionBps, 50n);
});

test("config: live manual cycle requires the real cost basis", () => {
  assert.throws(() => parseConfig(["--execute"], ENV), /needs --ref-price/);
  const c = parseConfig(["--execute", "--ref-price", "0.37594", "--amount-akt", "max"], ENV);
  assert.equal(c.refPriceMicro, 375_940n);
  assert.equal(c.amountMax, true);
});

test("config: live swap-only requires an explicit floor decision", () => {
  assert.throws(() => parseConfig(["--swap-only", "--execute"], ENV), /needs a floor/);
  assert.equal(parseConfig(["--swap-only", "--execute", "--no-floor"], ENV).noFloor, true);
  assert.equal(parseConfig(["--swap-only", "--execute", "--min-usdc-out", "500"], ENV).minUsdcOutMicro, 500_000_000n);
  assert.throws(() => parseConfig(["--swap-only", "--no-floor", "--min-usdc-out", "5"], ENV), /only one of/);
  assert.throws(() => parseConfig(["--no-floor"], ENV), /only allowed with --swap-only/);
});

test("config: auto mode rules", () => {
  assert.throws(() => parseConfig(["--auto", "--amount-akt", "max"], ENV), /fixed --amount-akt/);
  assert.throws(() => parseConfig(["--auto", "--execute"], ENV), /--max-usdc-per-cycle/);
  assert.throws(() => parseConfig(["--auto", "--ref-price", "0.38"], ENV), /not used in --auto/);
  const c = parseConfig(["--auto", "--execute", "--max-usdc-per-cycle", "450", "--taker-fee-pct", "0.6"], ENV);
  assert.equal(c.mode, "auto");
  assert.equal(c.maxUsdcPerCycleMicro, 450_000_000n);
  assert.equal(c.takerFeePpm, 6000n);
  assert.equal(parseConfig(["--auto"], ENV).dryRun, true, "auto without --execute is shadow mode");
});

test("config: modes are mutually exclusive", () => {
  assert.throws(() => parseConfig(["--auto", "--swap-only"], ENV), /only one mode/);
  assert.throws(() => parseConfig(["--resume", "--wait-for-funds"], ENV), /only applies to the manual cycle/);
  assert.throws(() => parseConfig(["--abandon-cycle"], ENV), /add --execute/);
});

const FAKE_AKASH = "akash1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq";
const FAKE_SOL = "TestWa11etAddress111111111111111111111111111";

test("config: wallet addresses are validated wherever they come from", () => {
  assert.throws(() => parseConfig(["--akash-address", "cosmos1abc"], ENV), /not an akash1/);
  assert.throws(() => parseConfig(["--solana-address", "not-base58-0OIl"], ENV), /not a Solana address/);
  assert.throws(() => parseConfig(["--return-usdc-to", "akash1nope"], ENV), /not a Solana address/);
  assert.throws(() => parseConfig([], { ...ENV, AKASH_ADDRESS: "garbage" }), /AKASH_ADDRESS/);
  const c = parseConfig(["--akash-address", FAKE_AKASH, "--solana-address", FAKE_SOL, "--return-usdc-to", FAKE_SOL], ENV);
  assert.equal(c.akashAddress, FAKE_AKASH);
  assert.equal(c.solanaAddress, FAKE_SOL);
  assert.equal(c.returnUsdcTo, FAKE_SOL);
  // In a live run the address is an expectation the keyring must meet, not a way around it.
  assert.equal(parseConfig(["--execute", "--ref-price", "0.38", "--akash-address", FAKE_AKASH], ENV).akashAddress, FAKE_AKASH);
});

test("config: wallets, key locations and endpoints default from the environment (.env)", () => {
  const env = {
    HOME: "/home/tester",
    AKASH_ADDRESS: FAKE_AKASH,
    SOLANA_ADDRESS: FAKE_SOL,
    RETURN_USDC_TO: FAKE_SOL,
    AKASH_KEY_NAME: "arb",
    AKASH_KEYRING_BACKEND: "os",
    AKASH_HOME: "~/akash-test-home",
    SOLANA_KEYPAIR: "~/keys/sol.json",
    COINBASE_KEY_FILE: "~/keys/cdp.json",
    CB_BENEFICIARY_NAME: "Test Person",
    CB_BENEFICIARY_COUNTRY: "HU",
    COINBASE_PRODUCT: "AKT-USD",
    AKASH_RPC: "https://rpc.sandbox.example:443",
    AKASH_REST: "https://api.sandbox.example/",
    SOLANA_RPC: "https://api.devnet.solana.com",
    AKASH_CHAIN_ID: "sandbox-2",
    AKASH_BIN: "~/bin/akash",
    ARB_STATE_FILE: "/tmp/arb-test/state.json",
    JUP_API_KEY: "jup-key",
  };
  const c = parseConfig([], env);
  assert.equal(c.akashAddress, FAKE_AKASH);
  assert.equal(c.solanaAddress, FAKE_SOL);
  assert.equal(c.returnUsdcTo, FAKE_SOL);
  assert.equal(c.akashKey, "arb");
  assert.equal(c.keyringBackend, "os");
  assert.equal(c.akashHome, "/home/tester/akash-test-home");
  assert.equal(c.solanaKeypair, "/home/tester/keys/sol.json");
  assert.equal(c.coinbaseKeyFile, "/home/tester/keys/cdp.json");
  assert.equal(c.cbBeneficiaryName, "Test Person");
  assert.equal(c.cbBeneficiaryCountry, "HU");
  assert.equal(c.product, "AKT-USD");
  assert.equal(c.akashRpc, "https://rpc.sandbox.example:443");
  assert.equal(c.akashRest, "https://api.sandbox.example", "trailing slash trimmed");
  assert.equal(c.solanaRpc, "https://api.devnet.solana.com");
  assert.equal(c.chainId, "sandbox-2");
  assert.equal(c.akashBin, "/home/tester/bin/akash");
  assert.equal(c.stateFile, "/tmp/arb-test/state.json");
  assert.equal(c.jupApiKey, "jup-key");
});

test("config: a flag beats the environment, and an empty variable counts as unset", () => {
  const env = { ...ENV, AKASH_KEY_NAME: "from-env", SOLANA_RPC: "", RETURN_USDC_TO: "", JUP_API_KEY: "" };
  const c = parseConfig(["--akash-key", "from-flag"], env);
  assert.equal(c.akashKey, "from-flag");
  assert.equal(c.solanaRpc, "https://api.mainnet-beta.solana.com");
  assert.equal(c.returnUsdcTo, null);
  assert.equal(c.jupApiKey, null);
  assert.equal(c.chainId, "akashnet-2");
  assert.equal(c.product, "AKT-USDC");
});

test("config: travel-rule fields come as a pair", () => {
  assert.throws(() => parseConfig(["--cb-beneficiary-name", "A B"], ENV), /together/);
  assert.throws(() => parseConfig(["--cb-beneficiary-name", "A B", "--cb-beneficiary-country", "hu"], ENV), /two-letter/);
  assert.equal(parseConfig(["--cb-beneficiary-name", "A B", "--cb-beneficiary-country", "HU"], ENV).cbBeneficiaryCountry, "HU");
});

// ---------------------------------------------------------------------------
// sink_layout
// ---------------------------------------------------------------------------
test("base58: known vectors", () => {
  assert.equal(base58Encode(Buffer.from("Hello World!")), "2NEpo7TZRRrLZSi2U");
  assert.equal(base58Encode(Buffer.from([0, 0, 1])), "112");
  assert.equal(base58Encode(Buffer.alloc(32)), "11111111111111111111111111111111", "the Solana system program id");
  assert.equal(base58Encode(Buffer.from([])), "");
});

test("tx hash is the upper-case SHA-256 of the raw bytes", () => {
  const bytes = Buffer.from("not a real tx, just bytes");
  assert.equal(
    txHashFromBase64(bytes.toString("base64")),
    createHash("sha256").update(bytes).digest("hex").toUpperCase(),
  );
});

function transferStatusAccount({ owner, height, sequence, tag, amount = 0n, recipient = Buffer.alloc(32), reason = 0 }) {
  const ownerBytes = Buffer.from(owner, "utf8");
  const head = Buffer.alloc(8 + 4);
  head.writeUInt32LE(ownerBytes.length, 8);
  const nums = Buffer.alloc(32);
  nums.writeBigUInt64LE(height, 0);
  nums.writeBigUInt64LE(sequence, 8);
  nums.writeBigUInt64LE(height + 20n, 16);
  nums.writeBigUInt64LE(477_000_000n, 24);
  const tail = tag === 0 ? Buffer.alloc(8) : Buffer.from([reason]);
  if (tag === 0) tail.writeBigUInt64LE(amount, 0);
  return Buffer.concat([head, ownerBytes, nums, Buffer.from([tag]), tail, ...(tag === 0 ? [recipient] : [])]);
}

test("TransferStatus PDA: Minted and Voided variants, short accounts are 'not resolved yet'", () => {
  const owner = "akash1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq";
  const recipient = Buffer.alloc(32, 7);
  const minted = decodeTransferStatusAccount(
    transferStatusAccount({ owner, height: 29_828_529n, sequence: 3n, tag: 0, amount: 1_000_000_000n, recipient }),
  );
  assert.equal(minted.outcome, "Minted");
  assert.equal(minted.amountUakt, "1000000000");
  assert.equal(minted.recipient, base58Encode(recipient));
  assert.equal(minted.owner, owner);
  assert.equal(minted.height, "29828529");
  assert.equal(minted.sequence, "3");

  const voided = decodeTransferStatusAccount(transferStatusAccount({ owner, height: 5n, sequence: 1n, tag: 1, reason: 0 }));
  assert.equal(voided.outcome, "Voided");
  assert.equal(voided.voidReason, "InvalidRecipient");
  assert.equal(decodeTransferStatusAccount(transferStatusAccount({ owner, height: 5n, sequence: 1n, tag: 1, reason: 1 })).voidReason, "Governance");

  assert.equal(decodeTransferStatusAccount(Buffer.alloc(4)), null);
  assert.equal(decodeTransferStatusAccount(Buffer.alloc(20)), null);
});

test("BridgeConfig PDA: daily counter resets on a new UTC day and never goes negative", () => {
  const chain = Buffer.from("akashnet-2");
  const day = 20_000n;
  const build = (mintDay, minted) => {
    const head = Buffer.alloc(8 + 32 + 4);
    head.writeUInt32LE(chain.length, 40);
    const caps = Buffer.alloc(16 + 4);
    caps.writeBigUInt64LE(1_000_000_000_000n, 0);
    caps.writeBigUInt64LE(10_000_000_000_000n, 8);
    caps.writeUInt32LE(2, 16);
    const tail = Buffer.alloc(16);
    tail.writeBigUInt64LE(mintDay, 0);
    tail.writeBigUInt64LE(minted, 8);
    return Buffer.concat([head, chain, caps, Buffer.alloc(64), tail]);
  };
  const nowMs = Number(day) * 86_400_000 + 3_600_000;
  const today = decodeBridgeConfig(build(day, 43_632_000_000n), nowMs);
  assert.equal(today.chainId, "akashnet-2");
  assert.equal(today.perTransferMaxUakt, 1_000_000_000_000n);
  assert.equal(today.remainingTodayUakt, 10_000_000_000_000n - 43_632_000_000n);
  assert.equal(decodeBridgeConfig(build(day - 1n, 9_999_000_000_000n), nowMs).remainingTodayUakt, 10_000_000_000_000n);
  assert.equal(decodeBridgeConfig(build(day, 11_000_000_000_000n), nowMs).remainingTodayUakt, 0n);
});

test("LaunchConfig flag and token account amount", () => {
  const cfg = Buffer.alloc(100);
  cfg[8 + 1 + 32 + 32] = 1;
  assert.equal(decodeLaunchConfig(cfg).bridgeEnabled, true);
  assert.equal(decodeLaunchConfig(Buffer.alloc(100)).bridgeEnabled, false);
  assert.throws(() => decodeLaunchConfig(Buffer.alloc(10)), /too short/);

  const token = Buffer.alloc(165);
  token.writeBigUInt64LE(385_058_424n, 64);
  assert.equal(decodeTokenAccountAmount(token), 385_058_424n);
  assert.equal(decodeTokenAccountAmount(Buffer.alloc(82)), 0n);
});

// Event shape copied from a real committed MsgSink on akashnet-2 (addresses replaced).
const REAL_EVENTS = [
  { type: "coin_spent", attributes: [{ key: "spender", value: "akash1sender" }] },
  {
    type: "akash.sink.v1.EventTotalsUpdated",
    attributes: [{ key: "pending_count", value: '"1"' }, { key: "msg_index", value: "0" }],
  },
  {
    type: "akash.sink.v1.EventTransferCreated",
    attributes: [
      { key: "amount", value: '{"denom":"uakt","amount":"2250000000"}', index: true },
      { key: "height", value: '"29828529"', index: true },
      { key: "id", value: '{"owner":"akash1sender","height":"29828529","sequence":"4"}', index: true },
      { key: "recipient", value: '"SoLanaRecipientAddress"', index: true },
      { key: "sender", value: '"akash1sender"', index: true },
      { key: "msg_index", value: "0", index: true },
    ],
  },
];

test("transfer id is read from the tx event (sequence is not always 1)", () => {
  const parsed = parseTransferCreatedEvent(REAL_EVENTS);
  assert.deepEqual(parsed, {
    sinkId: { owner: "akash1sender", height: "29828529", sequence: "4" },
    recipient: "SoLanaRecipientAddress",
    sender: "akash1sender",
    amountUakt: "2250000000",
    denom: "uakt",
  });
  assert.equal(parseTransferCreatedEvent([REAL_EVENTS[0]]), null);
  assert.equal(parseTransferCreatedEvent([]), null);
  assert.equal(
    parseTransferCreatedEvent([{ type: "akash.sink.v1.EventTransferCreated", attributes: [{ key: "id", value: "garbage" }] }]),
    null,
  );
});

// ---------------------------------------------------------------------------
// jupiter
// ---------------------------------------------------------------------------
// Response captured live from lite-api.jup.ag on 2026-12-05 (trimmed).
const LIVE_QUOTE = {
  inputMint: AKT_MINT,
  inAmount: "1000000000",
  outputMint: USDC_MINT,
  outAmount: "381952693",
  otherAmountThreshold: "378133167",
  swapMode: "ExactIn",
  slippageBps: 100,
  platformFee: null,
  priceImpactPct: "0.0053245661459321680358524208",
  routePlan: [{ swapInfo: { label: "Whirlpool" }, percent: 100 }],
};

function jupFetch(handler) {
  const calls = [];
  return {
    calls,
    impl: async (url, init = {}) => {
      calls.push({ url: String(url), init });
      const out = await handler(String(url), init, calls.length);
      const status = out.status ?? 200;
      const text = out.text ?? JSON.stringify(out.json);
      return { ok: status >= 200 && status < 300, status, text: async () => text };
    },
  };
}

test("jupiter: quote is normalised into integer units", async () => {
  const f = jupFetch(() => ({ json: LIVE_QUOTE }));
  const jup = createJupiterClient({ inputMint: AKT_MINT, outputMint: USDC_MINT, fetchImpl: f.impl, now: () => 123 });
  const q = await jup.quote(1_000_000_000n, 100);
  assert.equal(q.outMicro, 381_952_693n);
  assert.equal(q.thresholdMicro, 378_133_167n);
  assert.equal(q.priceImpactBps, 53);
  assert.deepEqual(q.routeLabels, ["Whirlpool"]);
  assert.equal(q.fetchedAtMs, 123);
  assert.match(f.calls[0].url, /^https:\/\/lite-api\.jup\.ag\/swap\/v1\/quote\?/);
  assert.match(f.calls[0].url, /amount=1000000000&slippageBps=100/);
  assert.equal(jup.usingDeprecatedHost, true);
});

test("jupiter: an API key switches to api.jup.ag and is sent as x-api-key", async () => {
  const f = jupFetch(() => ({ json: LIVE_QUOTE }));
  const jup = createJupiterClient({ inputMint: AKT_MINT, outputMint: USDC_MINT, apiKey: "k-123", fetchImpl: f.impl });
  await jup.quote(1_000_000_000n, 100);
  assert.match(f.calls[0].url, /^https:\/\/api\.jup\.ag\/swap\/v1\/quote\?/);
  assert.equal(f.calls[0].init.headers["x-api-key"], "k-123");
  assert.equal(jup.usingDeprecatedHost, false);
});

test("jupiter: a quote for the wrong thing is rejected, not trusted", async () => {
  const cases = [
    [{ ...LIVE_QUOTE, outputMint: "SomeOtherMint" }, /wrong pair/],
    [{ ...LIVE_QUOTE, inAmount: "999" }, /asked for 1000000000/],
    [{ ...LIVE_QUOTE, platformFee: { amount: "1", feeBps: 10 } }, /platform fee/],
    [{ ...LIVE_QUOTE, slippageBps: 500 }, /slippage is 500/],
    [{ ...LIVE_QUOTE, otherAmountThreshold: "999999999999" }, /Implausible/],
    [{ ...LIVE_QUOTE, swapMode: "ExactOut" }, /swap mode/],
  ];
  for (const [json, pattern] of cases) {
    const f = jupFetch(() => ({ json }));
    const jup = createJupiterClient({ inputMint: AKT_MINT, outputMint: USDC_MINT, fetchImpl: f.impl });
    await assert.rejects(jup.quote(1_000_000_000n, 100), pattern);
  }
});

test("jupiter: backs off on 429 and gives up after the limit", async () => {
  const sleeps = [];
  const okAfterTwo = jupFetch((_, __, n) => (n <= 2 ? { status: 429, text: "rate limited" } : { json: LIVE_QUOTE }));
  const jup = createJupiterClient({
    inputMint: AKT_MINT, outputMint: USDC_MINT, fetchImpl: okAfterTwo.impl, sleep: async (ms) => sleeps.push(ms),
  });
  assert.equal((await jup.quote(1_000_000_000n, 100)).outMicro, 381_952_693n);
  assert.deepEqual(sleeps, [1000, 2000]);

  const always = jupFetch(() => ({ status: 429, text: "rate limited" }));
  const jup2 = createJupiterClient({ inputMint: AKT_MINT, outputMint: USDC_MINT, fetchImpl: always.impl, sleep: async () => {} });
  await assert.rejects(jup2.quote(1_000_000_000n, 100), (e) => e instanceof JupiterError && e.status === 429);
  assert.equal(always.calls.length, 4);
});

test("jupiter: swap build posts the exact quote and caps the priority fee", async () => {
  const f = jupFetch((url) => (url.endsWith("/swap") ? { json: { swapTransaction: "AQID", prioritizationFeeLamports: 499_999 } } : { json: LIVE_QUOTE }));
  const jup = createJupiterClient({ inputMint: AKT_MINT, outputMint: USDC_MINT, fetchImpl: f.impl });
  const q = await jup.quote(1_000_000_000n, 100);
  const built = await jup.buildSwapTransaction({ quote: q, userPublicKey: "Wallet111" });
  assert.equal(built.swapTransactionB64, "AQID");
  const body = JSON.parse(f.calls[1].init.body);
  assert.deepEqual(body.quoteResponse, LIVE_QUOTE);
  assert.equal(body.userPublicKey, "Wallet111");
  assert.deepEqual(body.prioritizationFeeLamports, {
    priorityLevelWithMaxLamports: { maxLamports: 500_000, priorityLevel: "veryHigh" },
  });

  const empty = jupFetch(() => ({ json: {} }));
  const jup2 = createJupiterClient({ inputMint: AKT_MINT, outputMint: USDC_MINT, fetchImpl: empty.impl });
  await assert.rejects(jup2.buildSwapTransaction({ quote: q, userPublicKey: "W" }), /no transaction/);
});
