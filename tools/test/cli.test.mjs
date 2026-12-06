// End-to-end checks of the command line that need no network and no npm dependencies:
// argument errors, and everything --resume / --abandon-cycle decide from the state file alone.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const BOT = fileURLToPath(new URL("../sink_arb_bot.mjs", import.meta.url));

function run(args, { state = undefined } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "arb-cli-"));
  const file = join(dir, "arb_state.json");
  if (state !== undefined) writeFileSync(file, typeof state === "string" ? state : JSON.stringify(state, null, 2));
  const res = spawnSync(process.execPath, [BOT, ...args, "--state-file", file], {
    encoding: "utf8",
    env: { ...process.env, ARB_NO_ENV_FILE: "1", COINBASE_API_KEY_NAME: "", COINBASE_API_PRIVATE_KEY: "", JUP_API_KEY: "" },
    timeout: 20_000,
  });
  return {
    code: res.status,
    out: `${res.stdout}${res.stderr}`,
    file,
    dir,
    stateText: () => (existsSync(file) ? readFileSync(file, "utf8") : null),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

const V2_COMMITTED = {
  stateVersion: 2,
  cycleId: "20261206-test",
  mode: "manual",
  phase: "DEPOSIT_COMMITTED",
  akashAddress: "akash1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq",
  solanaAddress: "TestWa11etAddress111111111111111111111111111",
  costMicro: "376000000",
  floorMicro: "376000000",
  swapSlippageBps: 50,
  cushionBps: "100",
  deposit: {
    amountUakt: "1000000000",
    sinkId: { owner: "akash1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq", height: "29828529", sequence: "3", canonical: "akash1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq/29828529/3" },
  },
};

test("--help prints usage and exits 0", () => {
  const r = run(["--help"]);
  assert.equal(r.code, 0);
  assert.match(r.out, /--auto/);
  assert.match(r.out, /--max-usdc-per-cycle/);
  r.cleanup();
});

test("unknown flags and missing required flags exit 64 before anything else happens", () => {
  for (const [args, pattern] of [
    [["--min-net-usdc", "5"], /Unknown option '--min-net-usdc'/],
    [["--execute"], /needs --ref-price/],
    [["--auto", "--execute"], /--max-usdc-per-cycle/],
    [["--swap-only", "--execute"], /needs a floor/],
    [["--cushion-bps", "10"], /must be >= --slippage-bps/],
  ]) {
    const r = run(args);
    assert.equal(r.code, 64, `${args.join(" ")} -> ${r.out}`);
    assert.match(r.out, pattern);
    assert.equal(r.stateText(), null, "no state file was created");
    r.cleanup();
  }
});

test("--resume with nothing recorded says so", () => {
  const r = run(["--resume"]);
  assert.equal(r.code, 1);
  assert.match(r.out, /Nothing to resume/);
  r.cleanup();
});

test("dry-run --resume describes the next step and leaves the state file byte-for-byte unchanged", () => {
  const r = run(["--resume"], { state: V2_COMMITTED });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /\[DRY-RUN\] \[RESUME\]/);
  assert.match(r.out, /wait for the bridged AKT to be minted on Solana/);
  assert.match(r.out, /29828529\/3/);
  assert.equal(r.stateText(), JSON.stringify(V2_COMMITTED, null, 2), "the old bot rewrote the phase here");
  assert.deepEqual(readdirSync(r.dir), ["arb_state.json"], "no lock, journal or temp files in a dry run");
  r.cleanup();
});

test("a halted cycle is shown with its reason", () => {
  const halted = { ...V2_COMMITTED, phase: "HALTED_NEEDS_OPERATOR", haltedFrom: "MINT_CONFIRMED", haltReason: "swap blocked by the floor" };
  const r = run(["--resume"], { state: halted });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /swap blocked by the floor/);
  assert.match(r.out, /quote and sign the AKT -> USDC swap \(never below the floor\)/);
  r.cleanup();
});

test("a state file from the old bot is refused instead of being misread", () => {
  const old = {
    phase: "DEPOSIT_COMMITTED",
    amountUakt: "1330000000",
    minFloorUsdcMicro: "501000000",
    sinkId: { owner: "akash1x", height: "1", sequence: "1", canonical: "akash1x/1/1" },
  };
  for (const args of [["--resume"], ["--execute", "--resume"]]) {
    const r = run(args, { state: old });
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /older version of this bot/);
    assert.equal(r.stateText(), JSON.stringify(old, null, 2));
    r.cleanup();
  }
});

test("phases the old bot silently restarted from are now refused", () => {
  for (const phase of ["STARTING_DEPOSIT", "SOMETHING_ELSE"]) {
    const r = run(["--execute", "--resume"], { state: { ...V2_COMMITTED, phase } });
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /Unknown phase/);
    r.cleanup();
  }
});

test("a corrupt state file is a hard stop in every mode", () => {
  for (const args of [["--resume"], ["--swap-only"], ["--execute", "--swap-only", "--no-floor"], []]) {
    const r = run(args, { state: '{"phase": "DEPOSIT_COMM' });
    assert.equal(r.code, 1, `${args.join(" ")} -> ${r.out}`);
    assert.match(r.out, /is unreadable/);
    r.cleanup();
  }
});

test("a live run refuses to start a new cycle on top of an unfinished one", () => {
  for (const args of [
    ["--execute", "--swap-only", "--no-floor"],
    ["--execute", "--ref-price", "0.38"],
    ["--execute", "--auto", "--max-usdc-per-cycle", "450", "--taker-fee-pct", "0.6"],
  ]) {
    const r = run(args, { state: V2_COMMITTED });
    assert.equal(r.code, 1, `${args.join(" ")} -> ${r.out}`);
    assert.match(r.out, /unfinished cycle \(20261206-test, phase DEPOSIT_COMMITTED\)/);
    assert.equal(r.stateText(), JSON.stringify(V2_COMMITTED, null, 2));
    r.cleanup();
  }
});

test("a finished cycle does not block and --resume reports it as finished", () => {
  const r = run(["--resume"], { state: { ...V2_COMMITTED, phase: "DONE", netMicro: "9000000" } });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /already finished \(DONE\)/);
  r.cleanup();
});

test("--abandon-cycle keeps the record under a new name and frees the slot", () => {
  const r = run(["--execute", "--abandon-cycle"], { state: V2_COMMITTED });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /retired/);
  assert.equal(r.stateText(), null);
  const kept = readdirSync(r.dir).filter((f) => f.startsWith("arb_state.json.abandoned-"));
  assert.equal(kept.length, 1);
  assert.equal(readFileSync(join(r.dir, kept[0]), "utf8"), JSON.stringify(V2_COMMITTED, null, 2));
  assert.equal(readdirSync(r.dir).some((f) => f.endsWith(".lock")), false, "lock released");
  r.cleanup();
});
