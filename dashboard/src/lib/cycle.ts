// How a cycle's recorded phase maps onto the six steps a person thinks in.

import type { Cycle } from "@/types"
import { akt, price, span, usd } from "@/lib/format"

const ORDER = [
  "BUY_SUBMITTED",
  "BUY_FILLED",
  "WITHDRAW_SUBMITTED",
  "FUNDS_ON_AKASH",
  "DEPOSIT_SIGNED",
  "DEPOSIT_COMMITTED",
  "MINT_CONFIRMED",
  "SWAP_SUBMITTED",
  "SWAP_COMPLETED",
  "RETURN_SUBMITTED",
  "DONE",
]

// A step is in progress from ORDER[from] and finished once the cycle reaches ORDER[doneAt].
const STEPS = [
  { key: "buy", label: "Vétel a Coinbase-en", from: 0, doneAt: 1 },
  { key: "withdraw", label: "Kiutalás az Akashra", from: 1, doneAt: 3 },
  { key: "deposit", label: "Letét a hídra", from: 3, doneAt: 5 },
  { key: "bridge", label: "Híd a Solanára", from: 5, doneAt: 6 },
  { key: "sell", label: "Eladás a Solanán", from: 6, doneAt: 8 },
  { key: "return", label: "USDC vissza", from: 8, doneAt: 10 },
] as const

export type StepState = "done" | "active" | "stopped" | "pending" | "byHand"
export type Step = {
  key: string
  label: string
  state: StepState
  detail: string | null
}

const ENTRY: Record<string, number> = { auto: 0, manual: 3, "swap-only": 6 }

export const isHalted = (c: Cycle) => c.phase === "HALTED_NEEDS_OPERATOR"
const effectivePhase = (c: Cycle) =>
  isHalted(c) ? (c.haltedFrom ?? "") : c.phase

function detail(key: string, state: StepState, c: Cycle): string | null {
  if (state === "byHand") return "kézzel történt"
  if (state === "pending") return null
  const done = state === "done"
  switch (key) {
    case "buy":
      if (done)
        return c.costUsd != null
          ? `${akt(c.boughtAkt)} · ${usd(c.costUsd)}`
          : null
      return c.limitPrice != null ? `limitár ${price(c.limitPrice)}` : null
    case "withdraw":
      return done && c.withdrawSec != null
        ? `${span(c.withdrawSec)} alatt megérkezett`
        : null
    case "deposit":
      if (done)
        return c.depositHeight != null ? `${c.depositHeight}. blokk` : null
      return c.gateOutUsd != null
        ? `a kapunál ${usd(c.gateOutUsd)} volt az ajánlat`
        : "a kapu dönti el, megéri-e még"
    case "bridge":
      return done && c.bridgeSec != null
        ? `${span(c.bridgeSec)} alatt megérkezett`
        : null
    case "sell":
      if (done) return usd(c.outUsd)
      if (c.swapMinOutUsd != null) return `legalább ${usd(c.swapMinOutUsd)}`
      return c.floorUsd != null ? `padló: ${usd(c.floorUsd)}` : null
    case "return":
      if (!done) return null
      return c.returned
        ? `${usd(c.returnUsd)} elküldve`
        : "a Solana tárcán maradt"
    default:
      return null
  }
}

export function stepsOf(c: Cycle): Step[] {
  const at = ORDER.indexOf(effectivePhase(c))
  const entry = ENTRY[c.mode ?? "auto"] ?? 0
  return STEPS.map((s) => {
    let state: StepState
    if (c.phase === "ABORTED") state = s.key === "buy" ? "stopped" : "pending"
    else if (s.doneAt <= entry) state = "byHand"
    else if (at >= s.doneAt) state = "done"
    else if (at >= s.from) state = isHalted(c) ? "stopped" : "active"
    else state = "pending"
    return {
      key: s.key,
      label: s.label,
      state,
      detail: detail(s.key, state, c),
    }
  })
}

const WHERE: Record<string, string> = {
  BUY_SUBMITTED: "USDC a Coinbase-en, a vételi megbízás bent van",
  BUY_FILLED: "AKT a Coinbase-en",
  WITHDRAW_SUBMITTED: "AKT a Coinbase-en, vagy már úton az Akash tárcára",
  FUNDS_ON_AKASH: "AKT az Akash tárcán",
  DEPOSIT_SIGNED: "AKT az Akash tárcán, vagy már a hídon",
  DEPOSIT_COMMITTED: "AKT a hídon",
  MINT_CONFIRMED: "AKT a Solana tárcán",
  SWAP_SUBMITTED: "AKT a Solana tárcán, az eladás bent van",
  SWAP_COMPLETED: "USDC a Solana tárcán",
  RETURN_SUBMITTED: "USDC úton vissza",
}

/** Where the money of an unfinished cycle is right now. */
export const moneyLocation = (c: Cycle) =>
  WHERE[effectivePhase(c)] ?? "ismeretlen fázis"

const RESUME = "node sink_arb_bot.mjs --execute --resume"

/** What the operator can do about a halted cycle (from the playbook). */
export function haltAdvice(c: Cycle): string {
  switch (c.haltedFrom) {
    case "BUY_SUBMITTED":
    case "BUY_FILLED":
    case "WITHDRAW_SUBMITTED":
      return `Oldd meg az okot (például 2FA vagy zárolás), utána: ${RESUME}`
    case "FUNDS_ON_AKASH":
      return `Az AKT az Akash tárcán biztonságban van. Várhatsz, majd: ${RESUME}. Vagy küldd vissza a Coinbase-re, add el, és zárd le a kört: --abandon-cycle.`
    case "DEPOSIT_SIGNED":
      return `Nézd meg a letét tranzakcióját egy explorerben, utána: ${RESUME}`
    case "DEPOSIT_COMMITTED":
      return `A folytatás tovább figyeli a hidat: ${RESUME}`
    case "MINT_CONFIRMED":
    case "SWAP_SUBMITTED":
      return `Az AKT a Solana tárcán van, a padló érvényben marad. Várj, majd: ${RESUME}`
    default:
      return `Folytatás: ${RESUME}`
  }
}

/** One-word state for the cycles table. */
export function outcome(c: Cycle): {
  label: string
  tone: "good" | "warning" | "critical" | "neutral"
} {
  if (c.abandoned) return { label: "Kézzel lezárva", tone: "neutral" }
  if (c.phase === "DONE") return { label: "Kész", tone: "good" }
  if (c.phase === "ABORTED") return { label: "Nem vett", tone: "neutral" }
  if (isHalted(c)) return { label: "Megállt", tone: "critical" }
  return { label: "Folyamatban", tone: "warning" }
}

export const akashTxUrl = (hash: string) =>
  `https://www.mintscan.io/akash/tx/${hash}`
export const solanaTxUrl = (signature: string) =>
  `https://solscan.io/tx/${signature}`
