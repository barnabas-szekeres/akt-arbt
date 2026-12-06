import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { evaluateEntry } from "../../tools/arb_math.mjs";
import { describeEvaluation } from "../../tools/watch.mjs";
import { createBotLog, createMinuteSeries, redact } from "../server/lib/botlog.mjs";
import { createSignals } from "../server/lib/signals.mjs";
import { createDashboardData } from "../server/lib/summary.mjs";
import { createTail } from "../server/lib/tail.mjs";
import { initBlock, logLine, reportPaths, SETTINGS, SIGNALS_HEADER, signalRows, simulateCycle, watchLine, writeFile } from "./fixtures.mjs";

const T0 = Date.parse("2026-12-06T10:00:00.000Z");
const tmp = () => mkdtempSync(join(tmpdir(), "arb-dash-"));
const feed = (target, text) => text.split("\n").forEach((line) => target.onLine(line));

test("tail: hands over complete lines once, survives partial writes, truncation and replacement", () => {
  const dir = tmp();
  const file = join(dir, "a.log");
  const seen = [];
  let resets = 0;
  const tail = createTail(file, { onLine: (l) => seen.push(l), onReset: () => (resets += 1), chunkBytes: 7 });

  assert.equal(tail.poll().exists, false);
  writeFileSync(file, "one\ntwo\nthr");
  tail.poll();
  assert.deepEqual(seen, ["one", "two"], "the unfinished line waits");
  appendFileSync(file, "ee\nárvíztűrő\n");
  tail.poll();
  assert.deepEqual(seen, ["one", "two", "three", "árvíztűrő"], "multi-byte text split across chunks is intact");
  tail.poll();
  assert.equal(seen.length, 4, "nothing is read twice");

  writeFileSync(file, "new\n"); // truncated and rewritten
  tail.poll();
  assert.equal(resets, 1);
  assert.equal(seen.at(-1), "new");

  writeFileSync(join(dir, "b.log"), "replaced file with more bytes\n");
  renameSync(join(dir, "b.log"), file); // rotated: another inode
  tail.poll();
  assert.equal(resets, 2);
  assert.equal(seen.at(-1), "replaced file with more bytes");
  rmSync(dir, { recursive: true, force: true });
});

test("bot log: the parser reads the line the bot's own formatter produces", () => {
  const asks = [
    { priceMicro: 400_300n, sizeUakt: 400_000_000n },
    { priceMicro: 400_500n, sizeUakt: 900_000_000n },
  ];
  for (const outMicro of [394_822_218n, 420_000_000n]) {
    const ev = evaluateEntry({
      asks,
      buyUakt: 1_000_040_000n,
      takerFeePpm: 5000n,
      outMicro,
      fixedCostsMicro: 150_000n,
      minProfitMicro: 3_000_000n,
      cushionBps: 100n,
      minPremiumBps: 0n,
      maxNotionalMicro: 450_000_000n,
    });
    const blockers = ev.ok ? [] : [ev.reason];
    const log = createBotLog();
    log.onLine(logLine(T0, "DRY-RUN", "WATCH", describeEvaluation(ev, { outMicro }, blockers)).trimEnd());
    const w = log.snapshot().latestWatch;
    assert.ok(w, "routine evaluation recognised");
    assert.equal(w.ok, ev.ok);
    assert.equal(w.limitPrice, 0.4005);
    assert.equal(w.levels, 2);
    assert.equal(w.costUsd, Number(ev.worstCostMicro) / 1e6);
    assert.equal(w.outUsd, Number(outMicro) / 1e6);
    assert.equal(w.netAfterCushionUsd, Number(ev.worstNetMicro) / 1e6);
    assert.equal(w.premiumPct, Number(ev.premiumBps) / 100);
    assert.deepEqual(w.blockers, blockers);
    assert.equal(log.snapshot().events.length, 0, "routine lines are not events");
  }
});

