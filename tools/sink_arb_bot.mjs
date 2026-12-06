#!/usr/bin/env node
/**
 * Akash -> Solana "Sink" bridge arbitrage bot.
 *
 * This file only wires things together. The logic lives in:
 *   config.mjs        strict command-line parsing
 *   arb_math.mjs      depth-aware pricing, the entry/gate rule, the capital floor
 *   watch.mjs         the --auto buy trigger (Coinbase book vs Solana quote)
 *   cycle.mjs         the resumable state machine every mode runs on
 *   state_store.mjs   atomic, locked, per-cycle state + journal
 *   coinbase.mjs / jupiter.mjs / akash.mjs / solana.mjs   the outside world
 *
 * Modes: manual (default, optionally --wait-for-funds), --auto, --swap-only, --resume,
 * --abandon-cycle. Without --execute nothing is bought, broadcast or written.
 */

import { LOADED_ENV_FILE } from "./env.mjs"; // must stay first: loads .env before anything reads it
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname } from "node:path";
import {
  buySizeUakt,
  fillFromAsks,
  feeMicro,
  fmtAkt,
  fmtUsd,
  formatDecimal,
  gatePasses,
  notionalMicro,
  swapSendable,
} from "./arb_math.mjs";
import { evaluateBridge, GAS_RESERVE_UAKT, inventoryViolations } from "./bridge_checks.mjs";
import { buildTravelRule, createCoinbaseClient, loadCoinbaseCredentials } from "./coinbase.mjs";
import { ConfigError, HELP, parseConfig } from "./config.mjs";
import { CycleHaltedError, PHASE_DESCRIPTIONS, resumeHalted, runCycle } from "./cycle.mjs";
import { createJupiterClient } from "./jupiter.mjs";
import { createStateStore, StateBusyError, StateCorruptError, StateLockedError } from "./state_store.mjs";
import { watchForEntry } from "./watch.mjs";

const STATE_VERSION = 2;
const AUTO_PHASES_NEEDING_COINBASE = new Set(["BUY_SUBMITTED", "BUY_FILLED", "WITHDRAW_SUBMITTED"]);
// A cycle resumed in any of these phases will still have to touch the Akash chain.
const PHASES_NEEDING_AKASH = new Set([
  "BUY_SUBMITTED",
  "BUY_FILLED",
  "WITHDRAW_SUBMITTED",
  "FUNDS_ON_AKASH",
  "DEPOSIT_SIGNED",
  "DEPOSIT_COMMITTED",
]);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const jsonSafe = (_, v) => (typeof v === "bigint" ? v.toString() : v);

let DRY = true;
function log(step, msg, data = null) {
  console.log(`${new Date().toISOString()} ${DRY ? "[DRY-RUN]" : "[LIVE]"} [${step}] ${msg}`);
  if (data !== null) console.log(JSON.stringify(data, jsonSafe, 2));
}

class UserError extends Error {}

// ---------------------------------------------------------------------------
// Adapters (npm dependencies are loaded lazily so --help and config errors never need them)
// ---------------------------------------------------------------------------
async function importDep(spec) {
  try {
    return await import(spec);
  } catch (e) {
    if (e.code === "ERR_MODULE_NOT_FOUND") {
      throw new UserError(`${e.message}\nDependencies are missing. Run: cd tools && npm install`);
    }
    throw e;
  }
}

async function loadSolana(cfg) {
  const web3 = await importDep("@solana/web3.js");
  const walletLib = await importDep("./solana_wallet.mjs");
  const solanaLib = await importDep("./solana.mjs");
  let keypair = null;
  let owner;
  try {
    ({ keypair } = walletLib.loadOrCreateKeypair(cfg.solanaKeypair, { create: false }));
    owner = keypair.publicKey;
  } catch (e) {
    if (cfg.execute) throw new UserError(e.message);
    if (cfg.solanaAddress) {
      owner = new web3.PublicKey(cfg.solanaAddress);
      log("INIT", `No Solana keypair at ${cfg.solanaKeypair}; looking at ${cfg.solanaAddress} read-only for this dry run.`);
    } else {
      keypair = web3.Keypair.generate();
      owner = keypair.publicKey;
      log("INIT", `No Solana keypair at ${cfg.solanaKeypair} and no SOLANA_ADDRESS set; using a throwaway in-memory wallet for this dry run.`);
    }
  }
  if (cfg.solanaAddress && owner.toBase58() !== cfg.solanaAddress) {
    throw new UserError(
      `The keypair at ${cfg.solanaKeypair} is wallet ${owner.toBase58()}, but SOLANA_ADDRESS / --solana-address expects ${cfg.solanaAddress}.`,
    );
  }
  if (cfg.solanaRpc.includes("api.mainnet-beta.solana.com") && cfg.execute) {
    log("INIT", "WARNING: using the public Solana RPC. It is rate-limited and may drop transactions; set SOLANA_RPC to a dedicated endpoint.");
  }
  const conn = new web3.Connection(cfg.solanaRpc, "confirmed");
  const jup = createJupiterClient({
    inputMint: walletLib.AKT_MINT.toBase58(),
    outputMint: walletLib.USDC_MINT.toBase58(),
    apiKey: cfg.jupApiKey,
  });
  if (jup.usingDeprecatedHost) {
    log("INIT", "NOTE: JUP_API_KEY is not set, so the deprecated lite-api.jup.ag is used. It is being throttled; get a free key at https://developers.jup.ag/portal.");
  }
  if (cfg.returnUsdcTo) {
    try {
      new web3.PublicKey(cfg.returnUsdcTo);
    } catch {
      throw new UserError(`--return-usdc-to is not a valid Solana address: ${cfg.returnUsdcTo}`);
    }
  }
  return {
    conn,
    keypair,
    address: owner.toBase58(),
    jup,
    ports: solanaLib.createSolanaPorts({ conn, keypair, owner, jupiter: jup }),
    inspect: () => walletLib.inspectSolanaWallet(conn, owner),
    bridgeState: () => solanaLib.getSolanaBridgeState(conn),
  };
}

