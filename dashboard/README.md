# Dashboard

A read-only web page for the Sink arbitrage bot: how many sales happened, how much profit was
realised, where the money of the running cycle is, and how far the market is from a buy signal.
The page is in Hungarian.

It works from the files the bot already writes. It does not talk to Coinbase, Akash or Solana,
it cannot start, stop or change anything, and it never opens a key file or the bot's `.env`.

```text
dashboard/
├── server/            zero-dependency Node server: reads the logs, serves the JSON API and the built page
│   ├── server.mjs
│   └── lib/           config, token login, incremental log reader, journal replay, summary
├── src/               the page: React + shadcn/ui components, bundled with Vite
├── test/              node --test suites; fixtures are produced by the bot's real state machine
└── dist/              built page (git-ignored)
```

## What it reads

| File | Used for |
|---|---|
| `reports/arb_bot_live.log` | bot status, latest evaluation, premium history, recent log lines |
| `reports/data/arb_state.journal.jsonl` | every cycle: cost, proceeds, net, durations, transaction ids |
| `reports/data/arb_state.json` | the cycle in flight (the settings it was started with) |
| `reports/data/signals.csv` | shadow-mode signals and their follow-up prices |
| `reports/data/price_log_v2.csv` | premium history when the bot itself logged none |
| `reports/data/STOP`, `arb_state.json.lock` | existence only |

The bot's log is whatever its output was redirected to; the default name above is the one the
playbook uses. Start the bot with `... >> ../reports/arb_bot_live.log 2>&1`.

## Run it

```bash
cd dashboard
pnpm install
pnpm build                              # builds the page into dist/
node server/server.mjs --new-token      # writes dashboard/.env (mode 600) and prints the login token once
pnpm start                              # http://127.0.0.1:8787
```

Only `pnpm start` has to keep running, and it needs nothing but Node: the server has no npm
dependencies, so a machine without pnpm can run a `dist/` built elsewhere.

Settings come from the environment or from `dashboard/.env` (see `.env.example`):

| Variable | Default | Meaning |
|---|---|---|
| `DASHBOARD_TOKEN` | none, required | Login token, at least 24 characters |
| `DASHBOARD_PORT` | `8787` | Port to listen on |
| `DASHBOARD_HOST` | `127.0.0.1` | Address to listen on; local-only by default |
| `ARB_REPORTS_DIR` | `../reports` | The bot's reports folder |
| `ARB_LOG_FILE` | `<reports>/arb_bot_live.log` | The bot's log file |
| `ARB_STATE_FILE` | `<reports>/data/arb_state.json` | Same variable the bot uses, if you moved the state file |
| `DASHBOARD_COOKIE_SECURE` | off | Set to `1` to always mark the login cookie `Secure` |

## On the Boat sandbox

Keep the server on `127.0.0.1` and let Boat publish it behind its own token and HTTPS:

```bash
boat host <sandbox-id> 8787 --localhost     # private (token-gated) URL; do not pass --public
```

Port 80 is not needed for this, and binding it would require root. If you want it anyway, set
`DASHBOARD_PORT=80` and run the server with the privilege to bind low ports.

Do not set `DASHBOARD_HOST` to a public address on a machine that is reachable from the
internet over plain HTTP: the login token would travel unencrypted.

## What protects it

- Every data request needs the token. The browser gets an `HttpOnly` cookie derived from the
  token, valid for 30 days; a new token signs every browser out. Ten wrong tokens lock the
  login for a minute.
- The server answers `GET` requests and the login only. There is nothing to write to.
- The API response is built field by field. Signed transactions, idempotency keys and order ids
  from the journal are dropped when the files are read.
- Log lines shown on the page are filtered: URLs keep only their host (RPC providers put API
  keys into the path or query), tokens, JWTs and PEM blocks are replaced, wallet addresses are
  shortened. Transaction ids stay whole so they can be looked up.
- The page loads nothing from other sites; fonts are bundled.

## What the numbers mean

- **Sale**: a cycle whose swap on Solana was confirmed.
- **Realised profit**: swap proceeds minus the all-in purchase cost (Coinbase fill plus fee), as
  the bot records it. On-chain fees of a few cents per cycle are not included. A sale whose cost
  is unknown (a `--swap-only` run without `--ref-price`) is counted as a sale but left out of
  the profit, and the page says so.
- **Premium**: the bot's own figure, the Solana quote against the worst-case purchase cost.
- **Signal level**: the premium at which the bot buys, from its cushion and minimum profit.
- The period switch scopes everything except the two "now" panels (market, running cycle).

## Development

```bash
pnpm test                                # server tests (no network)
pnpm demo /tmp/arb-demo halted           # made-up data: watching | in-flight | halted
ARB_REPORTS_DIR=/tmp/arb-demo DASHBOARD_TOKEN=local-preview-token-000000 pnpm start
pnpm dev                                 # page with hot reload on :5173, API calls go to :8787
```

Components in `src/components/ui/` are generated by shadcn (`pnpm dlx shadcn@latest add <name>`).
