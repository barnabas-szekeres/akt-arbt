# Akash Network (`AKT`) Cross-Chain Arbitrage & Protocol Research

End-to-end research suite and automated execution engine for capturing cross-chain price premiums between **Centralized Exchanges / Akash Mainnet (`akashnet-2`)** and **Solana Mainnet (`mainnet-beta`)** via the one-way **Akash Sink Bridge**, alongside empirical scanners for **Provider Bid-Engine GPU Underpricing** and **Burn-Mint Equilibrium (`x/bme`)** dynamics.

---

## 1. Complete Address Registry

### 1.1. Execution Wallets & Exchange Endpoints

| Network / Role | Address | Notes / Key Location |
|---|---|---|
| **Akash Execution Wallet (`akashnet-2`)** | `akash16le30qkuxetmv3v4sax48yl5qts95qvm6k3sk0` | Local keyring (`~/.akash/keyring-test`, key: `wallet`) |
| **Solana Execution Wallet (`mainnet-beta`)** | `93UVJDRPRGdJp88XtnLQ26Gaj6SWmTNE5g27fYnPcx2F` | Local keypair (`~/.akash/solana-wallet.json`, `0600`) |
| **Solana Execution Wallet — `AKT` ATA** | `5g9kSbAwFL7GxTJwgZs7iRDtt6Wu3LpikYXAsFGb3dUP` | Associated Token Account for bridged SPL `AKT` |
| **Solana Execution Wallet — `USDC` ATA** | `ALBLaq5ZeF4YHTmBYtjbEMEtkkGfWekG5voWNTRLEhND` | Associated Token Account for swapped `USDC` |
| **Coinbase Solana `USDC` Deposit Address** | `9WM1yLPu6rj5TRkHChyWrUmpt4ZYazs17rqd289a9q8g` | Automated `USDC` return destination (`--return-usdc-to`) |
| **Coinbase Solana `USDC` Deposit ATA** | `4c611Q4mUzNQFZhtUodJzUKU429tDtHshc8SE2F5CT7S` | Derived SPL `USDC` ATA for the Coinbase deposit owner |

### 1.2. Akash Sink Bridge (`x/sink` & Solana `akt` Program)

| Component | Address / Identifier | Description |
|---|---|---|
| **Akash `x/sink` Module Escrow Account** | `akash1r9ut4ukp207nhumr8uaykyh6v7p9qlwxmcf48p` | Holds 1:1 locked native `uakt` backing Solana SPL `AKT` |
| **Akash `x/sink` Pause Guardian** | `akash1aagclq778tq4ga0lke3wrd3mgw0rt3cc6670dp` | Authorized pause guardian on `akashnet-2` |
| **Solana Sink Bridge Program ID** | `98inUHb5mMaHWQZ9ut9PGrnmkMpncLZWWAyFwxCWagME` | Verifies ICS-23 proofs and mints SPL `AKT` |
| **Solana ICS-07 Light-Client Program ID** | `2dTK4NwEkv3gyY5dZnG4TuDYFMoNYQYrBqEGwTSmEmKr` | Tendermint light client tracking `akashnet-2` headers |
| **Solana `LaunchConfig` PDA (`["config"]`)** | `CrqN7CazqUVR5R3jbuDSiPQ94fUAdDsq3qkY9VNrviu6` | Stores `bridge_enabled` flag and mint bump |
| **Solana `BridgeConfig` PDA (`["bridge"]`)** | `4BdSsXr4jQGY7kDXB7Jhjs3RFySBLN1z5WN4S54sBsB4` | Stores daily mint caps (`1M` per tx / `10M` per UTC day) |
| **Solana Squads Multisig Vault** | `H2sXJRVW3SnTdFGjTXpGSsVKN2HnDaKc6xLRomS36H3U` | Operator governance & emergency pause authority |
| **Solana `AKT` SPL Token Mint** | `5d3fjPDdkYbtYcAMR9PC2TANaEyhzuyP8JxTEwqjVgBZ` | Bridged `AKT` on Solana (6 decimals) |
| **Solana `USDC` SPL Token Mint** | `EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v` | Native Circle `USDC` on Solana (6 decimals) |
| **Solana Primary `AKT/USDC` Pool (Orca)** | `FuC4yg1UkA4PMqnxp3pjptBnRpbLfCRrJ3jwbwtp77V5` | Orca Whirlpool (~$394k TVL) |
| **Solana Secondary `AKT/USDC` Pool (Raydium)** | `Eive3FJ6Xh4ERCwuBtBotNaenMQ7VJw7qAnne5MMmAHu` | Raydium CLMM (~$85k TVL) |

