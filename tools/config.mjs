// Command-line configuration for sink_arb_bot.mjs. No dependencies.
// Strict: an unknown or mistyped flag is an error, never silently ignored.

import { parseArgs } from "node:util";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseDecimal, pctToPpm } from "./arb_math.mjs";
import { setting } from "./defaults.mjs";

export class ConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = "ConfigError";
  }
}

const here = (rel) => fileURLToPath(new URL(rel, import.meta.url));

export const HELP = `
Akash -> Solana "Sink" bridge arbitrage bot
===========================================

Usage: node sink_arb_bot.mjs [mode] [options]

Without --execute everything is a dry run: nothing is bought, signed for broadcast, or sent,
and the state file is never written.

Modes (pick at most one of --auto / --swap-only / --resume / --abandon-cycle):
  (default)                Manual cycle: you already bought AKT and withdrew it to the Akash wallet.
                           The bot checks the gate, bridges, swaps on Solana and returns the USDC.
  --wait-for-funds         Manual cycle, but keep polling until the AKT has arrived and the gate is open.
  --auto                   Watch the Coinbase AKT-USDC book; when a full round trip is profitable, buy with
                           a Fill-Or-Kill limit order, withdraw to Akash and run the cycle.
                           Without --execute this is shadow mode: signals are only logged.
  --swap-only              Sell AKT that is already in the Solana wallet.
  --resume                 Continue the unfinished cycle recorded in the state file.
  --abandon-cycle          Retire the recorded cycle after you resolved it by hand (needs --execute).

Common:
  --execute                Live mode.
  --dry-run                Force dry-run even if --execute is present.
  --amount-akt <n|max>     AKT to bridge (default 1000). "max" (manual / swap-only) uses the wallet balance.
  --ref-price <usd>        Your real all-in cost per AKT. Required for a live manual cycle: the capital
                           floor is this cost, and the swap is never signed below it.
  --min-net-usd <usd>      Required profit after the safety cushion, at entry (default 3.0).
  --cushion-bps <bps>      Safety cushion on the Solana quote (default 100 = 1%). Entry and gate both need
                           quote * (1 - cushion) >= cost (+ profit); must be >= --slippage-bps.
  --gate-min-net-usd <usd> Extra profit required at the gate before the one-way deposit (default 0).
  --min-premium-pct <pct>  Optional additional minimum premium of the quote over cost (default 0).
  --slippage-bps <bps>     Swap slippage (default 50). The swap's on-chain minimum must be >= the floor.
  --max-impact-bps <bps>   Maximum Jupiter price impact (default 250).
  --floor-margin-usd <usd> Raise the floor above cost by this much (default 0).
  --return-usdc-to <addr>  Solana address (e.g. your Coinbase USDC deposit address) to send proceeds to.
  --min-sol-gas <sol>      Minimum SOL in the Solana wallet (default 0.008).
  --max-hold-min <min>     How long the gate may stay closed before the bot halts (default 120).
  --max-swap-wait-min <m>  How long a swap may stay blocked by the floor before the bot halts (default 60).

Swap-only floor (one is required with --execute):
  --min-usdc-out <usd>     Never sell for less than this in total.
  --ref-price <usd>        Floor = amount * ref price.
  --no-floor               Sell at the market, bounded only by --slippage-bps.

Auto mode:
  --max-usdc-per-cycle <usd>   Hard cap on one buy including fees (required with --execute).
  --max-cycles <n>             Stop after this many completed cycles (default 1).
  --poll-ms <ms>               Coinbase book polling interval (default 1000).
  --jup-poll-ms <ms>           Jupiter quote polling interval (default 2500; needs JUP_API_KEY below ~2000).
  --confirm-ticks <n>          Consecutive profitable evaluations required before buying (default 2).
  --withdraw-fee-buffer-akt <n>  Extra AKT bought to cover the Coinbase network fee (default 1).
  --taker-fee-pct <pct>        Override the taker fee (otherwise read from your Coinbase account).
  --fixed-costs-usd <usd>      Akash gas + Solana fees per cycle (default 0.15).
  --product <id>               Coinbase product (default AKT-USDC).
  --coinbase-key-file <path>   CDP API key JSON (default ~/.akash/coinbase_cdp_key.json), chmod 600.
                               Or set COINBASE_API_KEY_NAME and COINBASE_API_PRIVATE_KEY.
  --cb-beneficiary-name <name> EU travel rule: your legal name for the withdrawal to your own wallet.
  --cb-beneficiary-country <c> EU travel rule: two-letter country code (e.g. HU).
  --cb-akt-dust-max <akt>      AKT allowed to sit on Coinbase before a new buy is refused (default 100).
  --allow-large-usdc-balance   Skip the "Coinbase USDC < 2x order size" safety check.
  --withdraw-latency-sec <s>   Shadow mode: assumed Coinbase withdrawal time for follow-up quotes (default 300).
  --signals-file <path>        Shadow-mode log (default ../reports/data/signals.csv).
  --stop-file <path>           If this file exists no new buy is started (default ../reports/data/STOP).

Wallets, keys and endpoints (each can also be set in .env; a flag wins over the variable):
  --return-usdc-to <addr>      RETURN_USDC_TO           (see above)
  --akash-address <addr>       AKASH_ADDRESS            Your Akash wallet. Live: the keyring key must match it.
                                                        Dry run: used directly when the keyring is unavailable.
  --solana-address <addr>      SOLANA_ADDRESS           Your Solana wallet. The keypair file must match it;
                                                        a dry run without the keypair uses it read-only.
  --akash-key <name>           AKASH_KEY_NAME           Keyring key (default wallet).
  --keyring-backend <b>        AKASH_KEYRING_BACKEND    Default test.
  --akash-home <dir>           AKASH_HOME               Akash CLI home (default: the CLI's own).
  --solana-keypair <path>      SOLANA_KEYPAIR           Default ~/.akash/solana-wallet.json. Never auto-created.
  --coinbase-key-file <path>   COINBASE_KEY_FILE        (see above)
  --akash-rpc <url>            AKASH_RPC                Default https://rpc.akashnet.net:443
  --akash-rest <url>           AKASH_REST               Default https://akash-api.polkachu.com
  --solana-rpc <url>           SOLANA_RPC               Default https://api.mainnet-beta.solana.com. Use a dedicated
                                                        RPC for live runs; the public one may drop transactions.
  --state-file <path>          ARB_STATE_FILE           Default ../reports/data/arb_state.json.

Environment only:
  COINBASE_API_KEY_NAME, COINBASE_API_PRIVATE_KEY   CDP key inline instead of a key file.
  JUP_API_KEY                                       api.jup.ag key (without it the deprecated lite-api is used).
  AKASH_BIN                                         Akash CLI binary (default tools/bin/akash-2.3).
  AKASH_CHAIN_ID, AKT_MINT, USDC_MINT, SINK_PROGRAM_ID   Network constants (default: mainnet).
  ARB_ENV_FILE=<path>                               Load this file instead of <repo>/.env.  ARB_NO_ENV_FILE=1: none.
`;

