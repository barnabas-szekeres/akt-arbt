# AKT → Solana „Sink" híd arbitrázs bot — futtatási playbook

**Script:** `tools/sink_arb_bot.mjs` · **Beállítások:** `.env` (minta: `.env.example`)

Minden parancs a `tools/` mappából fut. `--execute` nélkül minden próbafutás: semmit nem vesz, nem küld be, és az állapotfájlt sem írja.

---

## 1. Tárcák és beállítások

A saját címeid és a kulcsok helye a `.env`-ben van (nincs a repóban):

| Mi | Változó | Megjegyzés |
|---|---|---|
| Akash tárca | `AKASH_ADDRESS` | A kulcs a keyringben (`AKASH_KEY_NAME`, alapból `wallet`). Élesben a bot megáll, ha a keyring címe nem ez. |
| Solana tárca | `SOLANA_ADDRESS` | Kulcsfájl: `SOLANA_KEYPAIR`. A bot soha nem hoz létre új tárcát. |
| USDC visszautalás címe | `RETURN_USDC_TO` | Pl. a Coinbase „USDC on Solana" befizetési címed. |
| Coinbase API kulcs | `COINBASE_KEY_FILE` | CDP kulcs JSON, `chmod 600`, **ECDSA**, view + trade + transfer jog. |

Kell még az Akash tárcán **≥ 0.1 AKT** gázra és a Solana tárcán **≥ 0.008 SOL** (a bridge a mintelt AKT tokenszámláját maga fizeti, de a swaphoz és a visszautaláshoz SOL kell).

Egyenlegek:
```bash
node solana_wallet.mjs                      # Solana: SOL, AKT, USDC
node coinbase_check.mjs                     # Coinbase: jogok, díjszint, egyenlegek, order-előnézet
```

Másik környezet: `ARB_ENV_FILE=../.env.testnet node sink_arb_bot.mjs ...`

---

## 2. Mit csinál a bot

Minden mód ugyanazon az állapotgépen fut; minden lépés előtt elmenti azt az azonosítót, amiből később megállapítható, megtörtént-e a lépés.

```text
BUY_SUBMITTED → BUY_FILLED → WITHDRAW_SUBMITTED → FUNDS_ON_AKASH → DEPOSIT_SIGNED
→ DEPOSIT_COMMITTED → MINT_CONFIRMED → SWAP_SUBMITTED → SWAP_COMPLETED → RETURN_SUBMITTED → DONE
```

**Egyetlen nyereségszabály**, a vételnél és a bridge előtti kapunál is:

```text
Solana-ajánlat × (1 − párna)  ≥  bekerülés (+ elvárt profit)
```

- **Bekerülés:** `--auto` módban a tényleges Coinbase-teljesülés díjjal; kézi módban `--ref-price × mennyiség`.
- **Párna** (`--cushion-bps`, alap 1%): ennyi áresést bír ki a kör a kiutalás és a bridge alatt.
- **Padló:** a swap csak akkor megy ki, ha a láncon kényszerített minimum kimenete ≥ a bekerülés. A bot a padlót soha nem engedi lejjebb magától.
- **A bridge egyirányú.** A kapu az utolsó visszafordítható pont: ha ott már nem éri meg, az AKT az Akash tárcán marad.

**Megállás (`HALTED_NEEDS_OPERATOR`):** ha valami a te döntésedet igényli (a kapu vagy a padló túl sokáig zárva, 2FA-kérés, zárolás, voidolt transfer, bármi váratlan), a bot leáll, kiírja az okot, és a pénzhez nem nyúl. Kilépési kód: `2`.

---

## 3. Sorrend az élesítésig

### Megálló 1 — működik-e a Coinbase-oldal? (te futtatod)
```bash
node coinbase_check.mjs                              # csak olvas
node coinbase_check.mjs --live-test-akt 3 --execute  # ~2 USD: pici vétel + kiutalás
```
Ebből derül ki: kell-e 2FA az API-s kiutaláshoz, van-e zárolás a frissen vett AKT-n, **mennyi a kiutalási idő**, mennyi a taker díjad, és a hálózati díj ráadásként vagy levonásként megy-e. Az eszköz a végén kiírja, milyen kapcsolókat használj.

### Megálló 2 — megéri-e? (árnyék-mód, 24–48 óra)
```bash
caffeinate -i node sink_arb_bot.mjs --auto --amount-akt 1000 --withdraw-latency-sec <mért idő>
```
Nem vesz semmit. Minden jelet beír a `reports/data/signals.csv`-be, majd a kiutalás + bridge idejének megfelelő késéssel azt is, mennyit ért volna akkor ugyanaz a pozíció (`later_net_usd`, `later_gate_open`). Ha a jelek nagy részénél a későbbi kapu zárva van, a szekvenciális folyamat nem éri meg.