test("bot log: settings block, mode, events; addresses and file paths are not taken over", () => {
  const log = createBotLog();
  feed(log, initBlock(T0) + watchLine(T0 + 15_000, { premiumPct: -1.9 }) + logLine(T0 + 20_000, "DRY-RUN", "SHADOW", "SIGNAL: would buy"));
  const snap = log.snapshot();
  assert.equal(snap.lastTag, "DRY-RUN");
  assert.equal(snap.settings.minNetUsd, "3.00");
  assert.equal(snap.settings.cushionBps, "100");
  assert.equal(snap.settings.akashAddress, undefined);
  assert.equal(snap.settings.stopFile, undefined);
  assert.deepEqual(snap.events.map((e) => e.step), ["INIT", "SHADOW"]);
  assert.equal(snap.lastLineAtMs, T0 + 20_000);
});

test("redact: keys in URLs, tokens, JWTs and PEM blocks never survive", () => {
  const jwt = "eyJhbGciOiJFUzI1NiJ9.eyJzdWIiOiJvcmdhbml6YXRpb25zIn0.c2lnbmF0dXJlLWJ5dGVz";
  const cases = [
    ["request to https://mainnet.helius-rpc.com/?api-key=SECRETKEY123 failed", "SECRETKEY123"],
    ["POST https://rpc.example.com/v2/SECRETPATHTOKEN returned 429", "SECRETPATHTOKEN"],
    ["https://user:hunter2@node.example.com:8899/x", "hunter2"],
    [`Authorization: Bearer ${jwt}`, jwt],
    [`got ${jwt} back`, jwt],
    ["x-api-key: abcdef0123456789", "abcdef0123456789"],
    ['{"token":"abc123secret"}', "abc123secret"],
    ["-----BEGIN EC PRIVATE KEY-----\nMHcCAQEEIBsecret\n-----END EC PRIVATE KEY-----", "MHcCAQEEIBsecret"],
    ["mnemonic: abandon abandon ability", "abandon"],
    ["Insufficient funds, password=hunter2;", "hunter2"],
  ];
  for (const [input, secret] of cases) {
    const out = redact(input);
    assert.ok(!out.includes(secret), `${JSON.stringify(input)} -> ${JSON.stringify(out)}`);
  }
  assert.equal(redact("request to https://rpc.akashnet.net:443/status failed"), "request to https://rpc.akashnet.net:443 failed");
  const kept = "Swap confirmed: received 396.431131 USDC (4MaJDacb3m4Uemwz6nB6877L).";
  assert.equal(redact(kept), kept, "amounts and transaction ids stay readable");
  assert.equal(redact("token account not found"), "token account not found", "ordinary words are left alone");
  assert.equal(
    redact("Returning 396.43 USDC to 9WM1yLPu6rj5TRkHChyWrUmpt4ZYazs17rqd289a9q8g from akash16le30qkuxetmv3v4sax48yl5qts95qvm6k3sk0"),
    "Returning 396.43 USDC to 9WM1yLPu…9q8g from akash16l…3sk0",
    "wallet addresses are shortened",
  );
  const sig = "4MaJDacb3m4Uemwz6nB6877LkQ2v9Tq1xZ7yHc5sWd8fGh3jKmNpRtUvXyAaBbCcDdEeFfGgHhJjKkLmNnPpQqRr";
  assert.equal(redact(`Swap confirmed (${sig})`), `Swap confirmed (${sig})`, "a transaction signature is not an address");
});