const STRING = { type: "string" };
const BOOL = { type: "boolean" };

const OPTIONS = {
  help: { type: "boolean", short: "h" },
  execute: BOOL,
  "dry-run": BOOL,
  auto: BOOL,
  "wait-for-funds": BOOL,
  resume: BOOL,
  "swap-only": BOOL,
  "abandon-cycle": BOOL,
  "no-floor": BOOL,
  "allow-large-usdc-balance": BOOL,
  "amount-akt": STRING,
  "ref-price": STRING,
  "min-net-usd": STRING,
  "cushion-bps": STRING,
  "gate-min-net-usd": STRING,
  "min-premium-pct": STRING,
  "slippage-bps": STRING,
  "max-impact-bps": STRING,
  "floor-margin-usd": STRING,
  "return-usdc-to": STRING,
  "min-sol-gas": STRING,
  "max-hold-min": STRING,
  "max-swap-wait-min": STRING,
  "min-usdc-out": STRING,
  "max-usdc-per-cycle": STRING,
  "max-cycles": STRING,
  "poll-ms": STRING,
  "jup-poll-ms": STRING,
  "confirm-ticks": STRING,
  "withdraw-fee-buffer-akt": STRING,
  "taker-fee-pct": STRING,
  "fixed-costs-usd": STRING,
  product: STRING,
  "coinbase-key-file": STRING,
  "cb-beneficiary-name": STRING,
  "cb-beneficiary-country": STRING,
  "cb-akt-dust-max": STRING,
  "withdraw-latency-sec": STRING,
  "signals-file": STRING,
  "stop-file": STRING,
  "akash-key": STRING,
  "keyring-backend": STRING,
  "akash-home": STRING,
  "akash-address": STRING,
  "solana-address": STRING,
  "solana-keypair": STRING,
  "akash-rpc": STRING,
  "akash-rest": STRING,
  "solana-rpc": STRING,
  "state-file": STRING,
};