### Első éles kör
```bash
caffeinate -i node sink_arb_bot.mjs --auto --execute --amount-akt 1000 --max-usdc-per-cycle 450
```
Alapból egy kör után megáll (`--max-cycles`). Új vételt bármikor letilthatsz futás közben: `touch ../reports/data/STOP`.

---

## 4. Kézi kör (te vetted és utaltad ki az AKT-t)

```bash
# próba: ellenőrzések, deposit aláírása memóriában, swap összeállítása — semmi nem megy ki
node sink_arb_bot.mjs --amount-akt 1330 --ref-price 0.37594

# éles: megvárja, amíg megérkezik az AKT és nyitva a kapu
node sink_arb_bot.mjs --execute --wait-for-funds --amount-akt 1330 --ref-price 0.37594
```
A `--ref-price` a **tényleges, díjakkal együtt számolt** bekerülési árad AKT-nként; éles kézi körhöz kötelező, mert ebből lesz a padló.

---

## 5. Megszakadt vagy megállt kör

```bash
node sink_arb_bot.mjs --resume             # csak megmutatja, hol tart és mi a következő lépés
node sink_arb_bot.mjs --execute --resume   # folytatja
```
A folytatás ugyanazt a kódot futtatja, mint az első futás, és semmit nem ismétel meg vakon. A célcímet és a padlót az állapotfájl őrzi, nem kell újra megadni. A teljes eseménynapló: `reports/data/arb_state.journal.jsonl`.

| Hol állt meg | Hol a pénz | Mit tehetsz |
|---|---|---|
| `BUY_FILLED` / `WITHDRAW_SUBMITTED` | AKT a Coinbase-en vagy úton | Old meg az okot (2FA, zárolás), majd `--execute --resume`; vagy add el a Coinbase-en és `--abandon-cycle`. |
| `FUNDS_ON_AKASH` (kapu zárva) | AKT az Akash tárcán | Várj és `--execute --resume`; vagy küldd vissza a Coinbase-re, add el, és `--abandon-cycle`. |
| `DEPOSIT_SIGNED` | Akash tárca vagy már a hídon | Nézd meg a tx hash-t az állapotfájlból egy explorerben, utána `--execute --resume`. |
| `DEPOSIT_COMMITTED` | A hídon | `--execute --resume` tovább figyeli a mintet. Voidolt transfernél az Akash-oldali refund (72 órás ablak) a te dolgod. |
| `MINT_CONFIRMED` (padló zárva) | AKT a Solana tárcán | Várj és `--execute --resume` — a padló marad. Csak tudatos döntéssel adj el alatta: lásd lent. |
| `SWAP_COMPLETED` / `RETURN_SUBMITTED` | USDC a Solana tárcán | `--execute --resume`. |

**Eladás a padló alatt** (veszteség tudatos realizálása) — csak kifejezett kapcsolóval megy:
```bash
node sink_arb_bot.mjs --execute --abandon-cycle                                  # a megállt kör lezárása
node sink_arb_bot.mjs --execute --swap-only --amount-akt max --min-usdc-out 480  # saját alsó határral
node sink_arb_bot.mjs --execute --swap-only --amount-akt max --no-floor          # piaci áron, határ nélkül
```

`--abandon-cycle` csak az állapotfájlt teszi félre (megőrzi `arb_state.json.abandoned-…` néven); pénzt nem mozgat.

---

## 6. Amit tudnod kell

- A **Coinbase taker díj** dönti el, van-e egyáltalán nyereség; a bot a fiókodból olvassa ki.
- A **kiutalás ideje** és a bridge ~134 mp-e alatt a Solana-ár a teljes nyereségnyit is eshet. A kapu és a padló megvéd a veszteséges eladástól, de cserébe AKT-ben maradhatsz.
- **€1000 feletti** kiutalásnál a Coinbase saját tárcára egyszeri tulajdon-igazolást kér a mobilappban; intézd el előre.
- Élesben használj dedikált Solana RPC-t (`SOLANA_RPC`) és Jupiter API kulcsot (`JUP_API_KEY`).
- A transfer jogú Coinbase kulcsot korlátozd IP-re, és a Coinbase címjegyzékében csak az Akash címed legyen engedélyezve.
- Kilépési kódok: `0` kész · `1` hiba (az állapot mentve, `--resume`) · `2` megállt, rád vár · `64` hibás kapcsoló.
