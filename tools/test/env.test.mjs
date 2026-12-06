import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { MAINNET_DEFAULTS, setting } from "../defaults.mjs";

const ENV_MODULE = fileURLToPath(new URL("../env.mjs", import.meta.url));

/** Import env.mjs in a fresh process and print a few variables. */
function probe(extraEnv) {
  const script = `const m = await import(${JSON.stringify(ENV_MODULE)});
    console.log(JSON.stringify({ loaded: m.LOADED_ENV_FILE, A: process.env.PROBE_A ?? null, B: process.env.PROBE_B ?? null }));`;
  const base = { PATH: process.env.PATH, HOME: process.env.HOME };
  const res = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", env: { ...base, ...extraEnv } });
  return { code: res.status, out: res.stdout.trim(), err: res.stderr };
}

test("setting(): environment first, then the mainnet default; empty counts as unset", () => {
  assert.equal(setting("AKASH_CHAIN_ID", {}), "akashnet-2");
  assert.equal(setting("AKASH_CHAIN_ID", { AKASH_CHAIN_ID: "" }), "akashnet-2");
  assert.equal(setting("AKASH_CHAIN_ID", { AKASH_CHAIN_ID: "sandbox-2" }), "sandbox-2");
  assert.equal(setting("NOT_A_KNOWN_SETTING", {}), null);
  assert.deepEqual(Object.keys(MAINNET_DEFAULTS).sort(), [
    "AKASH_CHAIN_ID", "AKASH_REST", "AKASH_RPC", "AKT_MINT", "COINBASE_PRODUCT", "SINK_PROGRAM_ID", "SOLANA_RPC", "USDC_MINT",
  ]);
});

test("ARB_ENV_FILE selects the environment file; real environment variables win over it", () => {
  const dir = mkdtempSync(join(tmpdir(), "arb-env-"));
  const file = join(dir, ".env.testnet");
  writeFileSync(file, "PROBE_A=from_file\nPROBE_B=from_file\n");
  const r = probe({ ARB_ENV_FILE: file, PROBE_A: "from_shell" });
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(JSON.parse(r.out), { loaded: file, A: "from_shell", B: "from_file" });
  rmSync(dir, { recursive: true, force: true });
});

test("ARB_NO_ENV_FILE=1 loads nothing", () => {
  const r = probe({ ARB_NO_ENV_FILE: "1" });
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(JSON.parse(r.out), { loaded: null, A: null, B: null });
});

test("a missing ARB_ENV_FILE is an error, not a silent fallback to other settings", () => {
  const r = probe({ ARB_ENV_FILE: "/nonexistent/dir/.env.nope" });
  assert.notEqual(r.code, 0);
  assert.match(r.err, /ARB_ENV_FILE points to .* which does not exist/);
});
