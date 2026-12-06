#!/usr/bin/env node
// GPU lease market scan: joins active leases with their order group specs and
// computes USD/hour per GPU. Flags leases whose implied GPU price is far below
// the market reference (suspicious provider pricing).
// Usage: node gpu_market.mjs [--leases 500] [--orders 500]
import { setting } from "./env.mjs"; // first: loads .env
import { execFileSync } from "node:child_process";

const PATH_BIN = process.env.PROVIDER_SERVICES_BIN || `${process.env.HOME}/.local/bin/provider-services`;
const NODE = setting("AKASH_RPC");
const CHAIN = setting("AKASH_CHAIN_ID");
const args = process.argv.slice(2);
const arg = (n, d) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : d; };
const LEASES = Number(arg("--leases", "500"));
const ORDERS = Number(arg("--orders", "500"));
const BLOCKS_PER_HOUR = 600; // ~6s blocks
const UACT = 1e6;

function q(cmd, limit) {
  const stdout = execFileSync(PATH_BIN, ["query", ...cmd, "--node", NODE, "--chain-id", CHAIN, "--limit", String(limit), "-o", "json"], { maxBuffer: 64 * 1024 * 1024 });
  return JSON.parse(stdout.toString());
}

console.error("fetching active leases...");
const leasesResp = q(["market", "lease", "list", "--state", "active"], LEASES);
const leases = leasesResp.leases ?? [];
console.error(`leases: ${leases.length}`);

console.error("fetching open orders...");
const ordersResp = q(["market", "order", "list", "--state", "open"], ORDERS);
const orders = ordersResp.orders ?? [];
console.error(`open orders: ${orders.length}`);

// Also fetch closed orders for lease joins? Leases can outlive open orders; use matched orders if available.
console.error("fetching active orders...");
let matched = [];
try {
  const m = q(["market", "order", "list", "--state", "active"], ORDERS);
  matched = m.orders ?? [];
} catch (e) { console.error("active order fetch failed:", String(e).slice(0, 120)); }
console.error(`matched orders: ${matched.length}`);

const allOrders = [...orders, ...matched];
const key = id => `${id.owner}/${id.dseq}/${id.gseq}/${id.oseq}`;
const orderBy = new Map();
for (const o of allOrders) {
  const id = o.order?.id ?? o.id;
  if (id) orderBy.set(key(id), o.order ?? o);
}

const gpuOf = spec => {
  const out = [];
  for (const res of spec?.resources ?? []) {
    const r2 = res.resource ?? res;
    const units = Number(r2.gpu?.units?.val ?? r2.gpu?.units ?? 0);
    if (units > 0) {
      const attrs = r2.gpu.attributes ?? [];
      const model = attrs.find(a => a.key.startsWith("model/") && a.key !== "model/*")?.key ?? attrs.find(a => a.key.startsWith("vendor/"))?.key ?? "?";
      out.push({ units, model });
    }
  }
  return out;
};

const rows = [];
for (const l of leases) {
  const lease = l.lease;
  const id = lease.id;
  const o = orderBy.get(key(id));
  if (!o) continue;
  const gpus = gpuOf(o.spec);
  if (!gpus.length) continue;
  const priceUact = Number(lease.price?.amount ?? 0) / UACT; // per block, 6 decimals across uact/uusdc
  const usdPerHour = priceUact * BLOCKS_PER_HOUR;
  const gpuUnits = gpus.reduce((a, g) => a + g.units, 0);
  const perGpuHour = usdPerHour / gpuUnits;
  rows.push({
    dseq: id.dseq, provider: id.provider, owner: id.owner,
    gpus: gpus.map(g => `${g.units}x ${g.model}`).join("+"),
    gpuUnits, usdPerHour: +usdPerHour.toFixed(4), usdPerGpuHour: +perGpuHour.toFixed(4),
    priceDenom: lease.price?.denom,
  });
}

rows.sort((a, b) => a.usdPerGpuHour - b.usdPerGpuHour);
const top = rows.slice(0, 40);
const cheapestSane = rows.filter(r => r.usdPerGpuHour > 0.01).slice(0, 25);
console.log(JSON.stringify({ matchedGpuLeases: rows.length, cheapest: cheapestSane, absoluteCheapest: top.slice(0, 15) }, null, 2));