async function loadAkash(cfg) {
  const akashLib = await importDep("./akash.mjs");
  const client = akashLib.createAkashClient({
    rpc: cfg.akashRpc,
    rest: cfg.akashRest,
    bin: cfg.akashBin,
    keyName: cfg.akashKey,
    keyringBackend: cfg.keyringBackend,
    chainId: cfg.chainId,
    home: cfg.akashHome,
  });
  // The keyring is the source of truth for the address. AKASH_ADDRESS is what you expect it
  // to be; a dry run may fall back to it when the CLI or the key is not on this machine.
  let address;
  let fromKeyring = true;
  try {
    address = client.getKeyAddress();
  } catch (e) {
    if (cfg.execute || !cfg.akashAddress) {
      throw new UserError(`${e.message}\nCould not read key "${cfg.akashKey}" from the Akash keyring (backend ${cfg.keyringBackend}).`);
    }
    address = cfg.akashAddress;
    fromKeyring = false;
    log("INIT", `Akash keyring not available (${e.message.split("\n")[0]}); using AKASH_ADDRESS ${address} read-only for this dry run.`);
  }
  if (cfg.akashAddress && address !== cfg.akashAddress) {
    throw new UserError(
      `Keyring key "${cfg.akashKey}" is ${address}, but AKASH_ADDRESS / --akash-address expects ${cfg.akashAddress}.`,
    );
  }
  return { client, address, fromKeyring };
}

function loadCoinbase(cfg, { required }) {
  const credentials = loadCoinbaseCredentials({ keyFile: cfg.coinbaseKeyFile });
  if (!credentials && required) {
    throw new UserError(
      `No Coinbase API key found. Put the CDP key JSON at ${cfg.coinbaseKeyFile} (chmod 600) or set ` +
        `COINBASE_API_KEY_NAME / COINBASE_API_PRIVATE_KEY. The key must be ECDSA with view + trade + transfer.`,
    );
  }
  return createCoinbaseClient({
    credentials,
    productId: cfg.product,
    travelRule: buildTravelRule({ name: cfg.cbBeneficiaryName, country: cfg.cbBeneficiaryCountry }),
  });
}

/** Live bridge + wallet snapshot from both chains. */
async function fetchSnapshot(akash, sol) {
  const [akState, solBridge, solWallet] = await Promise.all([
    akash.client.getSinkAndWalletState(akash.address),
    sol.bridgeState(),
    sol.inspect(),
  ]);
  return { akState, solBridge, solWallet };
}

function buildPorts({ store, akash = null, sol, cb = null, cfg }) {
  const ports = {
    store,
    log,
    now: Date.now,
    sleep,
    uuid: randomUUID,
    jup: { quote: (amountUakt, slippageBps) => sol.jup.quote(amountUakt, slippageBps) },
    sol: sol.ports,
  };
  if (akash) {
    ports.akash = {
      getBalanceUakt: () => akash.client.getBalanceUakt(akash.address),
      getAccount: () => akash.client.getAccount(akash.address),
      getHeight: () => akash.client.getHeight(),
      signDeposit: async (args) => akash.client.signDeposit(args),
      broadcast: (txBytesB64) => akash.client.broadcast(txBytesB64),
      findTx: (txHash) => akash.client.findTx(txHash),
      getTransferState: (sinkId) => akash.client.getTransferState(sinkId),
    };
    ports.bridge = {
      check: async (amountUakt) =>
        evaluateBridge(await fetchSnapshot(akash, sol), amountUakt, {
          requireBalance: true,
          minSolLamports: cfg.minSolLamports,
        }),
    };
  }
  if (cb) {
    ports.cb = {
      placeFokBuy: (a) => cb.placeFokBuy(a),
      findOrderByClientId: (a) => cb.findOrderByClientId(a),
      getOrder: (id) => cb.getOrder(id),
      getAktAvailableUakt: () => cb.getAktAvailableUakt(),
      findSendByIdem: (idem) => cb.findSendByIdem(idem),
      sendAkt: (a) => cb.sendAkt(a),
      getSend: (id) => cb.getSend(id),
    };
  }
  return ports;
}

const cycleSettings = (cfg, akashAddress, solanaAddress) => ({
  stateVersion: STATE_VERSION,
  productId: cfg.product,
  akashAddress,
  solanaAddress,
  returnUsdcTo: cfg.returnUsdcTo,
  swapSlippageBps: cfg.swapSlippageBps,
  cushionBps: cfg.cushionBps,
  gateMinNetMicro: cfg.gateMinNetMicro,
  floorMarginMicro: cfg.floorMarginMicro,
  maxImpactBps: cfg.maxImpactBps,
});