test("minute series: buckets keep the mean and the extremes, gaps stay gaps", () => {
  const s = createMinuteSeries();
  for (let i = 0; i < 120; i++) s.add(T0 + i * 15_000, i < 60 ? -2 : 1); // 30 minutes, four samples a minute
  s.add(T0 + 16 * 60_000 + 1000, 9); // one spike
  s.add(T0 + 5 * 3_600_000, 0.5); // after a long silence

  const all = s.range(null, T0 + 6 * 3_600_000, 400);
  assert.equal(all.bucketMs, 60_000);
  assert.equal(all.points.length, 31, "empty minutes produce no points");
  assert.deepEqual(all.peak, { t: T0 + 16 * 60_000, value: 9 });
  const spike = all.points.find((p) => p.t === T0 + 16 * 60_000);
  assert.equal(spike.max, 9);
  assert.equal(spike.min, 1);
  assert.equal(spike.mean, 2.6);

  const coarse = s.range(null, T0 + 6 * 3_600_000, 12);
  assert.equal(coarse.bucketMs, 1_800_000);
  assert.equal(coarse.points.length, 2);
  assert.equal(coarse.points[0].max, 9, "a spike is still visible in a coarse bucket");

  const late = s.range(T0 + 4 * 3_600_000, T0 + 6 * 3_600_000);
  assert.equal(late.points.length, 1);
  assert.equal(late.peak.value, 0.5);
});

test("signals: follow-up rows attach to their signal", () => {
  const sig = createSignals();
  feed(sig, `${SIGNALS_HEADER}\n${signalRows(T0, { premiumPct: 2.4, laterPremiumPct: 0.4 })}${signalRows(T0 + 600_000, { premiumPct: 2.1 })}`);
  const list = sig.list();
  assert.equal(list.length, 2);
  assert.equal(list[0].premiumPct, 2.4);
  assert.equal(list[0].followUp.delaySec, 144);
  assert.equal(list[0].followUp.gateOpen, false);
  assert.ok(Math.abs(list[0].followUp.netUsd - 1.61) < 1e-9);
  assert.equal(list[1].followUp, null);
});

test("summary: a finished cycle counts as one sale with the bot's own net", async () => {
  const dir = tmp();
  const files = reportPaths(dir);
  const { state } = await simulateCycle(files, { startMs: T0 });
  assert.equal(state.phase, "DONE");

  const data = createDashboardData({ files, now: () => T0 + 3_600_000 });
  data.refresh();
  const s = data.summary("all");

  assert.equal(s.totals.sales, 1);
  assert.equal(s.totals.cyclesDone, 1);
  assert.equal(s.totals.realizedUsd, Number(state.netMicro) / 1e6);
  assert.equal(s.totals.soldUsd, Number(state.swap.outMicro) / 1e6);
  assert.equal(s.totals.soldAkt, 1000);
  assert.equal(s.cycle, null, "no cycle is in flight");
  const c = s.cycles[0];
  assert.equal(c.phase, "DONE");
  assert.equal(c.costUsd, Number(state.costMicro) / 1e6);
  assert.equal(c.netUsd, s.totals.realizedUsd);
  assert.equal(c.swapTx, state.swap.signature);
  assert.equal(c.depositTx, state.deposit.txHash);
  assert.equal(c.returned, true);
  assert.ok(c.withdrawSec >= 120 && c.withdrawSec < 126, `withdrawal took ${c.withdrawSec}s`);
  assert.ok(c.bridgeSec >= 134 && c.bridgeSec < 150, `bridge took ${c.bridgeSec}s`);
  assert.equal(s.bot.mode, "live");
  assert.ok(s.events.some((e) => e.step === "SWAP"));

  // Nothing that can move money leaves the server.
  const body = JSON.stringify(s);
  const journal = readFileSync(files.journal, "utf8");
  const signedTxs = [...journal.matchAll(/"(?:txBytesB64|rawTxB64)":"([^"]+)"/g)].map((m) => m[1]);
  assert.ok(signedTxs.length >= 3, "the journal does hold signed transactions");
  for (const tx of signedTxs) assert.ok(!body.includes(tx), "signed transaction bytes are not exposed");
  for (const word of ["txBytesB64", "rawTxB64", "cid-1", state.withdraw.idem, state.returnUsdcTo]) {
    assert.ok(!body.includes(word), `${word} is not exposed`);
  }
  rmSync(dir, { recursive: true, force: true });
});