### 1.3. Akash `x/sink` Reporter Quorum (4-of-5, `threshold = 0.667`)

- `akash143fcawq9lx8qyn4vd2tft49md4896hfv2ftatx`
- `akash14y28xhcea9zd4nx3ah0755arrhakhnczahzwkc`
- `akash15cx0kl8q6k4dcxnwkwy8magmj2y2v8dg7utdun`
- `akash15yh3q930msu0ztw6xyqhv0fux9rwvgmgkzvpv0`
- `akash1gc3jzaujxz8z8vj702len9uyr7vx0u3puqyx5t`

### 1.4. Akash Oracle (`x/oracle`) & IBC Denominations

| Component | Identifier |
|---|---|
| **Oracle Price Feed Source #1** | `akash1nc5tatafv6eyq7llkr2gv50ff9e22mnf70qgjlv737ktmt4eswrqyagled` |
| **Oracle Price Feed Source #2** | `akash1436kxs0w2es6xlqpp9rd35e3d0cjnw4sv8j3a7483sgks29jqwgst0v7cu` |
| **Osmosis (`channel-1`) `uakt` IBC Denom** | `ibc/1480B8FD20AD5FCAE81EA87584D269547DD4D436843C1D20F15E00EB64743EF4` |
| **Osmosis (`channel-1`) `uact` IBC Denom** | `ibc/76351FA8FA49F3C74694F70B77D8CFC3603088BA01351C7BB32CE8C104547474` |

---

## 2. Arbitrage Bot Architecture & Execution Logic (`tools/sink_arb_bot.mjs`)

### 2.1. Economic Thesis

The Akash Sink Bridge (`x/sink`) is a **one-way** bridge from `akashnet-2` to Solana (`mainnet-beta`) with a protocol-enforced minimum transfer size of **1,000 AKT** (`1,000,000,000 uakt`), zero protocol fee, and an empirical end-to-end mint latency of **134 seconds (median)**. Because supply can only flow from Akash to Solana in ≥1,000 AKT increments and cannot be unwrapped back to Akash via the contract, organic buy pressure on Solana DEXs (Orca Whirlpool / Raydium CLMM) or CEX price drops periodically create a **+1.6% to +2.9% executable premium** on Solana.

### 2.2. Five-Stage Execution State Machine

`tools/sink_arb_bot.mjs` implements a fault-tolerant, resumable state machine across Akash and Solana:

```text
[1. PREFLIGHT & 12-POINT GUARD]
       │
       ▼
[2. AKASH MsgSink DEPOSIT] ──► Persists canonical TransferId (owner/height/sequence)
       │
       ▼
[3. SOLANA PDA MINT WATCHER] ──► Polls TransferStatus PDA (~134s median latency)
       │
       ▼
[4. JUPITER v1 SWAP (AKT -> USDC)] ──► Enforces capital protection floor & priority fee cap
       │
       ▼
[5. AUTOMATED USDC RETURN] ──► Idempotently creates CEX USDC ATA & transfers proceeds
```

