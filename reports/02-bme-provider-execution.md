# AKT Anomália Research — 02. jelentés: BME, Provider/GPU, végrehajtási készültség

**Dátum:** 2026-12-05 20:15 UTC
**Státusz:** Sink-árfigyelő fut; végrehajtási lánc validálva

---

## 1. BME (Burn-Mint Equilibrium) — elemzés

### 1.1. Mit találtunk

- A `x/bme` modul **nyilvános burn-mint csere**: `tx bme mint-act`, `burn-act`, `burn-mint`.
- Árazás **oracle-alapú**: AKT/USD aggregált ár (5s TWAP, 1.5%-os max lépés/deviation, 30s staleness, min 1 ár-forrás a 2 közül).
- **ACT (uact) = Akash Compute Token**: $1-ra pegel, soulbound compute credit (AEP-76, Final, 2026-03-23).
- Élő paraméterek:
  - `mint_spread_bps: 25` (0.25%) — AKT→ACT
  - `settle_spread_bps: 0` — ACT→AKT (díjmentes!)
  - min mint: 10 ACT
- Élő állapot:
  - **CR = 0.9305** → `mint_status_warning` (halt 0.90, warn 0.95)
  - Vault: 278 075 ACT + 689 506 AKT; remint credit: 389 506 AKT
  - Bruttó ACT-kibocsátás: 2 113 408 ACT; visszaégetve: 1 866 656 ACT

### 1.2. Van-e kihasználható rés?

| Hipotézis | Eredmény |
|---|---|
| Oracle vs piaci ár arbitrázs | Oracle = $0.37535 vs piac $0.3753 — **nincs rés**; frissítés pár másodperces |
| ACT $1 alatti vásárlása → 0%-os settle | **ACT nem kereskedhető**: soha nem hagyta el az Akash láncot (Osmosis IBC-kínálat 0); soulbound modell |
| CR-csapda (0.90 alatt halt) | Rendszerszintű kockázat, nem közvetlen profit; figyelendő |
| Rounding/truncation | TruncateInt a felhasználó ellen dolgozik (dust a vaultba), nem kihasználható |

**Következtetés:** a BME jelenleg **zárt rendszer**, közvetlen token-arbitrázs nincs. Figyelőlistára kerül: (a) ha az ACT valaha IBC-vel DEX-re kerül és $1 alá esik → azonnali 0%-os settle-arb; (b) CR 0.90 alá esése → ACT-mint stop, rendszerkockázat.

---

## 2. Provider/bid-engine — GPU-alulárazás

### 2.1. Kódalapú megfigyelés

A bid-engine (`bidengine/pricing.go`) árazása **lineáris skálázás** CPU / memória / storage / endpoint / IP dimenziókon. **A GPU-nak nincs önálló árazási dimenziója** – a GPU csak attribútum-match a providernél. Ha egy provider nem árazza fel a GPU-t (csak memóriát/CPU-t számol), a GPU-s lease-ek drasztikusan alulárazottak lesznek.

### 2.2. Élő mérések (216 GPU-lease, 1500 lease-es minta)

| GPU-modell | Min $/GPU/óra | Medián | Piaci referencia |
|---|---|---|---|
| A100 40GB | **$0.105** | $0.220 | $1–2 |
| B300 (Blackwell) | **$0.307** | $0.345 | $5–10 |
| RTX 3090 | $0.165 | – | $0.3–0.5 |
| RTX 4000 Ada | $0.143 | – | $0.2–0.4 |
| V100 32GB | $0.245 | – | $0.5–1 |
| „wildcard" GPU | **$0.011** | $0.160 | gyakorlatilag ingyen |

**Értelmezés:** 10–30× alulárazás a nagy GPU-ken. Ez nem protokollhiba, hanem **provider-árazási hiba**, amit tenant oldalról le lehet fölözni (olcsó GPU-bérlés, saját workloadra vagy továbbértékesítésre). Fontos fenntartások: egy részük lehet zombi/elavult lease, a valós kihasználhatóságot élő deployment-tel kell validálni (következő lépés).

### 2.3. Élő bid-teszt

114 nyitott GPU-orderből csak **1 nyitott bid** volt a pillanatnyi snapshotban – a bid-ek blokkon belül elkelnek, ezért snapshotból nem mérhető. Élő deployment-teszt szükséges (lásd 4.3).