const cycleTiming = (cfg) => ({ maxHoldMs: cfg.maxHoldMs, maxSwapWaitMs: cfg.maxSwapWaitMs });

// ---------------------------------------------------------------------------
// Running a cycle and reporting how it ended
// ---------------------------------------------------------------------------
let cycleInFlight = false;

function summarize(st) {
  const sec = (a, b) => (a && b ? `${Math.round((Number(b) - Number(a)) / 1000)}s` : "n/a");
  return {
    cycleId: st.cycleId,
    mode: st.mode,
    phase: st.phase,
    bridgedAkt: st.deposit?.amountUakt ? fmtAkt(st.deposit.amountUakt) : st.mint?.amountUakt ? fmtAkt(st.mint.amountUakt) : null,
    costUsdc: st.costMicro != null ? fmtUsd(st.costMicro) : null,
    proceedsUsdc: st.swap?.outMicro != null ? fmtUsd(st.swap.outMicro) : null,
    netUsdc: st.netMicro != null ? fmtUsd(st.netMicro) : null,
    returnedUsdc: st.ret?.amountMicro != null && st.phase === "DONE" ? fmtUsd(st.ret.amountMicro) : null,
    timings: {
      withdrawal: sec(st.withdraw?.submittedAtMs, st.withdraw?.arrivedAtMs),
      depositInclusion: sec(st.deposit?.signedAtMs, st.deposit?.committedAtMs),
      bridgeMint: sec(st.deposit?.committedAtMs, st.mint?.confirmedAtMs),
      swap: sec(st.swap?.submittedAtMs, st.swap?.completedAtMs),
    },
    transferId: st.deposit?.sinkId?.canonical ?? null,
    swapSignature: st.swap?.signature ?? null,
    returnSignature: st.ret?.signature ?? null,
    abortReason: st.abortReason ?? null,
  };
}

async function runLoadedCycle(ports, cfg) {
  cycleInFlight = true;
  try {
    const final = await runCycle(ports, cycleTiming(cfg));
    log("SUMMARY", `Cycle ${final.phase}.`, summarize(final));
    return final;
  } catch (e) {
    if (e instanceof CycleHaltedError) {
      log("HALTED", `The cycle needs you: ${e.message}`, {
        haltedIn: e.haltedFrom,
        stateFile: ports.store.file,
        journal: ports.store.journalFile,
        next: "Resolve the cause, then run again with --execute --resume. If you settled the cycle by hand, use --execute --abandon-cycle.",
      });
    } else {
      log("ERROR", `The cycle stopped on an error; its state is saved. Continue with --execute --resume.`, {
        phase: ports.store.state?.phase,
        error: e.message,
      });
    }
    throw e;
  } finally {
    cycleInFlight = false;
  }
}

function refuseIfBusy(store, existing, cfg) {
  if (!existing || !store.isActive(existing)) return;
  const msg =
    `An unfinished cycle (${existing.cycleId ?? "?"}, phase ${existing.phase}) is recorded in ${store.file}. ` +
    `Finish it with --execute --resume, or retire it with --execute --abandon-cycle.`;
  if (cfg.execute) throw new UserError(msg);
  log("INIT", `NOTE: ${msg} (ignored for this dry run)`);
}

// ---------------------------------------------------------------------------
// Manual cycle (AKT already bought and withdrawn by hand)
// ---------------------------------------------------------------------------
async function estimateCost(cfg, amountUakt) {
  if (cfg.refPriceMicro !== null) {
    return { costMicro: notionalMicro(amountUakt, cfg.refPriceMicro), source: `--ref-price ${formatDecimal(cfg.refPriceMicro, 6, 4)}` };
  }
  // Dry-run estimate only: what buying this size on Coinbase would cost right now.
  const cb = loadCoinbase(cfg, { required: false });
  const book = await cb.getOrderBook({ limit: 50 });
  const fill = fillFromAsks(book.asks, amountUakt);
  if (!fill.ok) throw new UserError(`Coinbase book shows only ${fmtAkt(fill.availableUakt)} AKT; pass --ref-price instead.`);
  let feePpm = cfg.takerFeePpm;
  let feeNote = "--taker-fee-pct";
  if (feePpm === null && cb.hasCredentials) {
    feePpm = (await cb.getFeeTier()).takerFeePpm;
    feeNote = "your Coinbase fee tier";
  }
  if (feePpm === null) {
    feePpm = 6000n;
    feeNote = "ASSUMED 0.60% taker fee (pass --taker-fee-pct or --ref-price for a real number)";
  }
  return {
    costMicro: fill.costMicro + feeMicro(fill.costMicro, feePpm),
    source: `Coinbase depth VWAP over ${fill.levelsUsed} level(s) + ${feeNote}`,
  };
}

