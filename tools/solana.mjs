// Solana side of the arbitrage cycle: bridge state, mint detection, and transaction
// build / send / confirm for the swap and the USDC return.
//
// Transaction rule: a transaction is signed with a blockhash we fetched ourselves, its
// signature is persisted by the caller BEFORE the first send, and only two things are
// treated as final: a status at `confirmed` or better, or proven expiry (the finalized
// block height is past lastValidBlockHeight and the signature is still unknown). Send
// errors and preflight failures prove nothing and are never used to decide.

import { createHash } from "node:crypto";
import { fromBech32 } from "@cosmjs/encoding";
import { PublicKey, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import {
  createAssociatedTokenAccountIdempotentInstruction,
  createTransferCheckedInstruction,
  getAssociatedTokenAddressSync,
  TOKEN_PROGRAM_ID,
} from "@solana/spl-token";
import { AKT_MINT, SINK_PROGRAM, USDC_MINT } from "./solana_wallet.mjs";
import {
  base58Encode,
  decodeBridgeConfig,
  decodeLaunchConfig,
  decodeTokenAccountAmount,
  decodeTransferStatusAccount,
} from "./sink_layout.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Live LaunchConfig + BridgeConfig of the Solana akt program. */
export async function getSolanaBridgeState(conn, nowMs = Date.now()) {
  const [configPda] = PublicKey.findProgramAddressSync([Buffer.from("config")], SINK_PROGRAM);
  const [bridgePda] = PublicKey.findProgramAddressSync([Buffer.from("bridge")], SINK_PROGRAM);
  const [cfgAcc, brAcc] = await Promise.all([
    conn.getAccountInfo(configPda, "confirmed"),
    conn.getAccountInfo(bridgePda, "confirmed"),
  ]);
  if (!cfgAcc || !brAcc) throw new Error("Missing Solana Sink program LaunchConfig or BridgeConfig PDA");
  return { ...decodeLaunchConfig(cfgAcc.data), ...decodeBridgeConfig(brAcc.data, nowMs) };
}

/** PDA = ["transfer", sha256(bech32 data of owner), LE64(height), LE64(sequence)] */
export function deriveTransferStatusPda(owner, height, sequence) {
  const { data: ownerRaw, prefix } = fromBech32(owner, 1023);
  if (prefix !== "akash") throw new Error(`Invalid owner prefix: ${prefix}`);
  const nonce = createHash("sha256").update(Buffer.from(ownerRaw)).digest();
  const heightLe = Buffer.alloc(8);
  heightLe.writeBigUInt64LE(BigInt(height));
  const seqLe = Buffer.alloc(8);
  seqLe.writeBigUInt64LE(BigInt(sequence));
  return PublicKey.findProgramAddressSync([Buffer.from("transfer"), nonce, heightLe, seqLe], SINK_PROGRAM)[0];
}

/**
 * The `sol` port used by cycle.mjs, bound to one wallet.
 * `jupiter` is a client from jupiter.mjs.
 */
export function createSolanaPorts({ conn, keypair = null, owner = null, jupiter }) {
  owner = owner ?? keypair?.publicKey;
  if (!owner) throw new Error("createSolanaPorts: need a keypair or an owner address");
  const usdcAta = getAssociatedTokenAddressSync(USDC_MINT, owner, false, TOKEN_PROGRAM_ID);

  /** Put our own fresh blockhash on the transaction, sign it and simulate it. Nothing is sent. */
  async function finalize(vtx, { allowSimulationFailure = false } = {}) {
    if (!keypair) throw new Error("no Solana signing key loaded (read-only wallet); nothing can be signed");
    const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash("confirmed");
    vtx.message.recentBlockhash = blockhash;
    vtx.sign([keypair]);
    const sim = await conn.simulateTransaction(vtx, { sigVerify: true, commitment: "confirmed" });
    let simulationError = null;
    if (sim.value.err) {
      const tail = (sim.value.logs ?? []).slice(-4).join(" | ");
      simulationError = `${JSON.stringify(sim.value.err)}${tail ? ` (${tail})` : ""}`;
      if (!allowSimulationFailure) throw new Error(`transaction simulation failed: ${simulationError}`);
    }
    return {
      rawTxB64: Buffer.from(vtx.serialize()).toString("base64"),
      signature: base58Encode(vtx.signatures[0]),
      lastValidBlockHeight,
      simulationError,
    };
  }

  return {
    usdcAta: usdcAta.toBase58(),

    async getTransferStatus(sinkId) {
      const pda = deriveTransferStatusPda(sinkId.owner, sinkId.height, sinkId.sequence);
      const info = await conn.getAccountInfo(pda, "confirmed");
      if (!info) return null;
      const decoded = decodeTransferStatusAccount(info.data);
      return decoded ? { ...decoded, pda: pda.toBase58() } : null;
    },

    /** Build, sign and simulate the Jupiter swap for a validated quote. */
    async buildSwap(quote, opts = {}) {
      const built = await jupiter.buildSwapTransaction({ quote, userPublicKey: owner.toBase58() });
      const vtx = VersionedTransaction.deserialize(Buffer.from(built.swapTransactionB64, "base64"));
      const out = await finalize(vtx, opts);
      return { ...out, prioritizationFeeLamports: built.prioritizationFeeLamports };
    },

    /** Build, sign and simulate "create destination ATA if needed + transfer USDC". */
    async buildReturn({ to, amountMicro }, opts = {}) {
      const amount = BigInt(amountMicro);
      if (amount <= 0n) throw new Error("refusing to build a zero-amount USDC return");
      const destOwner = new PublicKey(to);
      const destAta = getAssociatedTokenAddressSync(USDC_MINT, destOwner, true, TOKEN_PROGRAM_ID);
      const instructions = [
        createAssociatedTokenAccountIdempotentInstruction(owner, destAta, destOwner, USDC_MINT, TOKEN_PROGRAM_ID),
        createTransferCheckedInstruction(usdcAta, USDC_MINT, destAta, owner, amount, 6, [], TOKEN_PROGRAM_ID),
      ];
      // The blockhash here is a placeholder; finalize() replaces it with a fresh one.
      const { blockhash } = await conn.getLatestBlockhash("confirmed");
      const message = new TransactionMessage({ payerKey: owner, recentBlockhash: blockhash, instructions }).compileToV0Message();
      const out = await finalize(new VersionedTransaction(message), opts);
      return { ...out, destAta: destAta.toBase58() };
    },

    async sendRaw(rawTxB64) {
      await conn.sendRawTransaction(Buffer.from(rawTxB64, "base64"), { skipPreflight: true, maxRetries: 0 });
    },

    /** "confirmed" | "failed" | "expired" | "pending" for a signature we sent (or meant to send). */
    async getOutcome(signature, lastValidBlockHeight) {
      const classify = (s) => {
        if (!s) return null;
        const settled = s.confirmationStatus === "confirmed" || s.confirmationStatus === "finalized";
        if (!settled) return { state: "pending" };
        return s.err ? { state: "failed", slot: s.slot, err: s.err } : { state: "confirmed", slot: s.slot };
      };
      const first = await conn.getSignatureStatuses([signature], { searchTransactionHistory: true });
      const seen = classify(first.value[0]);
      if (seen) return seen;

      const finalizedHeight = await conn.getBlockHeight("finalized");
      if (finalizedHeight <= lastValidBlockHeight) return { state: "pending" };

      // The blockhash can no longer be used. Before calling it dead, look twice more from
      // slots at or after the one where we observed that, in case the status was just late.
      for (let i = 0; i < 2; i++) {
        await sleep(600);
        const again = await conn.getSignatureStatuses([signature], { searchTransactionHistory: true });
        if (again.context.slot < first.context.slot) return { state: "pending" };
        const late = classify(again.value[0]);
        if (late) return late;
      }
      return { state: "expired" };
    },

    /** USDC credited to our wallet by a confirmed transaction, from its token balance changes. */
    async getUsdcReceived(signature) {
      const tx = await conn.getTransaction(signature, { commitment: "confirmed", maxSupportedTransactionVersion: 0 });
      if (!tx?.meta) throw new Error(`transaction ${signature} is not available from the RPC node yet`);
      const ownerStr = owner.toBase58();
      const mintStr = USDC_MINT.toBase58();
      const total = (balances) =>
        (balances ?? [])
          .filter((b) => b.owner === ownerStr && b.mint === mintStr)
          .reduce((sum, b) => sum + BigInt(b.uiTokenAmount.amount), 0n);
      return total(tx.meta.postTokenBalances) - total(tx.meta.preTokenBalances);
    },

    /** Wallet USDC balance, read from a node that has processed at least `minSlot`. */
    async getUsdcBalanceMicro(minSlot = null) {
      const config = { commitment: "confirmed" };
      if (minSlot !== null && minSlot !== undefined) config.minContextSlot = Number(minSlot);
      const res = await conn.getAccountInfoAndContext(usdcAta, config);
      if (!res.value || !res.value.owner.equals(TOKEN_PROGRAM_ID)) return 0n;
      return decodeTokenAccountAmount(res.value.data);
    },
  };
}

export { AKT_MINT, USDC_MINT };