### 2.4. Élő deployment-teszt eredménye — blokkolva (és miért fontos ez)

A teszt-deployment (A100, max $0.67/óra) létrehozása **nem sikerült**, és közben kiderült egy friss, BME-korszakos szabály:

```
x/deployment/handler/server.go:
  // AKT deposits are only allowed via AccountDeposit (existing deployment)
  if msg.Deposit.Amount.Denom == sdkutil.DenomUakt {
      return nil, v1.ErrInvalidDeposit
  }
```

- **Új deployment letétje csak `uact` (ACT) lehet**; AKT csak meglévő deployment feltöltésére (AccountDeposit).
- Az ACT-hez egyetlen út a BME `mint-act`, aminek **minimuma 10 ACT (~$10)**.
- A 20 AKT-os teszttárca (~$7.5) tehát **még a minimum ACT-verést sem engedi**, így deployment sem hozható létre vele.

Következmény: a GPU-alulárazás kihasználásához **≥10 ACT** (≈27-30 AKT) szükséges. Ez nem biztonsági rés, de fontos piaci súrlódás (kis tőkével a piac elérhetetlen), és a GPU-teszt a tárca feltöltése után újrapróbálható.

---

## 3. Sink arbitrázs — végrehajtási készültség

### 3.1. Eszközkészlet (validálva)

| Elem | Állapot |
|---|---|
| `akash` v2.3.0 binary (sink CLI-vel) | ✅ `tools/bin/akash-2.3` |
| Tárca elérés (keyring-test, `wallet`) | ✅ `akash16le30...3sk0` |
| MsgSink tx építés | ✅ `tx sink deposit <solana-dest> <amount>` |
| Aláírás + kódolás | ✅ sign + `tx encode` |
| Élő szimuláció | ✅ lefutott: **79 914 gas**, várt „insufficient funds" hiba |
| Gázköltség | ~0.004 AKT / letét (0.05 uakt/gas) |

### 3.2. A tranzakciós lánc (élesben)

```
CEX vétel (Gate/KuCoin API) → AKT kivétel az akash16... címre
→ akash tx sink deposit <solana-wallet> <1000+ AKT>
→ reporter quorum (medián 134s) → Solana mint az ATA-ba
→ Jupiter swap AKT→USDC (executable ~$0.385)
→ USDC vissza CEX-re → eladás
```

### 3.3. Élő P&L (2026-12-05 20:14 UTC)

| Tétel | Érték |
|---|---|
| Gate ask | $0.3770 |
| Jupiter executable (1000 AKT) | $0.38506 (impact 1.10%) |
| **Bruttó prémium** | **+2.14%** |
| **Nettó / 1000 AKT** | **≈ $6.85** |

### 3.4. Korlátok

1. **Minimum letét: 1000 AKT** — a 20 AKT-os tárca ehhez kevés; éles teszthez ≥1000 AKT + gas szükséges.
2. **Solana mélység**: 5000 AKT felett az executable ár a CEX-ár alá esik → a sweet spot 1000–2000 AKT/húzás.
3. **Napi forgalom**: 2–8 híd-tranzakció/nap (~40–60k AKT) → a kapacitás korlátozott, de van tér.
4. **Refund ablak**: ha a mint meghiúsul (ritka), a refund 72 órás challenge után, FIFO-ban megy vissza.
5. **Pause guardian**: a híd bármikor felfüggeszthető governance-oldalról (üzemeltetési kockázat).

---

## 4. Következő lépések

- [ ] Árfigyelő 24–48h adatgyűjtés (fut, 45s minta)
- [ ] GPU-deployment teszt: **blokkolva** – ≥10 ACT szükséges (BME min mint); tárca-feltöltés után újrapróbálható
- [ ] Sink éles teszt: ehhez a felhasználó döntése kell ≥1000 AKT finanszírozásról
- [ ] CEX API integráció (Gate/KuCoin kulcsok) az execution scripthez
- [ ] Napi riport-automatizálás a monitor adataiból

---

*Mellékletek: `reports/data/gpu_scan.json`, `reports/data/price_log.csv`, `tools/gpu_market.mjs`, `tools/gpu_bids.mjs`, `tools/bin/akash-2.3`.*