async function runManual(cfg, store, existing) {
  refuseIfBusy(store, existing, cfg);
  const sol = await loadSolana(cfg);
  const akash = await loadAkash(cfg);
  log("INIT", "Manual cycle", {
    mode: cfg.dryRun ? "DRY-RUN (nothing is broadcast)" : "LIVE",
    akashAddress: akash.address,
    solanaAddress: sol.address,
    returnUsdcTo: cfg.returnUsdcTo,
    cushionBps: cfg.cushionBps,
    slippageBps: cfg.swapSlippageBps,
    minNetUsd: fmtUsd(cfg.minNetMicro),
  });

  let snap;
  let failures = 0;
  for (;;) {
    try {
      const snapshot = await fetchSnapshot(akash, sol);
      const { walletUakt, minPerTxUakt } = snapshot.akState;
      const amountUakt = cfg.amountMax
        ? walletUakt > GAS_RESERVE_UAKT + minPerTxUakt
          ? walletUakt - GAS_RESERVE_UAKT
          : minPerTxUakt
        : cfg.amountUakt;
      const [quote, cost] = await Promise.all([
        sol.jup.quote(amountUakt, cfg.swapSlippageBps),
        estimateCost(cfg, amountUakt),
      ]);
      const floorMicro = cost.costMicro + cfg.floorMarginMicro;
      const bridge = evaluateBridge(snapshot, amountUakt, { requireBalance: true, minSolLamports: cfg.minSolLamports });
      const premiumBps = ((quote.outMicro - cost.costMicro) * 10_000n) / cost.costMicro;
      const checks = {
        ...bridge.checks,
        profitAfterCushion: gatePasses({
          outMicro: quote.outMicro,
          costMicro: floorMicro,
          minProfitMicro: cfg.minNetMicro,
          cushionBps: cfg.cushionBps,
        }),
        premiumAboveMinimum: premiumBps >= cfg.minPremiumBps,
        priceImpactAcceptable: quote.priceImpactBps <= cfg.maxImpactBps,
      };
      snap = { snapshot, amountUakt, quote, cost, floorMicro, premiumBps, checks };
      failures = 0;
    } catch (e) {
      if (!cfg.waitForFunds || e instanceof UserError) throw e;
      failures += 1;
      if (failures > 30) throw new Error(`Giving up after ${failures} consecutive polling errors; last: ${e.message}`);
      log("WAIT", `Polling error (${failures}/30, retrying in 5s): ${e.message}`);
      await sleep(5_000);
      continue;
    }
    const failing = Object.entries(snap.checks).filter(([, ok]) => !ok).map(([k]) => k);
    if (!cfg.waitForFunds || failing.length === 0) break;
    log(
      "WAIT",
      `Not ready (${failing.join(", ")}): Akash balance ${fmtAkt(snap.snapshot.akState.walletUakt)} AKT, ` +
        `quote ${fmtUsd(snap.quote.outMicro)} vs cost ${fmtUsd(snap.cost.costMicro)} USDC`,
    );
    await sleep(5_000);
  }

  const { snapshot, amountUakt, quote, cost, floorMicro, premiumBps, checks } = snap;
  const failing = Object.entries(checks).filter(([, ok]) => !ok).map(([k]) => k);
  log("PREFLIGHT", failing.length ? `Failing: ${failing.join(", ")}` : "All checks pass", {
    checks,
    market: {
      amountAkt: fmtAkt(amountUakt),
      costUsdc: fmtUsd(cost.costMicro),
      costSource: cost.source,
      floorUsdc: fmtUsd(floorMicro),
      solanaQuoteUsdc: fmtUsd(quote.outMicro),
      swapMinimumUsdc: fmtUsd(quote.thresholdMicro),
      netAtQuoteUsdc: fmtUsd(quote.outMicro - cost.costMicro),
      premiumPct: (Number(premiumBps) / 100).toFixed(2),
      priceImpactBps: quote.priceImpactBps,
      route: quote.routeLabels,
    },
    wallets: {
      akashBalanceAkt: fmtAkt(snapshot.akState.walletUakt),
      requiredAkt: fmtAkt(amountUakt + GAS_RESERVE_UAKT),
      solanaSol: snapshot.solWallet.solBalance,
      solanaAkt: snapshot.solWallet.aktBalance,
    },
  });

  if (cfg.dryRun) {
    const rehearsal = {};
    if (!akash.fromKeyring) {
      rehearsal.deposit = "skipped: the Akash keyring is not available on this machine";
    } else {
      try {
        const [account, height] = await Promise.all([akash.client.getAccount(akash.address), akash.client.getHeight()]);
        const signed = akash.client.signDeposit({
          dest: sol.address,
          amountUakt,
          accountNumber: account.accountNumber,
          sequence: account.sequence,
          timeoutHeight: height + 25,
        });
        rehearsal.deposit = {
          message: signed.unsignedTx.body.messages[0],
          txHash: signed.txHash,
          simulate: await akash.client.simulate(signed.txBytesB64),
          note: "built and signed in memory only: not broadcast, not written to disk, expires in ~25 blocks",
        };
      } catch (e) {
        rehearsal.deposit = { error: e.message };
      }
    }
    try {
      const built = await sol.ports.buildSwap(quote, { allowSimulationFailure: true });
      rehearsal.swap = {
        bytes: Buffer.from(built.rawTxB64, "base64").length,
        lastValidBlockHeight: built.lastValidBlockHeight,
        simulation: built.simulationError ?? "ok",
        sendableAgainstFloor: swapSendable({ thresholdMicro: quote.thresholdMicro, floorMicro }),
        note: "not sent; a simulation error is expected while the wallet holds no bridged AKT",
      };
    } catch (e) {
      rehearsal.swap = { error: e.message };
    }
    rehearsal.usdcReturn = cfg.returnUsdcTo ? { to: cfg.returnUsdcTo, amount: "the wallet's USDC balance after the swap" } : "not requested";
    log("DRY-RUN-SUMMARY", "Rehearsal finished; nothing was broadcast and no state was written.", {
      ...rehearsal,
      readyForLiveExecution: failing.length === 0,
      missingForLiveExecution: failing,
    });
    akash.client.close();
    return;
  }

  if (failing.length > 0) throw new UserError(`Live run blocked by failed check(s): ${failing.join(", ")}`);

  store.acquireLock();
  store.begin({
    mode: "manual",
    phase: "FUNDS_ON_AKASH",
    ...cycleSettings(cfg, akash.address, sol.address),
    amountUakt,
    costMicro: cost.costMicro,
    floorMicro,
    deposit: { amountUakt },
    entry: { quoteOutMicro: quote.outMicro, premiumBps, costSource: cost.source },
  });
  try {
    await runLoadedCycle(buildPorts({ store, akash, sol, cfg }), cfg);
  } finally {
    akash.client.close();
  }
}