function decimal(name, value, decimals, { min = null, allowZero = true } = {}) {
  let v;
  try {
    v = parseDecimal(value, decimals);
  } catch (e) {
    throw new ConfigError(`--${name}: ${e.message}`);
  }
  if (v < 0n || (!allowZero && v === 0n)) throw new ConfigError(`--${name} must be ${allowZero ? "non-negative" : "positive"}`);
  if (min !== null && v < min) throw new ConfigError(`--${name} is below the minimum`);
  return v;
}

function integer(name, value, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (!/^\d+$/.test(String(value))) throw new ConfigError(`--${name} must be a whole number, got "${value}"`);
  const n = Number(value);
  if (n < min || n > max) throw new ConfigError(`--${name} must be between ${min} and ${max}`);
  return n;
}

const expandHome = (p, env) => resolve(String(p).replace(/^~(?=$|\/)/, env.HOME ?? "~"));

const SOLANA_ADDRESS_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const AKASH_ADDRESS_RE = /^akash1[0-9a-z]{38,58}$/;

export function parseConfig(argv, env = process.env) {
  const fromEnv = (name) => (env[name] !== undefined && env[name] !== "" ? env[name] : null);
  let values;
  try {
    ({ values } = parseArgs({ args: argv, options: OPTIONS, strict: true, allowPositionals: false }));
  } catch (e) {
    throw new ConfigError(`${e.message}\nRun with --help to see the available options.`);
  }
  const v = (name, fallback) => (values[name] !== undefined ? values[name] : fallback);

  const execute = Boolean(values.execute) && !values["dry-run"];
  const cfg = {
    help: Boolean(values.help),
    execute,
    dryRun: !execute,
    auto: Boolean(values.auto),
    waitForFunds: Boolean(values["wait-for-funds"]),
    resume: Boolean(values.resume),
    swapOnly: Boolean(values["swap-only"]),
    abandonCycle: Boolean(values["abandon-cycle"]),
    noFloor: Boolean(values["no-floor"]),
    allowLargeUsdcBalance: Boolean(values["allow-large-usdc-balance"]),
  };
  if (cfg.help) return cfg;

  const exclusive = ["auto", "swapOnly", "resume", "abandonCycle"].filter((k) => cfg[k]);
  if (exclusive.length > 1) throw new ConfigError(`Choose only one mode; got ${exclusive.join(" + ")}.`);
  if (cfg.waitForFunds && exclusive.length > 0) {
    throw new ConfigError("--wait-for-funds only applies to the manual cycle.");
  }
  cfg.mode = exclusive[0] ?? "manual";

  const amountArg = v("amount-akt", "1000");
  cfg.amountMax = amountArg === "max";
  cfg.amountUakt = cfg.amountMax ? null : decimal("amount-akt", amountArg, 6, { allowZero: false });

  cfg.refPriceMicro = values["ref-price"] !== undefined ? decimal("ref-price", values["ref-price"], 6, { allowZero: false }) : null;
  cfg.minNetMicro = decimal("min-net-usd", v("min-net-usd", "3.0"), 6);
  cfg.gateMinNetMicro = decimal("gate-min-net-usd", v("gate-min-net-usd", "0"), 6);
  cfg.minPremiumBps = decimal("min-premium-pct", v("min-premium-pct", "0"), 2);
  cfg.cushionBps = BigInt(integer("cushion-bps", v("cushion-bps", "100"), { max: 2000 }));
  cfg.swapSlippageBps = integer("slippage-bps", v("slippage-bps", "50"), { min: 1, max: 1000 });
  cfg.maxImpactBps = integer("max-impact-bps", v("max-impact-bps", "250"), { max: 5000 });
  cfg.floorMarginMicro = decimal("floor-margin-usd", v("floor-margin-usd", "0"), 6);
  cfg.returnUsdcTo = v("return-usdc-to", fromEnv("RETURN_USDC_TO"));
  cfg.minSolLamports = decimal("min-sol-gas", v("min-sol-gas", "0.008"), 9);
  cfg.maxHoldMs = integer("max-hold-min", v("max-hold-min", "120"), { min: 1 }) * 60_000;
  cfg.maxSwapWaitMs = integer("max-swap-wait-min", v("max-swap-wait-min", "60"), { min: 1 }) * 60_000;
  cfg.minUsdcOutMicro =
    values["min-usdc-out"] !== undefined ? decimal("min-usdc-out", values["min-usdc-out"], 6, { allowZero: false }) : null;

  cfg.maxUsdcPerCycleMicro =
    values["max-usdc-per-cycle"] !== undefined
      ? decimal("max-usdc-per-cycle", values["max-usdc-per-cycle"], 6, { allowZero: false })
      : null;
  cfg.maxCycles = integer("max-cycles", v("max-cycles", "1"), { min: 1 });
  cfg.pollMs = integer("poll-ms", v("poll-ms", "1000"), { min: 250 });
  cfg.jupPollMs = integer("jup-poll-ms", v("jup-poll-ms", "2500"), { min: 500 });
  cfg.confirmTicks = integer("confirm-ticks", v("confirm-ticks", "2"), { min: 1, max: 100 });
  cfg.withdrawFeeBufferUakt = decimal("withdraw-fee-buffer-akt", v("withdraw-fee-buffer-akt", "1"), 6);
  cfg.fixedCostsMicro = decimal("fixed-costs-usd", v("fixed-costs-usd", "0.15"), 6);
  cfg.product = v("product", setting("COINBASE_PRODUCT", env));
  cfg.coinbaseKeyFile = expandHome(v("coinbase-key-file", fromEnv("COINBASE_KEY_FILE") ?? "~/.akash/coinbase_cdp_key.json"), env);
  cfg.cbBeneficiaryName = v("cb-beneficiary-name", fromEnv("CB_BENEFICIARY_NAME"));
  cfg.cbBeneficiaryCountry = v("cb-beneficiary-country", fromEnv("CB_BENEFICIARY_COUNTRY"));
  cfg.cbAktDustMaxUakt = decimal("cb-akt-dust-max", v("cb-akt-dust-max", "100"), 6);
  cfg.withdrawLatencySec = integer("withdraw-latency-sec", v("withdraw-latency-sec", "300"));
  cfg.signalsFile = resolve(v("signals-file", here("../reports/data/signals.csv")));
  cfg.stopFile = resolve(v("stop-file", here("../reports/data/STOP")));
  if (values["taker-fee-pct"] !== undefined) {
    try {
      cfg.takerFeePpm = pctToPpm(values["taker-fee-pct"]);
    } catch (e) {
      throw new ConfigError(`--taker-fee-pct: ${e.message}`);
    }
  } else {
    cfg.takerFeePpm = null;
  }

  cfg.akashKey = v("akash-key", fromEnv("AKASH_KEY_NAME") ?? "wallet");
  cfg.keyringBackend = v("keyring-backend", fromEnv("AKASH_KEYRING_BACKEND") ?? "test");
  const akashHome = v("akash-home", fromEnv("AKASH_HOME"));
  cfg.akashHome = akashHome !== null ? expandHome(akashHome, env) : null;
  cfg.akashAddress = v("akash-address", fromEnv("AKASH_ADDRESS"));
  cfg.solanaAddress = v("solana-address", fromEnv("SOLANA_ADDRESS"));
  cfg.solanaKeypair = expandHome(v("solana-keypair", fromEnv("SOLANA_KEYPAIR") ?? "~/.akash/solana-wallet.json"), env);
  cfg.akashRpc = v("akash-rpc", setting("AKASH_RPC", env));
  cfg.akashRest = v("akash-rest", setting("AKASH_REST", env)).replace(/\/+$/, "");
  cfg.solanaRpc = v("solana-rpc", setting("SOLANA_RPC", env));
  cfg.stateFile = resolve(v("state-file", fromEnv("ARB_STATE_FILE") ?? here("../reports/data/arb_state.json")));
  cfg.akashBin = expandHome(fromEnv("AKASH_BIN") ?? here("./bin/akash-2.3"), env);
  cfg.chainId = setting("AKASH_CHAIN_ID", env);
  cfg.jupApiKey = fromEnv("JUP_API_KEY");

  // Cross-field rules
  if (cfg.cushionBps < BigInt(cfg.swapSlippageBps)) {
    throw new ConfigError(
      `--cushion-bps (${cfg.cushionBps}) must be >= --slippage-bps (${cfg.swapSlippageBps}); otherwise the gate could ` +
        `pass while the swap's own minimum output is below the floor.`,
    );
  }
  if (cfg.akashAddress !== null && !AKASH_ADDRESS_RE.test(cfg.akashAddress)) {
    throw new ConfigError(`AKASH_ADDRESS / --akash-address is not an akash1... address: ${cfg.akashAddress}`);
  }
  if (cfg.solanaAddress !== null && !SOLANA_ADDRESS_RE.test(cfg.solanaAddress)) {
    throw new ConfigError(`SOLANA_ADDRESS / --solana-address is not a Solana address: ${cfg.solanaAddress}`);
  }
  if (cfg.returnUsdcTo !== null && !SOLANA_ADDRESS_RE.test(cfg.returnUsdcTo)) {
    throw new ConfigError(`RETURN_USDC_TO / --return-usdc-to is not a Solana address: ${cfg.returnUsdcTo}`);
  }
  if (cfg.noFloor && cfg.mode !== "swapOnly") throw new ConfigError("--no-floor is only allowed with --swap-only.");
  if (cfg.abandonCycle && !cfg.execute) throw new ConfigError("--abandon-cycle changes the state file; add --execute.");
  if ((cfg.cbBeneficiaryName === null) !== (cfg.cbBeneficiaryCountry === null)) {
    throw new ConfigError("--cb-beneficiary-name and --cb-beneficiary-country must be given together.");
  }
  if (cfg.cbBeneficiaryCountry !== null && !/^[A-Z]{2}$/.test(cfg.cbBeneficiaryCountry)) {
    throw new ConfigError("--cb-beneficiary-country must be a two-letter upper-case country code (e.g. HU).");
  }

  if (cfg.mode === "manual" && cfg.execute && cfg.refPriceMicro === null) {
    throw new ConfigError(
      "A live manual cycle needs --ref-price (your real all-in cost per AKT): the capital floor is built from it.",
    );
  }
  if (cfg.mode === "swapOnly") {
    const floors = [cfg.minUsdcOutMicro !== null, cfg.refPriceMicro !== null, cfg.noFloor].filter(Boolean).length;
    if (floors > 1) throw new ConfigError("Give only one of --min-usdc-out, --ref-price, --no-floor.");
    if (cfg.execute && floors === 0) {
      throw new ConfigError("A live --swap-only needs a floor: --min-usdc-out, --ref-price, or an explicit --no-floor.");
    }
  }
  if (cfg.mode === "auto") {
    if (cfg.amountMax) throw new ConfigError('--auto needs a fixed --amount-akt; "max" would sweep the wallet\'s gas reserve.');
    if (cfg.refPriceMicro !== null) throw new ConfigError("--ref-price is not used in --auto: the cost comes from the actual fill.");
    if (cfg.execute && cfg.maxUsdcPerCycleMicro === null) {
      throw new ConfigError("A live --auto run needs --max-usdc-per-cycle (hard cap on one buy, fees included).");
    }
  }
  return cfg;
}
