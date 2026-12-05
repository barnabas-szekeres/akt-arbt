# AKT Anomália Research — 01. jelentés: Akash Sink híd

**Dátum:** 2026-12-05
**Szerző:** kutatási automatizmus (read-only vizsgálatok)
**Státusz:** élő mérések folynak (árfigyelő háttérben fut)

---

## 1. Vezetői összefoglaló

Az Akash → Solana **„Sink" egyirányú híd** jelenleg **végrehajtható arbitrázs-prémiumot** mutat:
a Solana-oldali AKT (SPL mint `5d3fjPDdkYbtYcAMR9PC2TANaEyhzuyP8JxTEwqjVgBZ`) **~2.5–3.5%-kal drágább**, mint a központi tőzsdéken (Gate/KuCoin ~$0.375 vs Solana kivitelezhető ~$0.385).
A híd késleltetése **medián 134 másodperc**, a díja zéró – a szűk keresztmetszet a Solana-oldali likviditás (~$0.4–0.5M összegyűjtve, kis mélység) és a **1000 AKT minimum** átutalási összeg.

**Becsült nettó hozam:** ~$8.4 / 1000 AKT kör (≈2.2%), ciklusidő ~15–25 perc end-to-end (CEX kivétel + bridge + Solana eladás + visszavezetés).
**Korlát:** a Solana pool mélysége miatt ~1000–2000 AKT/húzás a reális sweet spot; 5000 AKT felett a kivitelezhető ár a CEX-ár alá esik, a profit eltűnik.

Aktuálisan **mások is használják** a hidat (1 000 AKT közeli, kerek összegű átutalások = botok), de a napi forgalom alacsony (2–8 tranzakció, ~40–60k AKT/nap), így a lehetőség még nem záródott be.

---

## 2. A híd működése (kódalapú térkép)

### 2.1. Cosmos-oldal — `x/sink` modul (akash-network/node)

Forrás: `vendor/node/x/sink/` (a `node` repo main ága, 2026-12-05)