// ---------------------------------------------------------------------------
// Swap-only (AKT already on Solana)
// ---------------------------------------------------------------------------
async function runSwapOnly(cfg, store, existing) {
  refuseIfBusy(store, existing, cfg);
  const sol = await loadSolana(cfg);
  const wallet = await sol.inspect();
  const balance = BigInt(wallet.aktBalanceUakt);

  let amountUakt = cfg.amountMax ? balance : cfg.amountUakt;
  if (amountUakt <= 0n || amountUakt > balance) {
    const problem = `the Solana wallet holds ${fmtAkt(balance)} AKT`;
    if (cfg.execute) throw new UserError(`Cannot sell ${cfg.amountMax ? "max" : fmtAkt(amountUakt)} AKT: ${problem}.`);
    if (amountUakt <= 0n) amountUakt = 1_000_000_000n;
    log("SWAP-ONLY", `NOTE: ${problem}; quoting ${fmtAkt(amountUakt)} AKT for illustration only.`);
  }

  let floorMicro = null;
  if (cfg.minUsdcOutMicro !== null) floorMicro = cfg.minUsdcOutMicro;
  else if (cfg.refPriceMicro !== null) floorMicro = notionalMicro(amountUakt, cfg.refPriceMicro) + cfg.floorMarginMicro;

  const quote = await sol.jup.quote(amountUakt, cfg.swapSlippageBps);
  const sendable = floorMicro === null ? null : swapSendable({ thresholdMicro: quote.thresholdMicro, floorMicro });
  log("SWAP-ONLY", "Market", {
    sellAkt: fmtAkt(amountUakt),
    quoteUsdc: fmtUsd(quote.outMicro),
    minimumUsdc: fmtUsd(quote.thresholdMicro),
    floorUsdc: floorMicro === null ? (cfg.noFloor ? "none (--no-floor)" : "none given") : fmtUsd(floorMicro),
    sendableNow: sendable ?? true,
    priceImpactBps: quote.priceImpactBps,
    returnUsdcTo: cfg.returnUsdcTo,
  });

  if (cfg.dryRun) {
    try {
      const built = await sol.ports.buildSwap(quote, { allowSimulationFailure: true });
      log("DRY-RUN-SUMMARY", "Swap built and signed in memory; not sent.", {
        bytes: Buffer.from(built.rawTxB64, "base64").length,
        simulation: built.simulationError ?? "ok",
      });
    } catch (e) {
      log("DRY-RUN-SUMMARY", `Could not build the swap: ${e.message}`);
    }
    return;
  }

  store.acquireLock();
  store.begin({
    mode: "swap-only",
    phase: "MINT_CONFIRMED",
    stateVersion: STATE_VERSION,
    solanaAddress: sol.address,
    returnUsdcTo: cfg.returnUsdcTo,
    swapSlippageBps: cfg.swapSlippageBps,
    floorMicro,
    noFloor: cfg.noFloor,
    costMicro: cfg.refPriceMicro !== null ? notionalMicro(amountUakt, cfg.refPriceMicro) : null,
    mint: { amountUakt },
  });
  await runLoadedCycle(buildPorts({ store, sol, cfg }), cfg);
}

// ---------------------------------------------------------------------------
// Auto mode: watch Coinbase, buy only when the round trip pays, then run the cycle
// ---------------------------------------------------------------------------
const SIGNALS_HEADER =
  "ts,type,signal_ts,buy_akt,limit_price,taker_fee_pct,worst_cost_usd,expected_cost_usd,jup_out_usd," +
  "net_after_cushion_usd,expected_net_usd,premium_pct,delay_sec,later_out_usd,later_net_usd,later_gate_open";

function appendSignalRow(file, cols) {
  mkdirSync(dirname(file), { recursive: true });
  if (!existsSync(file)) writeFileSync(file, `${SIGNALS_HEADER}\n`);
  appendFileSync(file, `${cols.join(",")}\n`);
}