test("summary: a halted cycle is reported with its reason and where it stopped", async () => {
  const dir = tmp();
  const files = reportPaths(dir);
  await simulateCycle(files, { startMs: T0 });
  const { halted, w } = await simulateCycle(files, {
    startMs: T0 + 7_200_000,
    world: { sendRejects: "HTTP 402 two_factor_required at https://api.coinbase.com/v2/accounts/abc?token=SECRET" },
  });
  assert.equal(halted, true);

  const data = createDashboardData({ files, now: () => w.nowMs + 30_000 });
  data.refresh();
  const s = data.summary("all");
  assert.equal(s.bot.status, "halted");
  assert.equal(s.cycle.phase, "HALTED_NEEDS_OPERATOR");
  assert.equal(s.cycle.haltedFrom, "WITHDRAW_SUBMITTED");
  assert.match(s.cycle.haltReason, /two_factor_required/);
  assert.ok(!JSON.stringify(s).includes("SECRET"), "the halt reason is redacted too");
  assert.equal(s.cycle.costUsd, 385.582598, "the money already spent is shown");
  assert.equal(s.totals.sales, 1);
  assert.equal(s.totals.cyclesStarted, 2);

  const day = createDashboardData({ files, now: () => T0 + 3 * 86_400_000 });
  day.refresh();
  assert.equal(day.summary("24h").totals.cyclesStarted, 0, "the period filter scopes the totals");
  assert.equal(day.summary("7d").totals.cyclesStarted, 2);
  assert.equal(day.summary("nonsense").range, "all");
  rmSync(dir, { recursive: true, force: true });
});

test("summary: watching bot, distance from a signal, stale log, stop file", () => {
  const dir = tmp();
  const files = reportPaths(dir);
  let text = initBlock(T0);
  for (let i = 0; i < 40; i++) text += watchLine(T0 + 1000 + i * 15_000, { costUsd: 402.668601, premiumPct: -1.9486 });
  writeFile(files.log, text);
  const lastMs = T0 + 1000 + 39 * 15_000;

  let nowMs = lastMs + 5000;
  const data = createDashboardData({ files, now: () => nowMs });
  data.refresh();
  let s = data.summary("24h");
  assert.equal(s.bot.status, "watching");
  assert.equal(s.bot.mode, "shadow");
  assert.equal(s.bot.settings.takerFeePct, SETTINGS.takerFeePct);
  assert.equal(s.market.premiumPct, -1.94);
  assert.equal(s.market.signalPremiumPct, 1.76, "(1 + 3/402.67) / 0.99 - 1");
  assert.equal(s.market.gapPct, 3.7);
  assert.equal(s.market.gapUsd, 14.79);
  assert.equal(s.series.source, "bot");
  assert.equal(s.series.bucketSec, 300, "a day is drawn in five-minute steps");
  assert.equal(s.series.points.length, 2);
  assert.equal(s.totals.sales, 0);
  assert.equal(s.totals.realizedUsd, 0);

  writeFile(files.stop, "");
  data.refresh();
  assert.equal(data.summary("24h").bot.status, "stop_requested");

  nowMs = lastMs + 10 * 60_000;
  data.refresh();
  s = data.summary("24h");
  assert.equal(s.bot.status, "not_running");
  assert.equal(s.bot.logAgeSec, 600);
  rmSync(dir, { recursive: true, force: true });
});

test("summary: with no files at all it still answers", () => {
  const dir = tmp();
  const data = createDashboardData({ files: reportPaths(dir), now: () => T0 });
  data.refresh();
  const s = data.summary("all");
  assert.equal(s.bot.status, "no_log");
  assert.equal(s.market, null);
  assert.equal(s.series.source, null);
  assert.deepEqual(s.sources, { log: false, journal: false, signals: false, state: false, priceLog: false });
  rmSync(dir, { recursive: true, force: true });
});
