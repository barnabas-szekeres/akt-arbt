# Akash Network (`AKT`) Cross-Chain Arbitrage & Protocol Research

End-to-end research suite and automated execution engine for capturing cross-chain price premiums between **Centralized Exchanges / Akash Mainnet (`akashnet-2`)** and **Solana Mainnet (`mainnet-beta`)** via the one-way **Akash Sink Bridge**, alongside empirical scanners for **Provider Bid-Engine GPU Underpricing** and **Burn-Mint Equilibrium (`x/bme`)** dynamics.

---

## 1. Complete Address Registry

### 1.1. Execution Wallets & Exchange Endpoints

Your own wallets and key locations are **not** stored in the repository. They live in `.env`
(git-ignored; start from [`.env.example`](.env.example)), so each environment has its own file.

| Role | Variable | Notes |
|---|---|---|
| **Akash execution wallet** | `AKASH_ADDRESS` | Signed with keyring key `AKASH_KEY_NAME` (backend `AKASH_KEYRING_BACKEND`). Live runs refuse to start if the keyring address differs. |
| **Solana execution wallet** | `SOLANA_ADDRESS` | Keypair file `SOLANA_KEYPAIR` (`0600`). Its `AKT` / `USDC` token accounts are derived; `node tools/solana_wallet.mjs` prints them. |
| **USDC return destination** | `RETURN_USDC_TO` | For example your Coinbase "USDC on Solana" deposit address. Its token account is created on first use. |
| **Coinbase API key** | `COINBASE_KEY_FILE` | CDP key JSON (`0600`), ECDSA, view + trade + transfer. |

The addresses in 1.2 - 1.4 are public protocol constants. The three the code uses (`AKT_MINT`,
`USDC_MINT`, `SINK_PROGRAM_ID`) and `AKASH_CHAIN_ID` default to mainnet and can be overridden in `.env`.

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

## 2. Arbitrage Bot (`tools/sink_arb_bot.mjs`)

### 2.1. Economic Thesis

The Akash Sink Bridge (`x/sink`) is a **one-way** bridge from `akashnet-2` to Solana with a protocol
minimum of **1,000 AKT**, zero protocol fee and a measured mint latency of **~134 seconds (median)**.
Because supply can only flow from Akash to Solana, buy pressure on the Solana pools periodically opens a
premium over centralized exchanges.

The premium is **not persistent**. In the logs it ranged from **+2.9% to -1.5%** within a day and moved
by 0.8 - 1.0% inside a single minute more than once. Whether a round trip pays depends on your real
Coinbase taker fee (the bot reads it from your account) and on how long the Coinbase withdrawal takes.

### 2.2. Modes

| Mode | What it does |
|---|---|
| *(default)* / `--wait-for-funds` | **Manual cycle.** You bought AKT and withdrew it to Akash yourself; the bot bridges, sells and returns the USDC. Needs `--ref-price` (your real all-in cost) for a live run. |
| `--auto` | **Watches Coinbase.** Buys with a Fill-Or-Kill limit order only when the whole round trip is profitable, withdraws to Akash and runs the cycle. Without `--execute` this is **shadow mode**: signals are logged to `reports/data/signals.csv`, nothing is bought. |
| `--swap-only` | Sells AKT already in the Solana wallet. A live run needs an explicit floor decision. |
| `--resume` | Continues the unfinished cycle from the state file. |
| `--abandon-cycle` | Retires a cycle you settled by hand. |

Without `--execute` everything is a dry run: nothing is bought, broadcast or written.

### 2.3. One State Machine

Every mode runs on the same resumable machine (`tools/cycle.mjs`); a resumed run executes exactly the
same code as a fresh one.

```text
BUY_SUBMITTED -> BUY_FILLED -> WITHDRAW_SUBMITTED -> FUNDS_ON_AKASH -> DEPOSIT_SIGNED
   (auto mode only)                                  ^ manual mode enters here
-> DEPOSIT_COMMITTED -> MINT_CONFIRMED -> SWAP_SUBMITTED -> SWAP_COMPLETED -> RETURN_SUBMITTED -> DONE
                        ^ swap-only enters here
plus ABORTED (nothing was bought) and HALTED_NEEDS_OPERATOR
```

Before every side effect the bot persists the key that later identifies it, and on resume it looks
that key up instead of repeating the action:

| Step | Persisted first | Decided by | Never |
|---|---|---|---|
| Coinbase buy | `client_order_id`, pre-buy balance | order list + balance change | re-submitting a stale order |
| Withdrawal | `idem` key, pre-withdraw Akash balance | Coinbase tx list, Akash balance increase | a new `idem` |
| Bridge deposit | tx hash, signed bytes, account sequence, timeout height | tx lookup by hash, account sequence | signing with a fresh sequence |
| Swap / USDC return | signature, raw tx, `lastValidBlockHeight` | signature status, finalized block height | a second live attempt |

This is tested by killing the process at every single external call, before and after the effect,
and checking that exactly one buy, withdrawal, deposit, swap and return happened.

### 2.4. The Profitability Rule and the Capital Floor

One rule is used for the buy trigger and again at the gate before the one-way deposit:

```text
solana_quote * (1 - cushion)  >=  cost (+ required profit)
```

- **cost** is the real all-in cost: in `--auto` the actual Coinbase fill including the fee, priced at
  entry as if the whole order filled at the limit price; in manual mode `--ref-price * amount`.
- **cushion** (`--cushion-bps`, default 1%) absorbs an adverse move during the withdrawal and bridge.
- The **floor** for the swap is the cost. The swap is signed only if its on-chain minimum output
  (`--slippage-bps`, default 0.5%) is at or above the floor; otherwise the bot waits and re-quotes.
  Because cushion >= slippage, "gate passed" implies "swap sendable at an unchanged quote".
- The floor is never lowered automatically. When the gate or the floor stays closed past the time
  limit the bot halts with the AKT untouched (on Akash before the deposit, in the Solana wallet after).

### 2.5. Auto Mode

1. **Start-up:** key permissions, fee tier, product status, bridge health, and the *no-inventory
   invariants* (no AKT on Coinbase beyond dust, none on Akash beyond the gas reserve, none on Solana,
   Coinbase USDC below 2x the order). Any leftover means an earlier cycle is unfinished and blocks buying.
2. **Watch:** Coinbase ask depth every second, Jupiter quote every 2.5 s, bridge health every 30 s.
   A signal needs `--confirm-ticks` consecutive profitable looks and a last-look quote.
3. **Buy:** FOK limit at the deepest ask level needed; all-or-nothing, so no sub-minimum remainder.
4. **Withdraw:** exactly the bridge amount, as soon as the fill is available.
5. **Gate, deposit, mint, swap, return:** as in 2.3 / 2.4.

Speed: book polling 1 s, arrival check 2 s, deposit inclusion 1 s, mint watch 1.5 s, swap
rebroadcast every 2 s. Two things cannot be made faster: Coinbase's withdrawal processing and the
bridge's ~134 s.

---

## 3. Repository Structure

```text
.
├── README.md
├── .env.example                           # Settings template: wallets, key locations, endpoints, network
├── .agents/skills/                        # Agent skills: akash, akash-provider, akash-node, coinbase-for-agents
├── .claude/skills/                        #   links to the above for Claude Code (opencode reads .agents/skills)
├── reports/
│   ├── 01-sink-bridge-arbitrage.md        # Sink bridge protocol audit & latency/flow analysis
│   ├── 02-bme-provider-execution.md       # BME (AEP-76) & provider GPU underpricing findings
│   ├── 03-sink-arb-bot-playbook.md        # Operational runbook (Hungarian)
│   └── data/                              # price logs, signals.csv, cycle state + journal (git-ignored)
├── dashboard/                             # Read-only web page over the bot's logs (see dashboard/README.md)
└── tools/
    ├── sink_arb_bot.mjs                   # Entry point: wires the modules together
    ├── config.mjs                         # Strict CLI parsing, defaults from the environment
    ├── env.mjs / defaults.mjs             # .env loading, mainnet defaults
    ├── arb_math.mjs                       # Depth VWAP, entry/gate rule, floor (integer math)
    ├── watch.mjs                          # --auto buy trigger
    ├── cycle.mjs                          # The resumable state machine
    ├── state_store.mjs                    # Atomic, locked, per-cycle state + JSONL journal
    ├── bridge_checks.mjs                  # Bridge preconditions, no-inventory invariants
    ├── coinbase.mjs                       # Coinbase client (JWT auth, book, FOK order, send)
    ├── jupiter.mjs                        # Jupiter quote / swap client
    ├── akash.mjs                          # x/sink state, offline-signed deposit, tx lookup
    ├── solana.mjs / sink_layout.mjs       # Bridge PDAs, tx build / send / confirm, decoders
    ├── solana_wallet.mjs                  # Keypair loader, wallet inspector
    ├── coinbase_check.mjs                 # Coinbase readiness check + small live withdrawal test
    ├── price_watch.mjs                    # Coinbase-depth vs Solana premium logger
    ├── sink_state.mjs / sink_latency.mjs / sink_flow.mjs / gpu_market.mjs / gpu_bids.mjs   # research
    └── test/                              # node --test suites (no network, no npm packages needed)
```