async function runAuto(cfg, store, existing) {
  refuseIfBusy(store, existing, cfg);
  const cb = loadCoinbase(cfg, { required: cfg.execute });
  const sol = await loadSolana(cfg);
  const akash = await loadAkash(cfg);

  const product = await cb.getProduct();
  if (!product.tradable) throw new UserError(`${cfg.product} is not tradable on Coinbase right now (status ${product.status}).`);

  let takerFeePpm = cfg.takerFeePpm;
  let feeSource = "--taker-fee-pct";
  if (takerFeePpm === null) {
    if (!cb.hasCredentials) {
      throw new UserError(
        "The taker fee decides whether a trade pays. Without a Coinbase API key pass it explicitly, e.g. --taker-fee-pct 0.6",
      );
    }
    const tier = await cb.getFeeTier();
    takerFeePpm = tier.takerFeePpm;
    feeSource = `Coinbase fee tier "${tier.pricingTier ?? "?"}"`;
  }

  const targetUakt = cfg.amountUakt;
  const buyUakt = buySizeUakt({
    targetUakt,
    feeBufferUakt: cfg.withdrawFeeBufferUakt,
    baseStepUakt: product.baseIncrementUakt,
  });

  if (cfg.execute) {
    try {
      const perms = await cb.getKeyPermissions();
      if (!perms.canTrade || !perms.canTransfer) {
        throw new UserError("The Coinbase API key needs both trade and transfer permissions for --auto.");
      }
    } catch (e) {
      if (e instanceof UserError) throw e;
      log("INIT", `Could not read the API key permissions (${e.message}); continuing, the first order will tell.`);
    }
    const network = await cb.getAktNetworkStatus();
    if (network !== null && network !== "online") {
      throw new UserError(`Coinbase reports the Akash network as "${network}"; withdrawals would not go out.`);
    }
    if (!cfg.returnUsdcTo) {
      log("INIT", "NOTE: no --return-usdc-to given; proceeds will stay in the Solana wallet.");
    }
    store.acquireLock();
  }

  log("INIT", cfg.dryRun ? "Auto mode, SHADOW run: signals are logged, nothing is bought" : "Auto mode, LIVE", {
    product: cfg.product,
    bridgeAkt: fmtAkt(targetUakt),
    buyAkt: fmtAkt(buyUakt),
    takerFeePct: formatDecimal(takerFeePpm, 4),
    takerFeeSource: feeSource,
    minNetUsd: fmtUsd(cfg.minNetMicro),
    cushionBps: cfg.cushionBps,
    slippageBps: cfg.swapSlippageBps,
    maxUsdcPerCycle: cfg.maxUsdcPerCycleMicro === null ? null : fmtUsd(cfg.maxUsdcPerCycleMicro),
    confirmTicks: cfg.confirmTicks,
    pollMs: cfg.pollMs,
    jupPollMs: cfg.jupPollMs,
    akashAddress: akash.address,
    solanaAddress: sol.address,
    stopFile: cfg.stopFile,
    signalsFile: cfg.dryRun ? cfg.signalsFile : null,
  });

  let lastSnapshot = null;
  const getHealth = async () => {
    lastSnapshot = await fetchSnapshot(akash, sol);
    return evaluateBridge(lastSnapshot, targetUakt, { requireBalance: false, minSolLamports: cfg.minSolLamports });
  };

  /** Hard stop if any leftover inventory shows an earlier cycle is unfinished. */
  const checkInventory = async (orderNotionalMicro) => {
    const bal = await cb.getBalances();
    const snapshot = lastSnapshot ?? (await fetchSnapshot(akash, sol));
    const violations = inventoryViolations({
      cbAktUakt: bal.aktAvailableUakt + bal.aktHoldUakt,
      cbAktDustMaxUakt: cfg.cbAktDustMaxUakt,
      akashWalletUakt: snapshot.akState.walletUakt,
      sinkMinUakt: snapshot.akState.minPerTxUakt,
      solAktUakt: BigInt(snapshot.solWallet.aktBalanceUakt),
      cbUsdcMicro: bal.usdcAvailableMicro,
      orderNotionalMicro,
      allowLargeUsdcBalance: cfg.allowLargeUsdcBalance,
    });
    if (violations.length) throw new UserError(`Refusing to buy:\n  - ${violations.join("\n  - ")}`);
    return bal;
  };

  if (cfg.execute) {
    const book = await cb.getOrderBook({ limit: 50 });
    const fill = fillFromAsks(book.asks, buyUakt);
    if (!fill.ok) throw new UserError(`Coinbase book shows only ${fmtAkt(fill.availableUakt)} AKT on the ask side.`);
    await checkInventory(fill.costMicro);
  }

  const followUps = [];
  let cyclesDone = 0;
  let lowUsdcLoggedAt = -Infinity;

  const params = {
    pollMs: cfg.pollMs,
    jupPollMs: cfg.jupPollMs,
    confirmTicks: cfg.confirmTicks,
    buyUakt,
    takerFeePpm,
    fixedCostsMicro: cfg.fixedCostsMicro,
    minNetMicro: cfg.minNetMicro,
    cushionBps: cfg.cushionBps,
    minPremiumBps: cfg.minPremiumBps,
    maxNotionalMicro: cfg.maxUsdcPerCycleMicro,
    maxImpactBps: cfg.maxImpactBps,
  };

  for (;;) {
    const signal = await watchForEntry({
      params,
      getBook: () => cb.getOrderBook({ limit: 50 }),
      getQuote: () => sol.jup.quote(targetUakt, cfg.swapSlippageBps),
      getHealth,
      now: Date.now,
      sleep,
      log,
      shouldStop: () => existsSync(cfg.stopFile),
      onTick: async ({ quote }) => {
        // Shadow mode: what would the same position be worth once the withdrawal + bridge are through?
        while (followUps.length && followUps[0].dueMs <= Date.now()) {
          const f = followUps.shift();
          const waited = Math.round((Date.now() - f.signalMs) / 1000);
          const laterNet = quote.outMicro - f.worstCostMicro;
          const gateOpen = gatePasses({ outMicro: quote.outMicro, costMicro: f.worstCostMicro, cushionBps: cfg.cushionBps });
          appendSignalRow(cfg.signalsFile, [
            new Date().toISOString(), "followup", f.signalTs, "", "", "", fmtUsd(f.worstCostMicro), "", "", "", "", "",
            waited, fmtUsd(quote.outMicro), fmtUsd(laterNet), gateOpen,
          ]);
          log("SHADOW", `Follow-up for the ${f.signalTs} signal after ${waited}s: out ${fmtUsd(quote.outMicro)}, net ${fmtUsd(laterNet)} USDC, gate ${gateOpen ? "open" : "CLOSED"}`);
        }
      },
    });

    if (signal === null) {
      log("STOP", `Stop file ${cfg.stopFile} present; not starting a new buy.`);
      break;
    }
    const { ev, quote } = signal;

    if (cfg.dryRun) {
      const ts = new Date().toISOString();
      const delaySec = cfg.withdrawLatencySec + 134;
      appendSignalRow(cfg.signalsFile, [
        ts, "signal", ts, fmtAkt(buyUakt), formatDecimal(ev.limitPriceMicro, 6, 4), formatDecimal(takerFeePpm, 4),
        fmtUsd(ev.worstCostMicro), fmtUsd(ev.expectedCostMicro), fmtUsd(quote.outMicro), fmtUsd(ev.worstNetMicro),
        fmtUsd(ev.expectedNetMicro), (Number(ev.premiumBps) / 100).toFixed(2), "", "", "", "",
      ]);
      followUps.push({ dueMs: Date.now() + delaySec * 1000, signalMs: Date.now(), signalTs: ts, worstCostMicro: ev.worstCostMicro });
      log("SHADOW", `SIGNAL: would buy ${fmtAkt(buyUakt)} AKT at limit ${formatDecimal(ev.limitPriceMicro, 6, 4)} ` +
        `(cost ${fmtUsd(ev.worstCostMicro)}, Solana out ${fmtUsd(quote.outMicro)}, net after cushion ${fmtUsd(ev.worstNetMicro)} USDC). ` +
        `Follow-up quote in ${delaySec}s.`);
      await sleep(60_000); // one signal per minute is enough for the log
      continue;
    }

    // LIVE: last safety checks with fresh Coinbase balances, then the buy intent.
    const bal = await checkInventory(ev.worstNotionalMicro);
    const orderCost = ev.worstNotionalMicro + feeMicro(ev.worstNotionalMicro, takerFeePpm);
    if (bal.usdcAvailableMicro < orderCost) {
      if (Date.now() - lowUsdcLoggedAt > 60_000) {
        log("AUTO", `Signal skipped: Coinbase has ${fmtUsd(bal.usdcAvailableMicro)} USDC available, the order needs ${fmtUsd(orderCost)}.`);
        lowUsdcLoggedAt = Date.now();
      }
      await sleep(5_000);
      continue;
    }

    store.begin({
      mode: "auto",
      phase: "BUY_SUBMITTED",
      ...cycleSettings(cfg, akash.address, sol.address),
      amountUakt: targetUakt,
      buy: {
        clientOrderId: randomUUID(),
        buyUakt,
        baseSize: formatDecimal(buyUakt, 6),
        limitPrice: formatDecimal(ev.limitPriceMicro, 6),
        decidedAtMs: Date.now(),
        preAktAvailUakt: bal.aktAvailableUakt,
        worstCostMicro: ev.worstCostMicro,
        expectedCostMicro: ev.expectedCostMicro,
        quoteOutMicro: quote.outMicro,
      },
    });
    log("AUTO", `SIGNAL: buying ${fmtAkt(buyUakt)} AKT, FOK limit ${formatDecimal(ev.limitPriceMicro, 6, 4)} ` +
      `(worst cost ${fmtUsd(ev.worstCostMicro)}, Solana out ${fmtUsd(quote.outMicro)} USDC).`);

    const final = await runLoadedCycle(buildPorts({ store, akash, sol, cb, cfg }), cfg);
    if (final.phase === "DONE") {
      cyclesDone += 1;
      if (cyclesDone >= cfg.maxCycles) {
        log("STOP", `Completed ${cyclesDone} cycle(s) (--max-cycles ${cfg.maxCycles}).`);
        break;
      }
    }
    lastSnapshot = null;
    await sleep(5_000);
  }
  akash.client.close();
}

