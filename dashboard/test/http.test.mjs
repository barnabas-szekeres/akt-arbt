import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { COOKIE_NAME, createAuth, TOKEN_HEADER } from "../server/lib/auth.mjs";
import { ConfigError, loadConfig, writeNewToken } from "../server/lib/config.mjs";
import { createDashboardServer } from "../server/server.mjs";
import { initBlock, reportPaths, simulateCycle, watchLine, writeFile } from "./fixtures.mjs";

const TOKEN = "test-token-0123456789-abcdefghij";
const T0 = Date.parse("2026-12-06T10:00:00.000Z");
const tmp = () => mkdtempSync(join(tmpdir(), "arb-dash-http-"));

async function start({ withPage = true } = {}) {
  const dir = tmp();
  const files = reportPaths(dir);
  await simulateCycle(files, { startMs: T0 });
  writeFile(files.log, initBlock(T0 + 3_600_000) + watchLine(T0 + 3_600_500, { premiumPct: -1.5 }));
  const distDir = join(dir, "dist");
  if (withPage) {
    writeFile(join(distDir, "index.html"), "<!doctype html><title>page</title>");
    writeFile(join(distDir, "assets", "app.js"), "console.log('app')");
  }
  const { server } = createDashboardServer({ token: TOKEN, port: 0, host: "127.0.0.1", cookieSecure: false, distDir, files });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    base,
    stop: async () => {
      await new Promise((resolve) => server.close(resolve));
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

const post = (url, body) =>
  fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

test("the API answers only after a login; the page itself carries no data", async () => {
  const ctx = await start();
  try {
    const anon = await fetch(`${ctx.base}/api/summary`);
    assert.equal(anon.status, 401);
    assert.deepEqual(await anon.json(), { error: "unauthorized" });

    const page = await fetch(`${ctx.base}/`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /<title>page/);
    assert.equal((await fetch(`${ctx.base}/some/deep/link`)).status, 200, "unknown paths fall back to the page");
    assert.equal((await fetch(`${ctx.base}/api/nope`)).status, 401, "unknown API paths reveal nothing without a login");

    const wrong = await post(`${ctx.base}/api/login`, { token: "nope" });
    assert.equal(wrong.status, 401);
    assert.equal(wrong.headers.get("set-cookie"), null);

    const ok = await post(`${ctx.base}/api/login`, { token: TOKEN });
    assert.equal(ok.status, 200);
    const cookie = ok.headers.get("set-cookie");
    assert.match(cookie, new RegExp(`^${COOKIE_NAME}=[A-Za-z0-9_-]{43}; Path=/; Max-Age=\\d+; HttpOnly; SameSite=Lax$`));
    assert.ok(!cookie.includes(TOKEN), "the cookie is derived from the token, it is not the token");

    const authed = await fetch(`${ctx.base}/api/summary?range=7d`, { headers: { cookie: cookie.split(";")[0] } });
    assert.equal(authed.status, 200);
    const body = await authed.text();
    const summary = JSON.parse(body);
    assert.equal(summary.range, "7d");
    assert.equal(summary.totals.sales, 1);
    assert.ok(!body.includes(TOKEN));

    const viaHeader = await fetch(`${ctx.base}/api/summary`, { headers: { [TOKEN_HEADER]: TOKEN } });
    assert.equal(viaHeader.status, 200);
    assert.equal((await fetch(`${ctx.base}/api/summary`, { headers: { cookie: `${COOKIE_NAME}=forged` } })).status, 401);
    assert.equal((await fetch(`${ctx.base}/api/nope`, { headers: { [TOKEN_HEADER]: TOKEN } })).status, 404);

    const out = await post(`${ctx.base}/api/logout`, {});
    assert.match(out.headers.get("set-cookie"), /Max-Age=0/);
  } finally {
    await ctx.stop();
  }
});

test("responses carry the protective headers and nothing can be written", async () => {
  const ctx = await start();
  try {
    for (const path of ["/", "/api/summary", "/assets/app.js"]) {
      const res = await fetch(`${ctx.base}${path}`);
      assert.match(res.headers.get("content-security-policy"), /default-src 'none'.*script-src 'self'.*frame-ancestors 'none'/);
      assert.equal(res.headers.get("x-content-type-options"), "nosniff");
      assert.equal(res.headers.get("referrer-policy"), "no-referrer");
      assert.match(res.headers.get("x-robots-tag"), /noindex/);
    }
    assert.equal((await fetch(`${ctx.base}/api/summary`)).headers.get("cache-control"), "no-store");
    assert.match((await fetch(`${ctx.base}/assets/app.js`)).headers.get("cache-control"), /immutable/);

    for (const method of ["PUT", "DELETE", "PATCH", "POST"]) {
      const res = await fetch(`${ctx.base}/api/summary`, { method, headers: { [TOKEN_HEADER]: TOKEN } });
      assert.equal(res.status, 405, method);
    }
    assert.equal((await fetch(`${ctx.base}/api/login`)).status, 405);
    const head = await fetch(`${ctx.base}/api/summary`, { method: "HEAD", headers: { [TOKEN_HEADER]: TOKEN } });
    assert.equal(head.status, 200);
    assert.equal(await head.text(), "");

    const huge = await post(`${ctx.base}/api/login`, { token: "x".repeat(10_000) }).catch(() => ({ status: 401 }));
    assert.equal(huge.status, 401, "an oversized login body is refused");
    assert.equal((await fetch(`${ctx.base}/..%2f..%2fetc%2fpasswd`)).status, 200, "odd paths only ever get the page");
  } finally {
    await ctx.stop();
  }
});

test("without a built page the server says how to build it", async () => {
  const ctx = await start({ withPage: false });
  try {
    const res = await fetch(`${ctx.base}/`);
    assert.equal(res.status, 503);
    assert.match(await res.text(), /pnpm build/);
    assert.equal((await fetch(`${ctx.base}/api/summary`, { headers: { [TOKEN_HEADER]: TOKEN } })).status, 200);
  } finally {
    await ctx.stop();
  }
});

test("auth: repeated wrong tokens lock the form, then it opens again", () => {
  let nowMs = 1_000_000;
  const auth = createAuth({ token: TOKEN, now: () => nowMs, maxFailures: 3, windowMs: 60_000 });
  for (let i = 0; i < 3; i++) assert.deepEqual(auth.login(`wrong-${i}`), { ok: false, limited: false });
  const locked = auth.login(TOKEN);
  assert.equal(locked.ok, false);
  assert.equal(locked.limited, true);
  assert.equal(locked.retryAfterSec, 60);
  nowMs += 61_000;
  assert.deepEqual(auth.login(TOKEN), { ok: true });
  assert.equal(auth.login(undefined).ok, false);
  assert.equal(auth.login("").ok, false);
  assert.equal(auth.isAuthorized({ headers: {} }), false);
  assert.equal(auth.isAuthorized({ headers: { cookie: `other=1; ${COOKIE_NAME}=` } }), false);
  assert.match(auth.sessionCookie({ secure: true }), /; Secure$/);
});

test("config: only the dashboard's own names are read from its .env; the token must be long", () => {
  const dir = tmp();
  const envFile = join(dir, ".env");
  writeFileSync(envFile, "JUP_API_KEY=should-not-be-read\nDASHBOARD_PORT=9000\nARB_REPORTS_DIR=/srv/bot/reports\n");
  assert.throws(() => loadConfig({ env: {}, envFile }), ConfigError);
  assert.throws(() => loadConfig({ env: { DASHBOARD_TOKEN: "short" }, envFile }), /too short/);

  const cfg = loadConfig({ env: { DASHBOARD_TOKEN: TOKEN }, envFile });
  assert.equal(cfg.port, 9000);
  assert.equal(cfg.host, "127.0.0.1", "local-only unless told otherwise");
  assert.equal(cfg.files.log, "/srv/bot/reports/arb_bot_live.log");
  assert.equal(cfg.files.journal, "/srv/bot/reports/data/arb_state.journal.jsonl");
  assert.equal(cfg.files.stop, "/srv/bot/reports/data/STOP");
  assert.ok(!JSON.stringify(cfg).includes("should-not-be-read"));
  assert.equal(loadConfig({ env: { DASHBOARD_TOKEN: TOKEN, DASHBOARD_PORT: "8080" }, envFile }).port, 8080, "real environment wins");
  assert.throws(() => loadConfig({ env: { DASHBOARD_TOKEN: TOKEN, DASHBOARD_PORT: "99999" }, envFile }), /DASHBOARD_PORT/);

  const token = writeNewToken(envFile);
  assert.ok(token.length >= 43);
  assert.equal(statSync(envFile).mode & 0o777, 0o600);
  const again = loadConfig({ env: {}, envFile });
  assert.equal(again.token, token);
  assert.equal(again.port, 9000, "other lines of the file are kept");
  rmSync(dir, { recursive: true, force: true });
});
