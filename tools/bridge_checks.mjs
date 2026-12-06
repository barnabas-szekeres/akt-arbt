// Bridge / wallet preconditions for a Sink transfer, as a pure function. No dependencies.

/** uakt kept in the Akash wallet for transaction fees. */
export const GAS_RESERVE_UAKT = 100_000n;

/**
 * snapshot = {
 *   akState:   { enabled, walletUakt, minPerTxUakt, maxPerTxUakt, acctRemainingUakt, globalRemainingUakt },
 *   solBridge: { bridgeEnabled, perTransferMaxUakt, remainingTodayUakt },
 *   solWallet: { sinkRecipientValid, solLamports },
 * }
 * `requireBalance: true`  -> the AKT to bridge must already be in the Akash wallet (gate, manual mode)
 * `requireBalance: false` -> only the gas reserve must be there (auto mode, before buying)
 */
export function evaluateBridge(snapshot, amountUakt, { requireBalance, minSolLamports }) {
  const { akState, solBridge, solWallet } = snapshot;
  const amount = BigInt(amountUakt);
  const checks = {
    akashSinkEnabled: Boolean(akState.enabled),
    solanaBridgeEnabled: Boolean(solBridge.bridgeEnabled),
    solanaRecipientValid: Boolean(solWallet.sinkRecipientValid),
    amountAboveMin: amount >= akState.minPerTxUakt,
    amountBelowMax: amount <= akState.maxPerTxUakt && amount <= solBridge.perTransferMaxUakt,
    akashQuotaHeadroomOk: amount <= akState.acctRemainingUakt && amount <= akState.globalRemainingUakt,
    solanaCapHeadroomOk: amount <= solBridge.remainingTodayUakt,
    solanaGasEnough: BigInt(solWallet.solLamports) >= BigInt(minSolLamports),
  };
  if (requireBalance) checks.akashBalanceEnough = akState.walletUakt >= amount + GAS_RESERVE_UAKT;
  else checks.akashGasEnough = akState.walletUakt >= GAS_RESERVE_UAKT;
  const failed = Object.entries(checks)
    .filter(([, ok]) => !ok)
    .map(([name]) => name);
  return { ok: failed.length === 0, failed, checks };
}

/**
 * "No inventory anywhere" invariants checked before every automatic buy. In the sequential
 * flow any leftover AKT means an earlier cycle is unfinished, so buying again would stack a
 * second position on top of it. Returns the list of violated rules (empty = safe to buy).
 */
export function inventoryViolations({
  cbAktUakt,
  cbAktDustMaxUakt,
  akashWalletUakt,
  sinkMinUakt,
  solAktUakt,
  cbUsdcMicro,
  orderNotionalMicro,
  allowLargeUsdcBalance = false,
}) {
  const out = [];
  if (cbAktUakt > cbAktDustMaxUakt) {
    out.push(`Coinbase already holds ${cbAktUakt} uakt (more than dust): an earlier buy was not withdrawn`);
  }
  if (akashWalletUakt >= sinkMinUakt) {
    out.push(`the Akash wallet already holds a bridgeable amount (${akashWalletUakt} uakt): an earlier cycle is unfinished`);
  }
  if (solAktUakt >= 1_000_000n) {
    out.push(`the Solana wallet already holds ${solAktUakt} uakt: an earlier cycle has not been sold`);
  }
  if (!allowLargeUsdcBalance && cbUsdcMicro >= 2n * orderNotionalMicro) {
    out.push(
      `Coinbase USDC balance (${cbUsdcMicro} micro) could fund two orders; keep less than 2x the order size there ` +
        `or pass --allow-large-usdc-balance`,
    );
  }
  return out;
}
