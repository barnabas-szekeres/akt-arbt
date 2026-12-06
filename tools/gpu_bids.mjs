#!/usr/bin/env node
// Live GPU bid scan: for open GPU orders, fetch current provider bids and
// compute implied USD/GPU/hour. This shows what a tenant would actually pay
// if they deployed right now.
// Usage: node gpu_bids.mjs [--orders 80] [--top 30]
import { setting } from "./env.mjs"; // first: loads .env
import { execFileSync } from "node:child_process";

const BIN = process.env.PROVIDER_SERVICES_BIN || `${process.env.HOME}/.local/bin/provider-services`;
const NODE = setting("AKASH_RPC");
const CHAIN = setting("AKASH_CHAIN_ID");
const args = process.argv.slice(2);
const arg = (n, d) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : d; };
const ORDERS = Number(arg("--orders", "80"));
const TOP = Number(arg("--top", "30"));
const BLOCKS_PER_HOUR = 600;

function q(cmd, limit) {
  const a = ["query", ...cmd, "--node", NODE, "--chain-id", CHAIN, "-o", "json"];
  if (limit) a.push("--limit", String(limit));
  return JSON.parse(execFileSync(BIN, a, { maxBuffer: 64 * 1024 * 1024 }).toString());
}

const gpuOf = spec => {
  const out = [];
  for (const res of spec?.resources ?? []) {
    const r2 = res.resource ?? res;
    const units = Number(r2.gpu?.units?.val ?? r2.gpu?.units ?? 0);
    if (units > 0) {
      const attrs = r2.gpu.attributes ?? [];
      const model = attrs.find(a => a.key.startsWith("model/") && a.key !== "model/*")?.key?.replace("vendor/nvidia/", "") ?? "wildcard";
      out.push({ units, model });
    }
  }
  return out;
};

const ordersResp = q(["market", "order", "list", "--state", "open"], ORDERS);
const orders = (ordersResp.orders ?? []).filter(o => gpuOf(o.spec).length > 0);
console.error(`open orders fetched: ${ordersResp.orders?.length ?? 0}, GPU orders: ${orders.length}`);

const rows = [];
for (const o of orders) {
  const id = o.id;
  let bids = [];
  try {
    const b = q(["market", "bid", "list", "--state", "open", "--dseq", id.dseq, "--gseq", id.gseq, "--oseq", id.oseq, "--limit", "50"]);
    bids = b.bids ?? [];
  } catch { continue; }
  const gpus = gpuOf(o.spec);
  const units = gpus.reduce((a, g) => a + g.units, 0);
  for (const bi of bids) {
    const price = Number(bi.bid?.price?.amount ?? 0) / 1e6; // per block
    const usdPerHour = price * BLOCKS_PER_HOUR;
    rows.push({
      owner: id.owner, dseq: id.dseq, provider: bi.bid?.id?.provider,
      gpus: gpus.map(g => `${g.units}x ${g.model}`).join("+"),
      bidUsdPerHour: +usdPerHour.toFixed(4),
      bidUsdPerGpuHour: +(usdPerHour / units).toFixed(4),
      state: bi.bid?.state,
      orderMaxPrice: o.spec?.resources?.[0]?.price ? Number(o.spec.resources[0].price.amount) / 1e6 * BLOCKS_PER_HOUR : null,
    });
  }
}

rows.sort((a, b) => a.bidUsdPerGpuHour - b.bidUsdPerGpuHour);
const sane = rows.filter(r => r.bidUsdPerGpuHour > 0.005);
console.log(JSON.stringify({
  scannedOrders: orders.length,
  totalOpenBids: rows.length,
  cheapestBids: sane.slice(0, TOP),
}, null, 2));