---

## 4. Setup & Usage

### 4.1. Prerequisites

1. **Node.js 24** and dependencies: `cd tools && npm install`
   (`@akashnetwork/chain-sdk` is a pinned archive from `akash-network/akash-sink-monitor`: the Sink
   types are not in any published npm version.)
2. **Akash CLI v2.3.0** at `tools/bin/akash-2.3` (or point `AKASH_BIN` at it):
   ```bash
   mkdir -p tools/bin && cd tools/bin
   # macOS (universal):  akash_2.3.0_darwin_all.zip      Linux: akash_2.3.0_linux_amd64.zip
   curl -sLO https://github.com/akash-network/node/releases/download/v2.3.0/akash_2.3.0_darwin_all.zip
   curl -sL https://github.com/akash-network/node/releases/download/v2.3.0/akash_2.3.0_checksums.txt | grep darwin_all
   shasum -a 256 akash_2.3.0_darwin_all.zip      # must match the line above
   unzip -j akash_2.3.0_darwin_all.zip akash && mv akash akash-2.3 && chmod +x akash-2.3
   ```
3. **Keys on this machine:** the Akash key in the keyring (`akash keys add wallet --recover ...`) and
   the Solana keypair file. The bot never creates a wallet by itself.
4. **Settings:** `cp .env.example .env` and fill in your addresses and key locations.
5. For `--auto`: a **Coinbase CDP API key** created with the **ECDSA** algorithm on the default
   portfolio with view + trade + transfer. Restrict it by IP and enable Coinbase's address allowlist
   with only your Akash address. Recommended: a free Jupiter API key (`JUP_API_KEY`) and a dedicated
   Solana RPC (`SOLANA_RPC`).

### 4.2. Commands

```bash
cd tools
npm test                                   # unit + crash-injection tests

# Coinbase readiness (read-only), then a tiny real buy + withdrawal that measures latency and fees
node coinbase_check.mjs
node coinbase_check.mjs --live-test-akt 3 --execute

# Shadow mode: log every buy signal and what it was worth after withdrawal + bridge time
node sink_arb_bot.mjs --auto --amount-akt 1000 --withdraw-latency-sec 300

# Live auto mode, one cycle, hard cap on the buy
node sink_arb_bot.mjs --auto --execute --amount-akt 1000 --max-usdc-per-cycle 450

# Manual cycle: rehearse, then run once the AKT has arrived
node sink_arb_bot.mjs --amount-akt 1330 --ref-price 0.37594
node sink_arb_bot.mjs --execute --wait-for-funds --amount-akt 1330 --ref-price 0.37594

# Continue / inspect an unfinished cycle (without --execute it only describes the next step)
node sink_arb_bot.mjs --resume
node sink_arb_bot.mjs --execute --resume

# Sell AKT that is already on Solana, never below 500 USDC in total
node sink_arb_bot.mjs --execute --swap-only --amount-akt max --min-usdc-out 500

# Stop new buys without interrupting a cycle in flight
touch ../reports/data/STOP
```

Another environment: `ARB_ENV_FILE=../.env.testnet node sink_arb_bot.mjs ...`

Exit codes: `0` done, `1` error (state is saved; continue with `--resume`), `2` halted and waiting
for you, `64` invalid arguments.

### 4.3. Dashboard

`dashboard/` is a token-protected, read-only page that shows sales, realised profit, the running
cycle and the premium history from the bot's log, journal and signal files. It holds no keys and
cannot act on the bot.

```bash
cd dashboard
pnpm install && pnpm build
node server/server.mjs --new-token         # prints the login token once
pnpm start                                 # http://127.0.0.1:8787
```

The bot's output has to go to `reports/arb_bot_live.log` for the status and the premium chart.
Details, settings and how to publish it privately: [dashboard/README.md](dashboard/README.md).