#### Stage 1: Preflight & 12-Point Safety Guard (`PREFLIGHT`)
Before any transaction is signed or broadcasted, the bot concurrently queries Akash ABCI (`x/sink/State`, `x/sink/Params`, `x/sink/Account`), Akash Bank balances, Solana `LaunchConfig` & `BridgeConfig` PDAs, CEX orderbooks (Coinbase, Gate.io, KuCoin), and a live **Jupiter v1 Swap Quote** for the exact target `uakt` amount. Execution proceeds only if all 12 invariants hold:
1. `akashSinkEnabled`: `x/sink` `params.enabled == true`.
2. `solanaBridgeEnabled`: Solana `LaunchConfig.bridge_enabled == true`.
3. `solanaRecipientValid`: Verifies on-chain that the Solana recipient pubkey lies on the ed25519 curve, is owned by the System Program, is non-executable, and that its `AKT` ATA is either uninitialized (so the relayer's `create_idempotent` CPI creates it rent-free for us) or a valid initialized SPL Token account owned by the recipient. This strictly mirrors `contracts/solana/programs/akt/src/instructions/mint_transfer.rs::accepts_recipient`, **eliminating any risk of `Voided / InvalidRecipient`** and the 72-hour refund challenge window.
4. `amountAboveMin`: `amountUakt >= 1,000,000,000` (`1,000 AKT`).
5. `amountBelowMax`: `amountUakt <= 1,000,000,000,000` (`1,000,000 AKT`) on both chains.
6. `akashQuotaHeadroomOk`: Remaining per-account daily quota and global daily epoch quota on Akash cover `amountUakt`.
7. `solanaCapHeadroomOk`: Remaining UTC-day mint capacity in Solana `BridgeConfig` (`daily_mint_cap - minted_today`) covers `amountUakt`.
8. `akashBalanceEnough`: Akash wallet balance `>= amountUakt + 100,000 uakt` (`0.1 AKT` gas reserve).
9. `solanaGasEnough`: Solana wallet balance `>= --min-sol-gas` (default `0.008 SOL`) to guarantee the post-mint swap and ATA creation cannot stall for lack of gas.
10. `premiumAboveThreshold`: Executable Jupiter output price exceeds reference buy price by `>= --min-premium-pct` (default `1.2%`).
11. `netProfitAboveThreshold`: Net USD profit after all fees exceeds `>= --min-net-usd` (default `$3.00`).
12. `priceImpactAcceptable`: Jupiter swap price impact is `<= 2.5%`.

#### Stage 2: Akash Sink Deposit & Canonical ID Resolution (`DEPOSIT`)
- Signs and broadcasts `/akash.sink.v1.MsgSink` (`dest_type = DEST_TYPE_SOLANA`) using `akash v2.3.0`.
- Polls `/cosmos/tx/v1beta1/txs/<txhash>` until committed in a block at height $H$.
- Queries `/akash.sink.v1.Query/Transfers` filtered by `owner` at height $H$ to extract the exact canonical `TransferId` (`owner/height/sequence`) and writes `phase: "DEPOSIT_COMMITTED"` to `reports/data/arb_state.json`.

#### Stage 3: Cross-Chain Solana PDA Mint Watcher (`MINT-WATCH`)
- Derives the deterministic Solana `TransferStatus` PDA using the exact seeds from `contracts/solana/programs/akt/src/constants.rs`:
  $$\text{PDA} = \text{findProgramAddress}(\text{["transfer"}, \text{SHA256}(\text{bech32\_data}(\text{owner})), \text{LE64}(\text{height}), \text{LE64}(\text{sequence})\text{]}, \text{SINK\_PROGRAM})$$
- Polls the PDA every 5 seconds with automatic retry on transient RPC errors.
- Decodes the binary `TransferStatus` account layout (`proof_height`, `resolved_at_slot`, `outcome` variant tag `0 = Minted { amount, recipient }`, `1 = Voided { reason }`).

#### Stage 4: Solana Jupiter v1 Swap with Capital Protection Floor (`SWAP-EXEC`)
- Once `Minted` is confirmed, requests a fresh Jupiter v1 quote (`AKT -> USDC`) for the exact minted `uakt` balance.
- **Capital Protection Guard:** Compares the new quote's worst-case slippage output (`otherAmountThreshold`) against `minFloorUsdcMicro` (locked in at deposit time above break-even cost). If market prices collapsed during the ~134s bridge window below the protection floor, the bot aborts the swap rather than realizing a loss, leaving `AKT` safely in the Solana wallet for `--swap-only` execution.
- Builds a `VersionedTransaction` via `https://lite-api.jup.ag/swap/v1/swap` with dynamic compute unit limits and a `veryHigh` priority fee capped at `500,000 lamports` (`0.0005 SOL`), signs with `~/.akash/solana-wallet.json`, and confirms on-chain.

#### Stage 5: Automated USDC Return to Exchange (`USDC-RETURN`)
- When `--return-usdc-to <SOL_ADDRESS>` is provided (e.g., Coinbase Solana `USDC` deposit address `9WM1yLPu6rj5TRkHChyWrUmpt4ZYazs17rqd289a9q8g`), builds an atomic Solana transaction containing:
  1. `createAssociatedTokenAccountIdempotentInstruction` (ensures the destination's `USDC` ATA exists even if it has never held `USDC` on-chain), and
  2. `createTransferCheckedInstruction` for the full swapped `USDC` balance (`6` decimals).
- Confirming this transaction completes the capital loop back to the exchange with `$0` conversion fee on Coinbase.

---

## 3. Repository Structure

```text
.
├── README.md                              # Architecture, address registry, and bot documentation
├── .gitignore                             # Excludes binaries, vendor clones, node_modules, logs, and keys
├── reports/
│   ├── 01-sink-bridge-arbitrage.md        # Sink bridge protocol audit & empirical latency/flow analysis
│   ├── 02-bme-provider-execution.md       # BME (AEP-76) & Provider GPU underpricing findings
│   ├── 03-sink-arb-bot-playbook.md        # Operational runbook for sink_arb_bot.mjs
│   └── data/
│       ├── price_log.csv                  # Live time-series of CEX vs. Solana executable AKT premiums
│       ├── gpu_scan.json                  # Active GPU lease pricing dataset (216 GPU leases)
│       └── gpu_bids.json                  # Live GPU order/bid snapshot
└── tools/
    ├── package.json                       # Node.js dependencies (@cosmjs/*, @solana/web3.js, @solana/spl-token)
    ├── package-lock.json
    ├── sink_arb_bot.mjs                   # End-to-end Akash -> Solana Sink arbitrage execution bot
    ├── solana_wallet.mjs                  # Solana keypair generator, ATA calculator & recipient validator
    ├── price_watch.mjs                    # Continuous CEX/DEX executable spread logger
    ├── sink_state.mjs                     # Direct ABCI reader for x/sink Params, State & Reporters
    ├── sink_latency.mjs                   # Empirical Akash block-time vs. Solana mint-time latency profiler
    ├── sink_flow.mjs                      # Historical x/sink transfer volume & sender concentration analyzer
    ├── gpu_market.mjs                     # Active GPU lease $/GPU/hour scanner
    ├── gpu_bids.mjs                       # Open GPU order bid scanner
    └── test-a100.sdl.yml                  # Reference SDL for A100 GPU deployment testing
```

---

## 4. Setup & CLI Usage

### 4.1. Prerequisites
1. **Node.js 24+** (`cd tools && npm install`)
2. **Akash Node CLI `v2.3.0`** (required for `tx sink deposit`), placed at `tools/bin/akash-2.3`:
   ```bash
   mkdir -p tools/bin
   curl -sL -o /tmp/akash23.zip https://github.com/akash-network/node/releases/download/v2.3.0/akash_2.3.0_linux_amd64.zip
   unzip -j /tmp/akash23.zip akash -d tools/bin/
   mv tools/bin/akash tools/bin/akash-2.3 && chmod +x tools/bin/akash-2.3
   ```

### 4.2. Bot Commands

```bash
cd tools

# 1. Inspect or initialize Solana wallet & verify Sink recipient eligibility
node solana_wallet.mjs

# 2. Dry-Run (simulates Akash MsgSink via REST & builds/signs Solana Jupiter swap without broadcasting)
node sink_arb_bot.mjs \
  --dry-run \
  --amount-akt 1330 \
  --ref-price 0.37594 \
  --return-usdc-to 9WM1yLPu6rj5TRkHChyWrUmpt4ZYazs17rqd289a9q8g

# 3. Live Execution with Auto-Wait (polls every 10s until CEX withdrawal lands, then executes full cycle)
node sink_arb_bot.mjs \
  --execute \
  --wait-for-funds \
  --amount-akt 1330 \
  --ref-price 0.37594 \
  --min-premium-pct 1.2 \
  --min-net-usd 4.0 \
  --return-usdc-to 9WM1yLPu6rj5TRkHChyWrUmpt4ZYazs17rqd289a9q8g

# 4. Resume an in-flight deposit from reports/data/arb_state.json
node sink_arb_bot.mjs --execute --resume --return-usdc-to 9WM1yLPu6rj5TRkHChyWrUmpt4ZYazs17rqd289a9q8g

# 5. Swap-only mode (if AKT is already minted on Solana)
node sink_arb_bot.mjs --execute --swap-only --amount-akt max
```
