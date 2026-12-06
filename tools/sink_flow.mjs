#!/usr/bin/env node
// Sink transfer flow analysis: pages backwards through Minted transfer history,
// aggregates daily volume, sender concentration and amount distribution.
// Usage: node sink_flow.mjs [--pages 4] [--limit 500]
import { setting } from "./env.mjs"; // first: loads .env
import { Comet38Client, HttpClient } from "@cosmjs/tendermint-rpc";
import { QueryClient } from "@cosmjs/stargate";
import {
  QueryTransfersRequest,
  QueryTransfersResponse,
  Sink_Status,
} from "@akashnetwork/chain-sdk/private-types/akash.v1";

const args = process.argv.slice(2);
const arg = (n, d) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : d; };
const PAGES = Number(arg("--pages", "4"));
const LIMIT = Number(arg("--limit", "500"));
const RPC = arg("--rpc", setting("AKASH_RPC"));

const comet = Comet38Client.create(new HttpClient(RPC, 15000));
const query = new QueryClient(comet);
const status = await comet.status();
const info = await comet.abciInfo();
const height = Math.min(status.syncInfo.latestBlockHeight, info.lastBlockHeight ?? 0);

let nextKey;
const all = [];
for (let p = 0; p < PAGES; p++) {
  const reply = await query.queryAbci(
    "/akash.sink.v1.Query/Transfers",
    QueryTransfersRequest.encode(
      QueryTransfersRequest.fromPartial({
        pagination: { limit: BigInt(LIMIT), reverse: true, key: nextKey },
      }),
    ).finish(),
    height,
  );
  const page = QueryTransfersResponse.decode(reply.value);
  all.push(...page.transfers);
  nextKey = page.pagination.nextKey;
  if (!nextKey?.length) break;
  process.stderr.write(`page ${p + 1}: +${page.transfers.length} (total ${all.length})\n`);
}

// gather block times for deposit heights (unique, chunked)
const heights = [...new Set(all.map(t => Number(t.id.height)))].sort((a, b) => a - b);
const timeByHeight = new Map();
for (const h of heights) {
  try {
    const b = await comet.block(h);
    timeByHeight.set(h, Math.floor(b.block.header.time.getTime() / 1000));
  } catch { timeByHeight.set(h, null); }
}

const dayOf = ts => (ts == null ? "unknown" : new Date(ts * 1000).toISOString().slice(0, 10));
const stat = { totalCount: 0, totalUakt: 0n, mintedCount: 0, mintedUakt: 0n, byStatus: {}, byDay: {}, bySender: {}, amounts: [] };

for (const t of all) {
  const amount = BigInt(t.data?.amount?.amount ?? "0");
  const sender = t.id.owner;
  const ts = timeByHeight.get(Number(t.id.height)) ?? null;
  const day = dayOf(ts);
  stat.totalCount++;
  stat.totalUakt += amount;
  const st = t.status ?? -1;
  stat.byStatus[st] = (stat.byStatus[st] ?? 0) + 1;
  if (st === Sink_Status.STATUS_MINTED) {
    stat.mintedCount++;
    stat.mintedUakt += amount;
    stat.byDay[day] ??= { count: 0, uakt: 0n, senders: new Set() };
    stat.byDay[day].count++;
    stat.byDay[day].uakt += amount;
    stat.byDay[day].senders.add(sender);
  }
  stat.bySender[sender] ??= { count: 0, uakt: 0n };
  stat.bySender[sender].count++;
  stat.bySender[sender].uakt += amount;
  stat.amounts.push(Number(amount));
}

const fmtAkt = u => (Number(u) / 1e6).toLocaleString("en-US", { maximumFractionDigits: 2 });
const days = Object.entries(stat.byDay).sort(([a], [b]) => (a < b ? -1 : 1));
const senders = Object.entries(stat.bySender).sort((a, b) => (b[1].uakt > a[1].uakt ? 1 : -1)).slice(0, 10);
stat.amounts.sort((a, b) => a - b);
const pct = q => stat.amounts[Math.min(stat.amounts.length - 1, Math.floor(q * stat.amounts.length))] ?? 0;

console.log(JSON.stringify({
  height,
  sampled: { count: stat.totalCount, uakt: stat.totalUakt.toString(), oldestHeight: heights[0], newestHeight: heights.at(-1) },
  statusCounts: stat.byStatus,
  dailyMinted: days.map(([day, v]) => ({ day, count: v.count, akt: fmtAkt(v.uakt), uniqueSenders: v.senders.size })),
  senderConcentration: senders.map(([s, v]) => ({ sender: s, count: v.count, akt: fmtAkt(v.uakt) })),
  uniqueSenders: Object.keys(stat.bySender).length,
  amountStatsAkt: {
    min: pct(0) / 1e6, p25: pct(0.25) / 1e6, median: pct(0.5) / 1e6, p75: pct(0.75) / 1e6,
    p90: pct(0.9) / 1e6, p99: pct(0.99) / 1e6, max: pct(1) / 1e6,
  },
}, null, 2));
comet.disconnect();
