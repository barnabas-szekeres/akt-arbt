# AKT → Solana „Sink" Híd Arbitrázs Bot — Futtatási Playbook

**Script:** `/home/user/AkashResearch/tools/sink_arb_bot.mjs`
**Segédeszköz:** `/home/user/AkashResearch/tools/solana_wallet.mjs`

---

## 1. Tárcák és feltöltési címek

| Lánc | Cím | Kulcsfájl | Jelenlegi egyenleg | Szükséges az éles körhöz |
|---|---|---|---|---|
| **Akash (`akashnet-2`)** | `akash16le30qkuxetmv3v4sax48yl5qts95qvm6k3sk0` | `~/.akash/keyring-test` (`wallet`) | `19.993774 AKT` | **≥ 1000.1 AKT** (már van ~20 AKT, tehát még **+981 AKT** kiutalás kell CEX-ről) |
| **Solana (`mainnet-beta`)** | `93UVJDRPRGdJp88XtnLQ26Gaj6SWmTNE5g27fYnPcx2F` | `~/.akash/solana-wallet.json` (`0600`) | `0 SOL` | **0.01 – 0.02 SOL** (Jupiter swap gáz + USDC ATA rent ~0.00204 SOL) |

> **Fontos:** Az Akash → Solana bridge mintelésekor az AKT Associated Token Account (`5g9kSbAwFL7GxTJwgZs7iRDtt6Wu3LpikYXAsFGb3dUP`) létrehozási költségét (rent) **a híd relayer fizeti**, de a későbbi Jupiter `AKT → USDC` swaphoz és az USDC ATA (`ALBLaq5ZeF4YHTmBYtjbEMEtkkGfWekG5voWNTRLEhND`) megnyitásához kell legalább `0.008–0.015 SOL` a Solana tárcán.

---

## 2. Mit csinál a `sink_arb_bot.mjs` lépésről lépésre?

1. **Preflight & Safety Guard (`PREFLIGHT`):**
   - Lekérdezi az élő Gate.io és KuCoin `AKT/USDT` ask árat (vagy a `--ref-price` kapcsolóval megadott tényleges vételi áradat).
   - Lekérdezi az élő, kivitelezhető **Jupiter v1 quote**-ot (`1000 AKT → USDC`, 1% max slippage-dzsel).
   - Ellenőrzi a 12 biztonsági feltételt:
     - `akashSinkEnabled` (`x/sink` modul aktív)
     - `solanaBridgeEnabled` (Solana `LaunchConfig.bridge_enabled == true`)
     - `solanaRecipientValid` (cím az ed25519 görbén van, System-owned, AKT ATA nem hibás → **kizárja a `Voided/InvalidRecipient` esetet**)
     - `amountAboveMin` (≥ 1000 AKT) és `amountBelowMax` (≤ 1M AKT)
     - `akashQuotaHeadroomOk` és `solanaCapHeadroomOk` (napi 1M/10M plafonokban van elég hely)
     - `akashBalanceEnough` (≥ `amount + 0.1 AKT` gáztartalék)
     - `solanaGasEnough` (≥ `0.008 SOL`)
     - `premiumAboveThreshold` (alapértelmezetten ≥ `1.2%` bruttó prémium)
     - `netProfitAboveThreshold` (alapértelmezetten ≥ `$3.00` nettó profit az összes díj után)
     - `priceImpactAcceptable` (≤ `2.5%` price impact Solanán)
2. **Akash Sink Deposit (`DEPOSIT`):**
   - Aláírja és beküldi az `/akash.sink.v1.MsgSink` tranzakciót az `akash-2.3` CLI-vel.
   - Megvárja a blokkba kerülést, és kinyeri a kanonikus `TransferId`-t (`owner/height/sequence`), majd elmenti a `reports/data/arb_state.json` fájlba.
3. **Cross-Chain Mint Watcher (`MINT-WATCH`):**
   - 5 másodpercenként figyeli a determinisztikus Solana `TransferStatus` PDA-t (`["transfer", sha256(owner), height_le8, sequence_le8]`) és a tárca AKT egyenlegét.
   - Medián **~134 másodperc** alatt detektálja a `Minted` állapotot.
4. **Solana Jupiter v1 Swap (`SWAP-EXEC`):**
   - Friss Jupiter quote-ot kér a megérkezett AKT mennyiségre.
   - **Tőkevédelmi padló (`minFloorUsdcMicro`):** ha a 134 másodperc alatt az ár beesett volna a bekerülési költséged alá, **nem adja el veszteséggel**, hanem hibával megáll, így az AKT a tárcádban marad és bármikor eladható `--swap-only` móddal.
   - Aláírja és beküldi a `VersionedTransaction`-t `veryHigh` prioritási díjjal (max 0.0005 SOL sapkával), majd megvárja a `confirmed` visszaigazolást.
5. **Opcionális USDC visszautalás CEX-re (`USDC-RETURN`):**
   - Ha megadod a `--return-usdc-to <CEX_SOLANA_USDC_DEPOSIT_ADDR>` kapcsolót, a swap után a kapott USDC-t automatikusan visszaküldi a tőzsdei Solana-USDC befizetési címedre.

---

## 3. Parancsok a használathoz

### A) Előellenőrzés és szimuláció (Dry-Run — semmit nem küld be)
```bash
cd /home/user/AkashResearch/tools
node sink_arb_bot.mjs --dry-run --amount-akt 1000
```

### B) Tárca-egyenlegek ellenőrzése
```bash
cd /home/user/AkashResearch/tools
# Solana tárca (SOL, AKT, USDC):
node solana_wallet.mjs

# Akash tárca (AKT):
./bin/akash-2.3 query bank balances akash16le30qkuxetmv3v4sax48yl5qts95qvm6k3sk0 \
  --node https://rpc.akashnet.net:443 --chain-id akashnet-2
```

### C) Éles indítás — Várakozó módban (mielőtt kiutalod a CEX-ről az AKT-t)
Elindíthatod **már a CEX kiutalás előtt**: 10 másodpercenként ellenőrzi az egyenleget és a prémiumot, és amint megérkezik az ≥1000.1 AKT + a ~0.01 SOL gáz, azonnal végrehajtja a kört:
```bash
cd /home/user/AkashResearch/tools
node sink_arb_bot.mjs \
  --execute \
  --wait-for-funds \
  --amount-akt 1000 \
  --min-premium-pct 1.5 \
  --min-net-usd 4.0
```
*(Ha a teljes tárcaegyenleget – pl. 1019.8 AKT – szeretnéd áthidalni, használd az `--amount-akt max` kapcsolót; ha ismert áron vettél CEX-en, add meg a `--ref-price 0.3752` kapcsolót; ha automatikus USDC visszautalást is kérsz a CEX-re, add hozzá a `--return-usdc-to <SOL_USDC_CÍM>` kapcsolót.)*

### D) Megszakadt futás folytatása (`--resume`) vagy csak Solana eladás (`--swap-only`)
```bash
# Ha a bridge deposit már elment, de a folyamatot megszakítottad:
node sink_arb_bot.mjs --execute --resume

# Ha az AKT már a Solana tárcán van, és csak USDC-re akarod váltani:
node sink_arb_bot.mjs --execute --swap-only --amount-akt max
```
