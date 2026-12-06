// Settings of the dashboard server.
//
// The dashboard reads its own variables only. The bot's `.env` (key locations, RPC URLs,
// API keys) is never loaded: the optional `dashboard/.env` is parsed and nothing but the
// names listed in OWN_KEYS is taken from it.

import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";

export const DASHBOARD_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const OWN_ENV_FILE = join(DASHBOARD_DIR, ".env");
export const MIN_TOKEN_LENGTH = 24;

const OWN_KEYS = [
  "DASHBOARD_TOKEN",
  "DASHBOARD_PORT",
  "DASHBOARD_HOST",
  "DASHBOARD_COOKIE_SECURE",
  "ARB_REPORTS_DIR",
  "ARB_LOG_FILE",
  "ARB_STATE_FILE",
];

export class ConfigError extends Error {}

function readOwnEnvFile(file) {
  if (!existsSync(file)) return {};
  const parsed = parseEnv(readFileSync(file, "utf8"));
  const out = {};
  for (const key of OWN_KEYS) if (parsed[key] !== undefined && parsed[key] !== "") out[key] = parsed[key];
  return out;
}

const abs = (p, base) => (isAbsolute(p) ? p : resolve(base, p));

/** Real environment wins over dashboard/.env. */
export function loadConfig({ env = process.env, envFile = OWN_ENV_FILE } = {}) {
  const fromFile = readOwnEnvFile(envFile);
  const get = (key) => (env[key] !== undefined && env[key] !== "" ? env[key] : fromFile[key]);

  const token = get("DASHBOARD_TOKEN") ?? "";
  if (token.length < MIN_TOKEN_LENGTH) {
    throw new ConfigError(
      `DASHBOARD_TOKEN is ${token ? "too short" : "not set"} (at least ${MIN_TOKEN_LENGTH} characters). ` +
        `Create one with: node server/server.mjs --new-token`,
    );
  }

  const port = Number(get("DASHBOARD_PORT") ?? 8787);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new ConfigError("DASHBOARD_PORT must be 1-65535");

  const reportsDir = abs(get("ARB_REPORTS_DIR") ?? join(DASHBOARD_DIR, "..", "reports"), DASHBOARD_DIR);
  const stateFile = abs(get("ARB_STATE_FILE") ?? join(reportsDir, "data", "arb_state.json"), DASHBOARD_DIR);
  const dataDir = dirname(stateFile);

  return {
    token,
    port,
    host: get("DASHBOARD_HOST") ?? "127.0.0.1",
    cookieSecure: ["1", "true", "yes"].includes(String(get("DASHBOARD_COOKIE_SECURE") ?? "").toLowerCase()),
    distDir: join(DASHBOARD_DIR, "dist"),
    files: {
      log: abs(get("ARB_LOG_FILE") ?? join(reportsDir, "arb_bot_live.log"), DASHBOARD_DIR),
      state: stateFile,
      journal: `${stateFile.replace(/\.json$/, "")}.journal.jsonl`,
      lock: `${stateFile}.lock`,
      signals: join(dataDir, "signals.csv"),
      stop: join(dataDir, "STOP"),
      priceLog: join(dataDir, "price_log_v2.csv"),
    },
  };
}

/** Write a fresh random token into dashboard/.env (mode 600), keeping the file's other lines. */
export function writeNewToken(envFile = OWN_ENV_FILE) {
  const token = randomBytes(32).toString("base64url");
  const kept = existsSync(envFile)
    ? readFileSync(envFile, "utf8")
        .split("\n")
        .filter((line) => line.trim() !== "" && !/^\s*DASHBOARD_TOKEN\s*=/.test(line))
    : [];
  writeFileSync(envFile, `${[...kept, `DASHBOARD_TOKEN=${token}`].join("\n")}\n`, { mode: 0o600 });
  chmodSync(envFile, 0o600);
  return token;
}
