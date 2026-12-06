// Cycle state persistence for the arbitrage bot. No dependencies.
//
// Guarantees:
//   - writes are atomic (temp file + fsync + rename), so a crash never leaves half a file
//   - an unreadable state file is a hard error, never "no state" (that would start a new cycle
//     on top of one that is still in flight)
//   - every cycle starts from a clean object; nothing leaks from the previous cycle
//   - a lock file keeps two bot processes from driving the same cycle
//   - read-only mode (dry-run) never touches the disk
//   - every change is also appended to a JSONL journal for after-the-fact inspection

import {
  appendFileSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { dirname } from "node:path";

/** A cycle in one of these phases is finished; a new one may start. */
export const TERMINAL_PHASES = new Set(["DONE", "ABORTED"]);

export class StateCorruptError extends Error {
  constructor(message) {
    super(message);
    this.name = "StateCorruptError";
  }
}

export class StateBusyError extends Error {
  constructor(message) {
    super(message);
    this.name = "StateBusyError";
  }
}

export class StateLockedError extends Error {
  constructor(message) {
    super(message);
    this.name = "StateLockedError";
  }
}

const bigintReplacer = (_, v) => (typeof v === "bigint" ? v.toString() : v);

/** JSON round trip: what is in memory is exactly what a resumed process would read from disk. */
const toPlain = (value) => JSON.parse(JSON.stringify(value, bigintReplacer));

const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

/** Top-level keys are replaced; plain-object values are merged one level deep. */
function mergeState(prev, patch) {
  const next = { ...prev };
  for (const [key, value] of Object.entries(patch)) {
    next[key] = isPlainObject(value) && isPlainObject(prev[key]) ? { ...prev[key], ...value } : value;
  }
  return next;
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
}

export function createStateStore({ file, readOnly = false, now = () => new Date() }) {
  const lockFile = `${file}.lock`;
  const journalFile = `${file.replace(/\.json$/, "")}.journal.jsonl`;
  let current = null;
  let locked = false;

  function readDisk() {
    if (!existsSync(file)) return null;
    const raw = readFileSync(file, "utf8");
    try {
      const parsed = JSON.parse(raw);
      if (!isPlainObject(parsed) || typeof parsed.phase !== "string") {
        throw new Error("not a cycle state object (no phase)");
      }
      return parsed;
    } catch (e) {
      throw new StateCorruptError(
        `State file ${file} is unreadable (${e.message}). A cycle may be in flight; ` +
          `inspect the file and ${journalFile} before doing anything else.`,
      );
    }
  }

  function writeDisk(state) {
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.tmp-${process.pid}`;
    const fd = openSync(tmp, "w", 0o600);
    try {
      writeSync(fd, `${JSON.stringify(state, null, 2)}\n`);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, file);
  }

  function journal(event, data = {}) {
    if (readOnly) return;
    mkdirSync(dirname(journalFile), { recursive: true });
    const line = { ts: now().toISOString(), cycleId: current?.cycleId ?? null, event, ...toPlain(data) };
    appendFileSync(journalFile, `${JSON.stringify(line)}\n`);
  }

  function commit(next, event, data) {
    const plain = toPlain({ ...next, updatedAt: now().toISOString() });
    if (!readOnly) writeDisk(plain);
    current = plain;
    journal(event, data);
    return current;
  }

  return {
    file,
    lockFile,
    journalFile,
    readOnly,

    /** Read the state file. Returns null when there is none; throws StateCorruptError when it is damaged. */
    load() {
      current = readDisk();
      return current;
    },

    get state() {
      return current;
    },

    isActive(state = current) {
      return Boolean(state) && !TERMINAL_PHASES.has(state.phase);
    },

    /** Start a new cycle from a clean object. Refuses while an unfinished cycle exists on disk. */
    begin(initial) {
      if (typeof initial?.phase !== "string") throw new Error("begin: initial state needs a phase");
      const existing = readDisk();
      if (existing && !TERMINAL_PHASES.has(existing.phase)) {
        throw new StateBusyError(
          `An unfinished cycle (${existing.cycleId ?? "?"}, phase ${existing.phase}) is recorded in ${file}. ` +
            `Finish it with --resume or retire it with --abandon-cycle.`,
        );
      }
      const startedAt = now().toISOString();
      const cycleId = initial.cycleId ?? `${startedAt.replace(/[-:.TZ]/g, "").slice(0, 14)}-${process.pid}`;
      return commit({ ...initial, cycleId, startedAt }, "begin", { phase: initial.phase, mode: initial.mode });
    },

    /** Merge a patch into the current cycle and persist it. */
    update(patch) {
      if (!current) throw new Error("update: no cycle state loaded");
      const next = mergeState(current, toPlain(patch));
      return commit(next, "update", { phase: next.phase, patch });
    },

    journal,

    acquireLock() {
      if (readOnly || locked) return;
      mkdirSync(dirname(lockFile), { recursive: true });
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const fd = openSync(lockFile, "wx", 0o600);
          writeSync(fd, String(process.pid));
          closeSync(fd);
          locked = true;
          return;
        } catch (e) {
          if (e.code !== "EEXIST") throw e;
          const pid = Number(readFileSync(lockFile, "utf8").trim());
          if (Number.isInteger(pid) && pid > 0 && pid !== process.pid && pidAlive(pid)) {
            throw new StateLockedError(`Another bot process (pid ${pid}) holds ${lockFile}.`);
          }
          unlinkSync(lockFile); // stale lock from a dead process
        }
      }
      throw new StateLockedError(`Could not acquire ${lockFile}.`);
    },

    releaseLock() {
      if (!locked) return;
      try {
        unlinkSync(lockFile);
      } catch {
        // already gone
      }
      locked = false;
    },

    /** Move the state file aside (operator decision: the cycle was resolved by hand). */
    archive(label) {
      if (readOnly) throw new Error("archive: store is read-only");
      if (!existsSync(file)) return null;
      const target = `${file}.${label}-${now().toISOString().replace(/[:.]/g, "-")}`;
      journal("archive", { label, target });
      renameSync(file, target);
      current = null;
      return target;
    },
  };
}
