# AKT Anomaly Research — Akash Network

Kutatási projekt az Akash Network (AKT) ökoszisztéma **arbitrázs- és anomálialehetőségeinek** feltárására.
Minden vizsgálat read-only módon indult; a végrehajtási lánc szimulációval validált.

## Fő eredmények (2026-12-05)

### 🥇 1. Élő arbitrázs: Akash → Solana „Sink" híd prémium
- A Solana-oldali AKT **+2.1–2.6%-kal drágább** a CEX-áraknál (Gate/KuCoin ~$0.377 vs Jupiter executable ~$0.385).
- Híd késleltetés: **medián 134 s**; díj 0; min. letét **1000 AKT**.
- Becsült nettó: **~$7 / 1000 AKT kör**, 15–25 perces teljes ciklussal.
- Részletek: [`reports/01-sink-bridge-arbitrage.md`](reports/01-sink-bridge-arbitrage.md)

### 🥈 2. GPU-alulárazás a provider/bid-engine-ben
- A bid-engine-nek **nincs GPU-árazási dimenziója** (csak CPU/mem/storage/endpoint/IP).
- Mért aktív lease-ek: **A100 $0.105–0.22/GPU/óra**, **B300 (Blackwell) $0.31/óra** – piaci ár töredéke.
- Kihasználáshoz **≥10 ACT** kell (BME `mint-act` minimum); az új deploymentek csak ACT-letétet fogadnak el.
- Részletek: [`reports/02-bme-provider-execution.md`](reports/02-bme-provider-execution.md)

### 🥉 3. BME (Burn-Mint Equilibrium) — jelenleg zárt
- ACT $1-ra pegel, **soulbound**, nincs külső piaca (Osmosis IBC-kínálat: 0) → közvetlen arb nincs.
- CR = 0.93 (warning sáv); 0.90 alatt az AKT→ACT verés leáll.
- Figyelendő: ha az ACT valaha DEX-re kerül $1 alatt → 0%-os settle-arb.

## Projektstruktúra

```
AkashResearch/
├── reports/
│   ├── 01-sink-bridge-arbitrage.md      # Sink híd elemzés + élő mérések
│   ├── 02-bme-provider-execution.md     # BME, GPU, végrehajtási készültség
│   ├── 03-sink-arb-bot-playbook.md      # Sink arbitrázs bot teljes futtatási kézikönyv
│   ├── price_watch.out                  # árfigyelő log
│   └── data/
│       ├── price_log.csv                # élő premium idősor (45s minta)
│       ├── arb_state.json               # sink_arb_bot állapotfájl (automatikus resume-hoz)
│       ├── gpu_scan.json                # GPU lease árazás mérés
│       └── gpu_bids.json                # élő bid snapshot
├── tools/
│   ├── bin/akash-2.3                    # akash v2.3.0 (sink CLI-vel!)
│   ├── bin/provider-services-0.17       # provider CLI v0.17.0-rc0
│   ├── sink_arb_bot.mjs                 # ÉLES END-TO-END ARBITRÁZS BOT (Akash -> Sink -> Solana -> Jupiter USDC)
│   ├── solana_wallet.mjs                # Solana tárca generáló és ATA/egyenleg ellenőr
│   ├── sink_state.mjs                   # Sink params/state lekérdezés (ABCI)
│   ├── sink_latency.mjs                 # híd késleltetés mérés
│   ├── sink_flow.mjs                    # híd forgalom elemzés
│   ├── price_watch.mjs                  # CEX/DEX premium figyelő (fut)
│   ├── gpu_market.mjs                   # GPU lease árazás scan
│   ├── gpu_bids.mjs                     # élő bid scan
│   └── test-a100.sdl.yml                # teszt deployment SDL
└── vendor/
    ├── node/                            # akash-network/node (sparse: x/sink, x/bme, x/escrow, x/oracle, ...)
    ├── provider/                        # akash-network/provider (bidengine)
    └── akash-sink-monitor/              # hivatalos monitor (vendor kód + tesztek)
```

## Eszközhasználat

```bash
# Sink élő állapot
cd tools && node sink_state.mjs

# Híd késleltetés
node sink_latency.mjs --n 10

# Árfigyelő (háttérben fut)
setsid nohup node price_watch.mjs --interval 45000 >> ../reports/price_watch.out 2>&1 &

# GPU árazás
node gpu_market.mjs --leases 1500 --orders 1500

# Sink letét tx (élő, ha van ≥1000 AKT + gas)
./bin/akash-2.3 tx sink deposit <solana-dest> 1000000000uakt \
  --from wallet --keyring-backend test \
  --node https://rpc.akashnet.net:443 --chain-id akashnet-2 \
  --gas auto --gas-adjustment 1.5 --gas-prices 0.05uakt -y

# END-TO-END ARBITRÁZS BOT (Dry-run szimuláció)
node sink_arb_bot.mjs --dry-run --amount-akt 1000

# END-TO-END ARBITRÁZS BOT (Éles futtatás, automatikus várakozással a tárca feltöltésére)
node sink_arb_bot.mjs --execute --wait-for-funds --amount-akt 1000 --min-premium-pct 1.5 --min-net-usd 4.0
```

## Tárcák állapota

- **Akash tárca (`akashnet-2`):** `akash16le30qkuxetmv3v4sax48yl5qts95qvm6k3sk0` (keyring-test: `wallet`)
  - Jelenlegi egyenleg: `19.993774 AKT` (a 1000 AKT-os körhöz még **+981 AKT** kiutalás szükséges)
- **Solana tárca (`mainnet-beta`):** `93UVJDRPRGdJp88XtnLQ26Gaj6SWmTNE5g27fYnPcx2F` (`~/.akash/solana-wallet.json`, `chmod 600`)
  - AKT ATA: `5g9kSbAwFL7GxTJwgZs7iRDtt6Wu3LpikYXAsFGb3dUP`
  - USDC ATA: `ALBLaq5ZeF4YHTmBYtjbEMEtkkGfWekG5voWNTRLEhND`
  - Szükséges gáz a Jupiter swaphoz: **~0.01 – 0.02 SOL**
- Részletes futtatási útmutató: [`reports/03-sink-arb-bot-playbook.md`](reports/03-sink-arb-bot-playbook.md)

## Következő döntések

1. **Sink stratégia indítása**: ≥1000 AKT finanszírozás + CEX API kulcsok (Gate/KuCoin) → execution script.
2. **GPU arbitrázs**: ≥10 ACT beszerzése (BME mint) → A100/B300 alulárazott lease-ek kihasználása.
3. **24-48h** prémium-idősor kiértékelése után végleges go/no-go.
# akt-arbt
# akt-arbt
