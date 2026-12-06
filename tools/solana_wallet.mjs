#!/usr/bin/env node
// Solana wallet initializer & health inspector for the Akash Sink arbitrage bot.
// Creates ~/.akash/solana-wallet.json (chmod 600) if missing, prints pubkey,
// AKT/USDC ATA addresses, and live balances on Solana mainnet-beta.
// Usage: node solana_wallet.mjs [--keypair ~/.akash/solana-wallet.json] [--rpc https://api.mainnet-beta.solana.com]
import { setting } from "./env.mjs";
import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { Connection, Keypair, PublicKey, SystemProgram } from "@solana/web3.js";
import { getAssociatedTokenAddressSync, TOKEN_PROGRAM_ID } from "@solana/spl-token";

// Mainnet by default; override AKT_MINT / USDC_MINT / SINK_PROGRAM_ID in .env for another network.
export const AKT_MINT = new PublicKey(setting("AKT_MINT"));
export const USDC_MINT = new PublicKey(setting("USDC_MINT"));
export const SINK_PROGRAM = new PublicKey(setting("SINK_PROGRAM_ID"));

/**
 * Load the wallet keypair. With `create: false` a missing file is an error instead of a
 * silently generated new wallet (the bot uses this: bridging to a fresh, unfunded wallet
 * is never what you want).
 */
export function loadOrCreateKeypair(keypairPath, { create = true } = {}) {
  const full = resolve(keypairPath.replace(/^~/, process.env.HOME));
  let created = false;
  if (!existsSync(full)) {
    if (!create) {
      throw new Error(
        `Solana keypair not found at ${full}. Copy your wallet file there, or run "node solana_wallet.mjs" to create a new one.`,
      );
    }
    mkdirSync(dirname(full), { recursive: true });
    const kp = Keypair.generate();
    writeFileSync(full, JSON.stringify(Array.from(kp.secretKey)), { mode: 0o600 });
    chmodSync(full, 0o600);
    created = true;
  }
  const secret = Uint8Array.from(JSON.parse(readFileSync(full, "utf8")));
  const kp = Keypair.fromSecretKey(secret);
  return { keypair: kp, path: full, created };
}

export async function inspectSolanaWallet(connection, pubkey) {
  const aktAta = getAssociatedTokenAddressSync(AKT_MINT, pubkey, false, TOKEN_PROGRAM_ID);
  const usdcAta = getAssociatedTokenAddressSync(USDC_MINT, pubkey, false, TOKEN_PROGRAM_ID);

  const [acctInfo, solLamports, aktAtaInfo, usdcAtaInfo] = await Promise.all([
    connection.getAccountInfo(pubkey, "confirmed"),
    connection.getBalance(pubkey, "confirmed"),
    connection.getAccountInfo(aktAta, "confirmed"),
    connection.getAccountInfo(usdcAta, "confirmed"),
  ]);

  const isOnCurve = PublicKey.isOnCurve(pubkey.toBytes());
  const ownerOk = acctInfo === null || acctInfo.owner.equals(SystemProgram.programId);
  const notExecutable = acctInfo === null || !acctInfo.executable;

  // Check ATA usability matching contracts/solana/programs/akt/src/instructions/mint_transfer.rs::ata_usable
  let aktAtaUsable = false;
  let aktBalanceUakt = 0n;
  if (aktAtaInfo === null) {
    aktAtaUsable = true; // System-owned & empty -> relayer creates idempotently on mint
  } else if (aktAtaInfo.owner.equals(TOKEN_PROGRAM_ID) && aktAtaInfo.data.length === 165) {
    const mintBytes = new PublicKey(aktAtaInfo.data.subarray(0, 32));
    const ownerBytes = new PublicKey(aktAtaInfo.data.subarray(32, 64));
    const amount = aktAtaInfo.data.readBigUInt64LE(64);
    const state = aktAtaInfo.data[108]; // 1 === Initialized
    aktAtaUsable = mintBytes.equals(AKT_MINT) && ownerBytes.equals(pubkey) && state === 1;
    aktBalanceUakt = amount;
  }

  let usdcBalanceMicro = 0n;
  if (usdcAtaInfo && usdcAtaInfo.owner.equals(TOKEN_PROGRAM_ID) && usdcAtaInfo.data.length === 165) {
    usdcBalanceMicro = usdcAtaInfo.data.readBigUInt64LE(64);
  }

  return {
    address: pubkey.toBase58(),
    aktAta: aktAta.toBase58(),
    usdcAta: usdcAta.toBase58(),
    solBalance: solLamports / 1e9,
    solLamports,
    aktBalance: Number(aktBalanceUakt) / 1e6,
    aktBalanceUakt: aktBalanceUakt.toString(),
    usdcBalance: Number(usdcBalanceMicro) / 1e6,
    usdcBalanceMicro: usdcBalanceMicro.toString(),
    sinkRecipientValid: isOnCurve && ownerOk && notExecutable && aktAtaUsable,
    checks: { isOnCurve, ownerOk, notExecutable, aktAtaUsable, aktAtaExists: aktAtaInfo !== null, usdcAtaExists: usdcAtaInfo !== null },
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  const arg = (n, d) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : d; };
  const kpPath = arg("--keypair", process.env.SOLANA_KEYPAIR || `${process.env.HOME}/.akash/solana-wallet.json`);
  const rpcUrl = arg("--rpc", setting("SOLANA_RPC"));

  const { keypair, path, created } = loadOrCreateKeypair(kpPath);
  const conn = new Connection(rpcUrl, "confirmed");
  const info = await inspectSolanaWallet(conn, keypair.publicKey);
  console.log(JSON.stringify({ keypairPath: path, created, ...info }, null, 2));
}
