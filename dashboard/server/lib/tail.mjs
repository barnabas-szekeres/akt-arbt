// Incremental line reader. Each poll() hands over only the complete lines appended since the
// previous poll, so a log that grows for weeks is parsed once, not on every page refresh.

import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";

const MAX_PARTIAL_CHARS = 1 << 20;

export function createTail(file, { onLine, onReset = () => {}, chunkBytes = 1 << 20 }) {
  let ino = null;
  let offset = 0;
  let partial = "";
  let decoder = new StringDecoder("utf8");

  function reset() {
    ino = null;
    offset = 0;
    partial = "";
    decoder = new StringDecoder("utf8");
    onReset();
  }

  /** Returns { exists, size, mtimeMs }. A replaced or truncated file is read again from the start. */
  function poll() {
    let fd;
    try {
      fd = openSync(file, "r");
    } catch (e) {
      if (e.code !== "ENOENT") throw e;
      if (ino !== null) reset();
      return { exists: false, size: 0, mtimeMs: null };
    }
    try {
      const st = fstatSync(fd);
      if (ino !== null && (st.ino !== ino || st.size < offset)) reset();
      ino = st.ino;
      const buf = Buffer.allocUnsafe(chunkBytes);
      while (offset < st.size) {
        const n = readSync(fd, buf, 0, Math.min(chunkBytes, st.size - offset), offset);
        if (n <= 0) break;
        offset += n;
        const lines = (partial + decoder.write(buf.subarray(0, n))).split("\n");
        partial = lines.pop();
        if (partial.length > MAX_PARTIAL_CHARS) partial = "";
        for (const line of lines) onLine(line.endsWith("\r") ? line.slice(0, -1) : line);
      }
      return { exists: true, size: st.size, mtimeMs: st.mtimeMs };
    } finally {
      closeSync(fd);
    }
  }

  return { poll };
}
