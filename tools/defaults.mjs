// Public mainnet values used when an environment variable is not set. No side effects.
// Override any of them in .env (see .env.example) to point the tools at another network.

export const MAINNET_DEFAULTS = Object.freeze({
  AKASH_CHAIN_ID: "akashnet-2",
  AKASH_RPC: "https://rpc.akashnet.net:443",
  AKASH_REST: "https://akash-api.polkachu.com",
  SOLANA_RPC: "https://api.mainnet-beta.solana.com",
  AKT_MINT: "5d3fjPDdkYbtYcAMR9PC2TANaEyhzuyP8JxTEwqjVgBZ",
  USDC_MINT: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
  SINK_PROGRAM_ID: "98inUHb5mMaHWQZ9ut9PGrnmkMpncLZWWAyFwxCWagME",
  COINBASE_PRODUCT: "AKT-USDC",
});

/** Value of a setting: environment first, then the mainnet default, else null. Empty counts as unset. */
export function setting(name, env = process.env) {
  const value = env[name];
  if (value !== undefined && value !== "") return value;
  return MAINNET_DEFAULTS[name] ?? null;
}