// ---------------------------------------------------------------------------
// Resume / abandon
// ---------------------------------------------------------------------------
async function runResume(cfg, store, existing) {
  if (!existing) throw new UserError(`Nothing to resume: there is no state file at ${store.file}.`);
  if (!store.isActive(existing)) {
    log("RESUME", `The recorded cycle is already finished (${existing.phase}).`, summarize(existing));
    return;
  }
  if (existing.stateVersion !== STATE_VERSION) {
    throw new UserError(
      `${store.file} was written by an older version of this bot (phase ${existing.phase}) and cannot be resumed ` +
        `automatically. Settle that cycle by hand (see reports/03-sink-arb-bot-playbook.md), then run --execute --abandon-cycle.`,
    );
  }
  const phase = existing.phase === "HALTED_NEEDS_OPERATOR" ? existing.haltedFrom : existing.phase;
  if (!PHASE_DESCRIPTIONS[phase]) throw new UserError(`Unknown phase "${phase}" in ${store.file}; refusing to guess.`);

  const info = {
    cycleId: existing.cycleId,
    mode: existing.mode,
    phase: existing.phase,
    haltReason: existing.haltReason ?? null,
    next: PHASE_DESCRIPTIONS[phase],
    floorUsdc: existing.floorMicro != null ? fmtUsd(existing.floorMicro) : existing.noFloor ? "none (--no-floor)" : null,
    transferId: existing.deposit?.sinkId?.canonical ?? null,
    stateFile: store.file,
  };
  if (cfg.dryRun) {
    log("RESUME", "Dry run: this is what --execute --resume would continue. Nothing was changed.", info);
    return;
  }

  store.acquireLock();
  log("RESUME", `Continuing cycle ${existing.cycleId} at ${phase}.`, info);
  if (existing.phase === "HALTED_NEEDS_OPERATOR") {
    log("RESUME", `Clearing the halt ("${existing.haltReason}") and continuing from ${phase}.`);
    resumeHalted(store);
  }
  if (cfg.returnUsdcTo && !store.state.returnUsdcTo) store.update({ returnUsdcTo: cfg.returnUsdcTo });

  const sol = await loadSolana(cfg);
  if (store.state.solanaAddress && store.state.solanaAddress !== sol.address) {
    throw new UserError(`This cycle belongs to Solana wallet ${store.state.solanaAddress}, but the loaded keypair is ${sol.address}.`);
  }
  let akash = null;
  if (PHASES_NEEDING_AKASH.has(phase)) {
    akash = await loadAkash(cfg);
    if (store.state.akashAddress && store.state.akashAddress !== akash.address) {
      throw new UserError(`This cycle belongs to ${store.state.akashAddress}, but the keyring key is ${akash.address}.`);
    }
  }
  const cb = existing.mode === "auto" && AUTO_PHASES_NEEDING_COINBASE.has(phase) ? loadCoinbase(cfg, { required: true }) : null;
  try {
    await runLoadedCycle(buildPorts({ store, akash, sol, cb, cfg }), cfg);
  } finally {
    akash?.client.close();
  }
}

