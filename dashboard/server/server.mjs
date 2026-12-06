#!/usr/bin/env node
// Read-only dashboard for the Sink arbitrage bot.
//
//   node server/server.mjs --new-token    create dashboard/.env with a random login token
//   node server/server.mjs                serve the built page (dist/) and the JSON API
//
// It reads the bot's log, journal, state and signal files and nothing else: no key files,
// no bot .env, no network calls. Every data endpoint needs the login token.

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { createAuth } from "./lib/auth.mjs";
import { ConfigError, loadConfig, OWN_ENV_FILE, writeNewToken } from "./lib/config.mjs";
import { createDashboardData } from "./lib/summary.mjs";

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
};

const SECURITY_HEADERS = {
  // The chart library sets inline styles; scripts are limited to our own files.
  "content-security-policy":
    "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; " +
    "font-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  "x-robots-tag": "noindex, nofollow",
};

const MAX_BODY_BYTES = 4096;
const SUMMARY_CACHE_MS = 1000;

/** Load dist/ into memory once: path -> { body, gzip, type, immutable }. */
function loadStatic(distDir) {
  const files = new Map();
  if (!existsSync(distDir)) return files;
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      if (statSync(full).isDirectory()) {
        walk(full);
        continue;
      }
      const url = `/${relative(distDir, full).split(sep).join("/")}`;
      const body = readFileSync(full);
      const type = TYPES[extname(name).toLowerCase()] ?? "application/octet-stream";
      const compressible = /^(text\/|application\/json|image\/svg)/.test(type);
      files.set(url, { body, gzip: compressible ? gzipSync(body) : null, type, immutable: url.startsWith("/assets/") });
    }
  };
  walk(distDir);
  return files;
}

function readJsonBody(req) {
  return new Promise((resolve) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        resolve(null);
        req.destroy();
      } else chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        resolve(null);
      }
    });
    req.on("error", () => resolve(null));
  });
}

export function createDashboardServer(config, { now = Date.now } = {}) {
  const auth = createAuth({ token: config.token, now });
  const data = createDashboardData({ files: config.files, now });
  const staticFiles = loadStatic(config.distDir);
  let cache = { atMs: -Infinity, byRange: new Map() };

  function send(res, status, headers, body = "") {
    res.writeHead(status, { ...SECURITY_HEADERS, "cache-control": "no-store", ...headers });
    res.end(res.req.method === "HEAD" ? undefined : body);
  }
  const sendJson = (res, status, value, headers = {}) =>
    send(res, status, { "content-type": TYPES[".json"], ...headers }, JSON.stringify(value));

  function summaryFor(range) {
    if (now() - cache.atMs > SUMMARY_CACHE_MS) {
      data.refresh();
      cache = { atMs: now(), byRange: new Map() };
    }
    if (!cache.byRange.has(range)) cache.byRange.set(range, JSON.stringify(data.summary(range)));
    return cache.byRange.get(range);
  }

  function serveStatic(req, res, pathname) {
    const file = staticFiles.get(pathname) ?? staticFiles.get("/index.html");
    if (!file) {
      return send(res, 503, { "content-type": TYPES[".txt"] }, "The page is not built yet. Run: pnpm install && pnpm build\n");
    }
    const gzip = file.gzip && /\bgzip\b/.test(String(req.headers["accept-encoding"] ?? ""));
    send(
      res,
      200,
      {
        "content-type": file.type,
        "cache-control": file.immutable ? "public, max-age=31536000, immutable" : "no-store",
        vary: "accept-encoding",
        ...(gzip ? { "content-encoding": "gzip" } : {}),
      },
      gzip ? file.gzip : file.body,
    );
  }

  async function handle(req, res) {
    const url = new URL(req.url, "http://dashboard.local");
    const path = url.pathname;
    const secure = config.cookieSecure || req.headers["x-forwarded-proto"] === "https";

    if (path === "/api/login") {
      if (req.method !== "POST") return sendJson(res, 405, { error: "method_not_allowed" }, { allow: "POST" });
      const body = await readJsonBody(req);
      const result = auth.login(body?.token);
      if (result.ok) return sendJson(res, 200, { ok: true }, { "set-cookie": auth.sessionCookie({ secure }) });
      if (result.limited) return sendJson(res, 429, { error: "too_many_attempts" }, { "retry-after": String(result.retryAfterSec) });
      return sendJson(res, 401, { error: "wrong_token" });
    }
    if (path === "/api/logout") {
      if (req.method !== "POST") return sendJson(res, 405, { error: "method_not_allowed" }, { allow: "POST" });
      return sendJson(res, 200, { ok: true }, { "set-cookie": auth.clearCookie({ secure }) });
    }

    if (req.method !== "GET" && req.method !== "HEAD") {
      return sendJson(res, 405, { error: "method_not_allowed" }, { allow: "GET, HEAD" });
    }

    if (path.startsWith("/api/")) {
      if (!auth.isAuthorized(req)) return sendJson(res, 401, { error: "unauthorized" });
      if (path === "/api/summary") {
        return send(res, 200, { "content-type": TYPES[".json"] }, summaryFor(url.searchParams.get("range") ?? "all"));
      }
      return sendJson(res, 404, { error: "not_found" });
    }

    // The page itself holds no data: it only becomes useful after the login above.
    serveStatic(req, res, path);
  }

  const server = createServer((req, res) => {
    handle(req, res).catch((e) => {
      console.error(`${new Date().toISOString()} request failed: ${e.message}`);
      if (!res.headersSent) sendJson(res, 500, { error: "internal_error" });
      else res.end();
    });
  });
  server.requestTimeout = 15_000;
  server.headersTimeout = 10_000;
  return { server, builtPage: staticFiles.has("/index.html") };
}

function main() {
  if (process.argv.includes("--new-token")) {
    const token = writeNewToken();
    console.log(`New login token written to ${OWN_ENV_FILE} (mode 600):\n\n  ${token}\n\nRestart the dashboard to use it.`);
    return;
  }
  let config;
  try {
    config = loadConfig();
  } catch (e) {
    if (!(e instanceof ConfigError)) throw e;
    console.error(`Dashboard not started: ${e.message}`);
    process.exit(64);
  }
  const { server, builtPage } = createDashboardServer(config);
  server.on("error", (e) => {
    const hint = e.code === "EACCES" ? " (ports below 1024 need root; use a higher port)" : "";
    console.error(`Dashboard not started: ${e.message}${hint}`);
    process.exit(1);
  });
  server.listen(config.port, config.host, () => {
    const loopback = ["127.0.0.1", "::1", "localhost"].includes(config.host);
    console.log(`Dashboard listening on http://${config.host.includes(":") ? `[${config.host}]` : config.host}:${config.port}`);
    console.log(`Reading: ${config.files.log}`);
    console.log(`         ${config.files.journal}`);
    if (!builtPage) console.log("The page is not built yet: run `pnpm install && pnpm build`, then restart.");
    if (!loopback) console.log("Listening on a non-local address: put it behind HTTPS, the login token travels in the request.");
  });
  for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => server.close(() => process.exit(0)));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
