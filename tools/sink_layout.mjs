// Pure decoders for Akash Sink bridge data. No dependencies, no I/O.
//
// Account layouts follow contracts/solana/programs/akt/src/state.rs in akash-network/node.

import { createHash } from "node:crypto";

const B58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

/** Base58 (Bitcoin alphabet), as used for Solana addresses and signatures. */
export function base58Encode(bytes) {
  let n = 0n;
  for (const b of bytes) n = (n << 8n) | BigInt(b);
  let out = "";
  while (n > 0n) {
    out = B58_ALPHABET[Number(n % 58n)] + out;
    n /= 58n;
  }
  for (const b of bytes) {
    if (b !== 0) break;
    out = `1${out}`;
  }
  return out;
}

/** Cosmos tx hash: upper-case hex SHA-256 of the raw transaction bytes. */
export function txHashFromBase64(txBytesB64) {
  return createHash("sha256").update(Buffer.from(txBytesB64, "base64")).digest("hex").toUpperCase();
}

/**
 * TransferStatus PDA:
 *   8 discriminator | 4 owner_len + owner | 8 height | 8 sequence | 8 proof_height |
 *   8 resolved_at_slot | 1 outcome tag | Minted { 8 amount, 32 recipient } or Voided { 1 reason }
 * Returns null when the account is too short to be a resolved status.
 */
export function decodeTransferStatusAccount(data) {
  const buf = Buffer.from(data);
  if (buf.length < 12) return null;
  let o = 8;
  const ownerLen = buf.readUInt32LE(o);
  o += 4;
  if (ownerLen > 128 || buf.length < o + ownerLen + 33) return null;
  const owner = buf.subarray(o, o + ownerLen).toString("utf8");
  o += ownerLen;
  const height = buf.readBigUInt64LE(o);
  o += 8;
  const sequence = buf.readBigUInt64LE(o);
  o += 8;
  const proofHeight = buf.readBigUInt64LE(o);
  o += 8;
  const resolvedAtSlot = buf.readBigUInt64LE(o);
  o += 8;
  const tag = buf[o];
  o += 1;
  const common = {
    owner,
    height: height.toString(),
    sequence: sequence.toString(),
    proofHeight: proofHeight.toString(),
    resolvedAtSlot: resolvedAtSlot.toString(),
  };
  if (tag === 0) {
    if (buf.length < o + 40) return null;
    const amount = buf.readBigUInt64LE(o);
    o += 8;
    return {
      outcome: "Minted",
      amountUakt: amount.toString(),
      recipient: base58Encode(buf.subarray(o, o + 32)),
      ...common,
    };
  }
  if (buf.length < o + 1) return null;
  return { outcome: "Voided", voidReason: buf[o] === 0 ? "InvalidRecipient" : "Governance", ...common };
}

/** LaunchConfig PDA: 8 discriminator | 1 bump | 32 | 32 | bridge_enabled flag. */
export function decodeLaunchConfig(data) {
  const buf = Buffer.from(data);
  const offset = 8 + 1 + 32 + 32;
  if (buf.length <= offset) throw new Error("LaunchConfig account is too short");
  return { bridgeEnabled: buf[offset] === 1 };
}

/**
 * BridgeConfig PDA: 8 discriminator | 32 | chain_id (4 len + bytes) | 8 per_transfer_max |
 *   8 daily_mint_cap | vaults (4 len + n * 32) | 8 mint_day | 8 minted_today
 * The daily counter only counts if it belongs to the current UTC day.
 */
export function decodeBridgeConfig(data, nowMs) {
  const buf = Buffer.from(data);
  let o = 8 + 32;
  const chainLen = buf.readUInt32LE(o);
  o += 4;
  const chainId = buf.subarray(o, o + chainLen).toString("utf8");
  o += chainLen;
  const perTransferMaxUakt = buf.readBigUInt64LE(o);
  o += 8;
  const dailyMintCapUakt = buf.readBigUInt64LE(o);
  o += 8;
  const vaultsLen = buf.readUInt32LE(o);
  o += 4 + vaultsLen * 32;
  const mintDay = buf.readBigUInt64LE(o);
  o += 8;
  const mintedRaw = buf.readBigUInt64LE(o);
  const today = BigInt(Math.floor(nowMs / 86_400_000));
  const mintedTodayUakt = mintDay === today ? mintedRaw : 0n;
  const remaining = dailyMintCapUakt - mintedTodayUakt;
  return {
    chainId,
    perTransferMaxUakt,
    dailyMintCapUakt,
    mintedTodayUakt,
    remainingTodayUakt: remaining > 0n ? remaining : 0n,
  };
}

/** SPL token account (165 bytes): amount is a little-endian u64 at offset 64. */
export function decodeTokenAccountAmount(data) {
  const buf = Buffer.from(data);
  return buf.length === 165 ? buf.readBigUInt64LE(64) : 0n;
}

function parseAttr(value) {
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

/**
 * Pull the canonical transfer id out of a committed MsgSink transaction's events.
 * The id is assigned by the chain (`sequence` is a per-block counter shared by every
 * depositor), so it must be read here and never guessed.
 */
export function parseTransferCreatedEvent(events) {
  const ev = (events ?? []).find((e) => e.type === "akash.sink.v1.EventTransferCreated");
  if (!ev) return null;
  const attrs = Object.fromEntries((ev.attributes ?? []).map((a) => [a.key, parseAttr(a.value)]));
  const id = attrs.id;
  if (!id || typeof id !== "object" || !id.owner || id.height === undefined || id.sequence === undefined) return null;
  return {
    sinkId: { owner: String(id.owner), height: String(id.height), sequence: String(id.sequence) },
    recipient: attrs.recipient !== undefined ? String(attrs.recipient) : null,
    sender: attrs.sender !== undefined ? String(attrs.sender) : null,
    amountUakt: attrs.amount?.amount !== undefined ? String(attrs.amount.amount) : null,
    denom: attrs.amount?.denom ?? null,
  };
}
