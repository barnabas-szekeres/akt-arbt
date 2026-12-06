import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createStateStore,
  StateBusyError,
  StateCorruptError,
  StateLockedError,
} from "../state_store.mjs";

function tmpStore(opts = {}) {
  const dir = mkdtempSync(join(tmpdir(), "arb-state-"));
  const file = join(dir, "arb_state.json");
  return { dir, file, store: createStateStore({ file, ...opts }), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test("load returns null when there is no state file", () => {
  const t = tmpStore();
  assert.equal(t.store.load(), null);
  assert.equal(t.store.isActive(), false);
  t.cleanup();
});

test("begin + update persist atomically and survive a reload", () => {
  const t = tmpStore();
  t.store.begin({ mode: "manual", phase: "FUNDS_ON_AKASH", costMicro: 382_000_000n, deposit: { amountUakt: 1_000_000_000n } });
  t.store.update({ phase: "DEPOSIT_SIGNED", deposit: { txHash: "ABC", sequence: 7 } });

  const reloaded = createStateStore({ file: t.file }).load();
  assert.equal(reloaded.phase, "DEPOSIT_SIGNED");
  assert.equal(reloaded.costMicro, "382000000", "bigints are stored as decimal strings");
  assert.deepEqual(reloaded.deposit, { amountUakt: "1000000000", txHash: "ABC", sequence: 7 }, "nested objects merge one level deep");
  assert.ok(reloaded.cycleId && reloaded.startedAt && reloaded.updatedAt);
  assert.deepEqual(reloaded, t.store.state, "in-memory state equals what a resumed process reads");
  assert.deepEqual(readdirSync(t.dir).filter((f) => f.includes(".tmp-")), [], "no temp files left behind");
  t.cleanup();
});

test("update can clear nested fields with null", () => {
  const t = tmpStore();
  t.store.begin({ phase: "DEPOSIT_SIGNED", deposit: { amountUakt: "5", txHash: "ABC" } });
  t.store.update({ phase: "FUNDS_ON_AKASH", deposit: { txHash: null } });
  assert.deepEqual(t.store.state.deposit, { amountUakt: "5", txHash: null });
  t.cleanup();
});

test("a corrupt state file is a hard error, never 'no state'", () => {
  const t = tmpStore();
  writeFileSync(t.file, '{"phase": "DEPOSIT_COMM');
  assert.throws(() => t.store.load(), StateCorruptError);
  assert.throws(() => t.store.begin({ phase: "FUNDS_ON_AKASH" }), StateCorruptError);
  writeFileSync(t.file, "[]");
  assert.throws(() => t.store.load(), StateCorruptError);
  writeFileSync(t.file, '{"note": "no phase"}');
  assert.throws(() => t.store.load(), StateCorruptError);
  t.cleanup();
});

test("begin refuses to start over an unfinished cycle", () => {
  const t = tmpStore();
  t.store.begin({ phase: "DEPOSIT_COMMITTED" });
  const second = createStateStore({ file: t.file });
  assert.throws(() => second.begin({ phase: "FUNDS_ON_AKASH" }), StateBusyError);
  t.store.update({ phase: "HALTED_NEEDS_OPERATOR" });
  assert.throws(() => second.begin({ phase: "FUNDS_ON_AKASH" }), StateBusyError, "a halted cycle still blocks");
  t.cleanup();
});

test("a new cycle after a finished one starts clean (no fields leak)", () => {
  const t = tmpStore();
  t.store.begin({ phase: "SWAP_COMPLETED", swap: { signature: "old" }, ret: { signature: "oldret" } });
  t.store.update({ phase: "DONE" });
  const firstId = t.store.state.cycleId;
  t.store.begin({ cycleId: "second", phase: "FUNDS_ON_AKASH" });
  assert.equal(t.store.state.cycleId, "second");
  assert.notEqual(firstId, "second");
  assert.equal(t.store.state.swap, undefined);
  assert.equal(t.store.state.ret, undefined);
  t.cleanup();
});

test("read-only (dry-run) store never writes", () => {
  const t = tmpStore({ readOnly: true });
  t.store.begin({ phase: "FUNDS_ON_AKASH" });
  t.store.update({ phase: "DEPOSIT_SIGNED" });
  t.store.journal("note", { x: 1 });
  t.store.acquireLock();
  assert.equal(t.store.state.phase, "DEPOSIT_SIGNED", "state is tracked in memory");
  assert.deepEqual(readdirSync(t.dir), [], "nothing on disk");
  assert.throws(() => t.store.archive("x"), /read-only/);
  t.cleanup();
});

test("read-only store does not disturb an existing cycle on disk", () => {
  const t = tmpStore();
  t.store.begin({ phase: "DEPOSIT_COMMITTED", deposit: { sinkId: { canonical: "a/1/1" } } });
  const before = readFileSync(t.file, "utf8");
  const dry = createStateStore({ file: t.file, readOnly: true });
  dry.load();
  dry.update({ phase: "SWAP_COMPLETED" });
  assert.equal(readFileSync(t.file, "utf8"), before);
  t.cleanup();
});

test("lock: second holder is refused, stale lock is taken over, release frees it", () => {
  const t = tmpStore();
  t.store.acquireLock();
  t.store.acquireLock(); // idempotent for the holder
  assert.ok(existsSync(t.store.lockFile));

  // Same pid counts as ours; simulate a different live process with the parent pid.
  writeFileSync(t.store.lockFile, String(process.ppid));
  const other = createStateStore({ file: t.file });
  assert.throws(() => other.acquireLock(), StateLockedError);

  writeFileSync(t.store.lockFile, "999999999"); // certainly dead
  other.acquireLock();
  assert.equal(readFileSync(t.store.lockFile, "utf8"), String(process.pid));
  other.releaseLock();
  assert.equal(existsSync(t.store.lockFile), false);
  t.cleanup();
});

test("journal records every transition as JSONL", () => {
  const t = tmpStore();
  t.store.begin({ mode: "auto", phase: "BUY_SUBMITTED" });
  t.store.update({ phase: "BUY_FILLED", costMicro: 5n });
  t.store.journal("note", { why: "test" });
  const lines = readFileSync(t.store.journalFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(lines.map((l) => l.event), ["begin", "update", "note"]);
  assert.equal(lines[1].phase, "BUY_FILLED");
  assert.equal(lines[1].patch.costMicro, "5");
  assert.ok(lines.every((l) => l.cycleId === t.store.state.cycleId));
  t.cleanup();
});

test("archive moves the state aside and unblocks a new cycle", () => {
  const t = tmpStore();
  t.store.begin({ phase: "HALTED_NEEDS_OPERATOR" });
  const target = t.store.archive("abandoned");
  assert.ok(existsSync(target));
  assert.equal(existsSync(t.file), false);
  assert.equal(t.store.state, null);
  t.store.begin({ phase: "FUNDS_ON_AKASH" });
  assert.equal(t.store.state.phase, "FUNDS_ON_AKASH");
  t.cleanup();
});
