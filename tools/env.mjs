// Environment loading for every tool in this directory. No dependencies.
//
// Importing this module loads the project's .env file into process.env, so wallets,
// endpoints, key locations and network constants live in one file per environment:
//
//   default file    <repo>/.env                 (copy .env.example to start)
//   another file    ARB_ENV_FILE=/path/to/.env.testnet node sink_arb_bot.mjs ...
//   no file at all  ARB_NO_ENV_FILE=1
//
// Variables that are already set in the real environment always win over the file, and
// command-line flags win over both.

import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export { MAINNET_DEFAULTS, setting } from "./defaults.mjs";

export const DEFAULT_ENV_FILE = fileURLToPath(new URL("../.env", import.meta.url));

/** Load the env file. Returns the path that was loaded, or null when none was. */
export function loadEnv(env = process.env) {
  if (env.ARB_NO_ENV_FILE === "1") return null;
  const explicit = env.ARB_ENV_FILE;
  const file = explicit ? resolve(explicit) : DEFAULT_ENV_FILE;
  if (!existsSync(file)) {
    if (explicit) throw new Error(`ARB_ENV_FILE points to ${file}, which does not exist.`);
    return null;
  }
  process.loadEnvFile(file);
  return file;
}

export const LOADED_ENV_FILE = loadEnv();