function runAbandon(store, existing) {
  if (!existing) {
    log("ABANDON", `There is no state file at ${store.file}; nothing to do.`);
    return;
  }
  store.acquireLock();
  const target = store.archive("abandoned");
  log("ABANDON", `Cycle ${existing.cycleId ?? "?"} (phase ${existing.phase}) retired. The record was kept at ${target}.`);
}

// ---------------------------------------------------------------------------
async function main() {
  let cfg;
  try {
    cfg = parseConfig(process.argv.slice(2));
  } catch (e) {
    if (e instanceof ConfigError) {
      console.error(`Error: ${e.message}`);
      process.exit(64);
    }
    throw e;
  }
  if (cfg.help) {
    console.log(HELP);
    return;
  }
  DRY = cfg.dryRun;
  if (LOADED_ENV_FILE) log("INIT", `Settings loaded from ${LOADED_ENV_FILE}`);

  const store = createStateStore({ file: cfg.stateFile, readOnly: cfg.dryRun });
  process.on("exit", () => store.releaseLock());
  let interrupts = 0;
  process.on("SIGINT", () => {
    interrupts += 1;
    if (!cycleInFlight || interrupts >= 2) {
      store.releaseLock();
      process.exit(130);
    }
    log("SIGINT", "A cycle is in flight and its state is saved after every step. Press Ctrl+C again to stop now; continue later with --execute --resume.");
  });

  const existing = store.load();
  if (cfg.mode === "abandonCycle") return runAbandon(store, existing);
  if (cfg.mode === "resume") return runResume(cfg, store, existing);
  if (cfg.mode === "swapOnly") return runSwapOnly(cfg, store, existing);
  if (cfg.mode === "auto") return runAuto(cfg, store, existing);
  return runManual(cfg, store, existing);
}

main().then(
  () => process.exit(0),
  (err) => {
    if (err instanceof CycleHaltedError) process.exit(2);
    if (
      err instanceof UserError ||
      err instanceof StateBusyError ||
      err instanceof StateCorruptError ||
      err instanceof StateLockedError
    ) {
      console.error(`\nError: ${err.message}`);
      process.exit(1);
    }
    console.error(`\n[FATAL ERROR] ${err.stack || err.message || err}`);
    process.exit(1);
  },
);