**Letéti folyamat (`MsgSink`):**
1. A felhasználó `MsgSink`-kel AKT-t utal a `sink` modul-számlára (`akash1r9ut4ukp207nhumr8uaykyh6v7p9qlwxmcf48p`).
2. A tranzakciónak **egyetlen üzenetet** kell tartalmaznia (`ErrDepositNotSole`), a sender aláíró fiók kell legyen.
3. A letét egy `TransferState` rekordot kap (`StatusTransferPending`, `Round: 1`), és bekerül az immutable history-ba.
4. **Napi kvóták (epoch = „day"):**
   - `MaxAmountPerTransfer` — egy átutalás felső korlátja
   - `MaxEpochAmountPerAccount` — cím szerinti napi plafon
   - `MaxTransferAmountPerEpoch` — globális napi plafon
5. Reporterek (5 cím, 66.7% = 4/5 küszöb) consensusból jelentik a Solana-oldali kimenetet.

**Kiegyenlítés/refund:**
- `ReportOutcome` → quorum elérésekor `Minted` vagy `RefundPending` (void) státusz.
- `FinalizeRefund` **szigorú FIFO** sorban (`refundHead`), challenge-ablak lejárta után, `MaxEpochRefund` plafonig; a visszautalás pontosan az eredeti küldőnek megy, egyenleg-egyezőség-ellenőrzéssel (`ErrBalanceMismatch`).
- Governance `VetoVoid` a challenge-ablakban.

**Főnetti paraméterek (élő, 2026-12-05, 29 824 641. blokk):**

| Paraméter | Érték | Megjegyzés |
|---|---|---|
| `enabled` | ✅ igen | |
| `refundsEnabled` | ✅ igen | |
| Min átutalás | **1 000 AKT** | ez a belépési korlát |
| Max átutalás | 1 000 000 AKT | |
| Max napi / cím | 1 000 000 AKT | |
| Max napi globális | 10 000 000 AKT | jelenleg nem szűk (mai használat: 43 632 AKT) |
| Max napi refund | 1 000 000 AKT | |
| Challenge periódus | ~10 perc (duration mező pontosítása folyamatban) | |
| Reporters | 5 cím / 66.7% | 4/5 quorum |

### 2.2. Solana-oldal — `contracts/solana/programs/akt`

Forrás: `vendor/node/contracts/solana/programs/akt/src/instructions/mint_transfer.rs`

- A mint **light-client bizonyíték** alapján történik (`verify_membership`): a Solana program a Tendermint light-clienten keresztül ellenőrzi a Cosmos-store bizonyítékát a transfer kulcsra, benne a címzett és összeg (`ProvenValue::Record`).
- Egyszeri `TransferStatus` PDA (`["transfer", sha256(owner), height_le8, sequence_le8]`) → **replay-védelem**.
- Ha a címzett nem alkalmas (pl. nem-ed25519 kulcs, token-account gond), a transfer `Voided/InvalidRecipient` lesz → Cosmos-oldali refund.
- Solana-oldali napi cap szintén él (`BridgeConfig.next_mint_total`), a nap = Unix-UTC nap.
- **Nincs user-oldali redeem/unwrap út** → valóban egyirányú.

### 2.3. Fedezet-ellenőrzés (élő)

- Sink modul Cosmos-egyenlege: **2 915 548.910525 AKT** (`2915548910525 uakt`)
- Cosmos `totals.mintedAmount`: **ugyanaz** – teljes fedezet ✔
- SPL mint teljes kínálat: **2 915 548.867619 AKT**
- Különbség: **0.042906 AKT** – magyarázat: SPL token-account bezárás (a maradék token burn-nel záródik), nem fedezethiány. Monitorozandó, de nem exploit.

---

## 3. Élő piaci mérések

### 3.1. Árak (2026-12-05, ~20:00 UTC)

| Venue | Bid | Ask | Megjegyzés |
|---|---|---|---|
| Gate.io | 0.3750–0.3752 | 0.3753–0.3754 | aktív pár |
| KuCoin | 0.3749 | 0.3755 | aktív pár |
| OKX / Bitget / MEXC | – | – | ezeken nincs AKT-USDT pár (API szerint) |
| CoinGecko aggregátum | – | 0.3742 | |
| **Solana Orca pool** | – | 0.3897 (mid) | $394k likviditás |
| Solana Raydium CLMM | – | 0.3865 | $85k likviditás |

**Jupiter executable quote (1 000 AKT → USDC):**
- 384.73–384.93 USDC → effektív **$0.3849**, price impact ~1.0–1.1%
- **Bruttó prémium a Gate ask-hoz: +2.5–2.6%**

**Jupiter quote (5 000 AKT):**
- effektív ~$0.3769 → a prémium gyakorlatilag elfogy (a mélység szűk)

### 3.2. Késleltetés (empirikus, 10 legutóbbi mintelt transfer)

| Metrika | Érték |
|---|---|
| Medián | **134 s** |
| Min / max | 121 s / 249 s |
| Minta | 10 transfer, Cosmos blokkidő vs Solana mint-tx ideje |

### 3.3. Forgalmi mintázat (utolsó 2000 mintelt transfer)

- 92 egyedi küldő, összesen **866 703 AKT** a mintában
- Top küldők: 161 719 AKT (1 db), 97 845 AKT (3 db), 91 000 AKT (2 db)
- Legutóbbi napok: 2–8 híd-tranzakció/nap, ~5–60k AKT/nap
- **Kerek, 1000 AKT közeli összegek** (1 000 012 500 uakt stb.) → aktív arbitrázsbotok nyoma

### 3.4. Nettó P&L modell (1000 AKT ciklus, konzervatív)

| Tétel | Érték |
|---|---|
| Vétel Gate ask-on (0.3753) + 0.1% taker | $375.68 |
| AKT kivételi díj (~1 AKT) + Akash gas | ~$0.44 |
| Bridge díj | $0.00 |
| Solana eladás (quote) | $384.93 |
| USDC kivétel + eladási díj (0.1%) | ~$0.40 |
| **Nettó** | **≈ $8.4 (+2.2%)** |

Ciklusidő realista becslés: CEX kivétel 1–2 blokk-konfirmáció után (~2–10 perc a tőzsdétől), bridge **~2.5 perc**, Solana eladás ~10 s, USDC visszavezetés ~1–2 perc → **15–25 perc/kör**, párhuzamos pozíciókkal gyorsítható.

---

## 4. Anomália-jelöltek (prioritás szerint)

| # | Jelölt | Státusz | Értékelés |
|---|---|---|---|
| A1 | Solana ↔ CEX prémium (arbitrázs) | **IGAZOLT, ÉLŐ** | A legjobb jelenlegi lehetőség; méretkorlát a Solana mélység |
| A2 | Min-összeg (1000 AKT) alatti letétek visszautasítása? | Kód szerint tiszta (`ErrBelowMinTransfer`) | Nincs rés |
| A3 | Refund-sorrend / challenge-ablak kihasználása | Kód szerint szigorú FIFO + governance veto | Nincs rés; elméleti race a challenge vége előtt – figyelni |
| A4 | Kétoldali cap-reset időzítés (Cosmos epoch vs Solana UTC nap) | Eltérő naphatárok, de a cap-ek nem szűkek | Alacsony prioritás; nagy volumen esetén válhat relevánssá |
| A5 | SPL supply vs Cosmos escrow eltérés (0.043 AKT) | Magyarázat: token-account close → burn | Nem exploit; monitorozni |
| A6 | Reporter quorum megkerülése | Light-client + egyszeri PDA + quorum | Erős design, nincs látható rés |

---

## 5. Végrehajtási korlátok és nyitott kérdések

1. **A 20 AKT-os teszttárca nem elég** a híd használatához (min. 1000 AKT). Élő end-to-end teszt csak ≥1000 AKT + gas fedezettel lehetséges.
2. **CEX kivételi díjak pontosítása** szükséges (Gate vs KuCoin; auth-API vagy manuális ellenőrzés).
3. **Prémium tartóssága**: az árfigyelő 24–48h mintát gyűjt; a döntéshez legalább néhány óra adat kell.
4. **Kapacitás**: a Solana pool mélysége korlátoz; nagyobb volumenhez LP-zés vagy OTC lenne szükséges (kockázatosabb).
5. **Verseny**: aktív botok vannak; a végrehajtás sebessége és a quote-alapú döntés számít.
6. **Adó/jogi**: a napi körök számviteli követése javasolt.

## 6. Következő lépések

- [x] Árfigyelő indítva (60 s minta, `reports/data/price_log.csv`)
- [ ] MsgSink tranzakció-építő prototípus (dry-run, chain-sdk) — a tárca 20 AKT-jával build-teszt
- [ ] Provider/bid-engine gazdasági anomáliák vizsgálata
- [ ] BME modul (burn-mint) átvizsgálása
- [ ] Escrow-maradványok szisztematikus keresése (lezárt lease-ek)
- [ ] 24–48h prémium-idősor kiértékelése, majd végrehajtási döntés

---

*Mellékletek: `tools/sink_state.mjs`, `tools/sink_latency.mjs`, `tools/sink_flow.mjs`, `tools/price_watch.mjs`, nyers adatok a `reports/data/` alatt.*
