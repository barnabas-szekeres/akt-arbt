// Shape of GET /api/summary (see server/lib/summary.mjs).

export type RangeKey = "24h" | "7d" | "30d" | "all"

export type BotStatus =
  | "watching"
  | "stop_requested"
  | "in_cycle"
  | "cycle_stale"
  | "halted"
  | "not_running"
  | "no_log"

export type Cycle = {
  id: string
  mode: string | null
  phase: string
  haltedFrom: string | null
  haltReason: string | null
  abortReason: string | null
  abandoned: string | null
  open: boolean
  startedAt: string | null
  updatedAt: string | null
  finishedAt: string | null
  durationSec: number | null
  amountAkt: number | null
  boughtAkt: number | null
  soldAkt: number | null
  costUsd: number | null
  floorUsd: number | null
  outUsd: number | null
  netUsd: number | null
  netPct: number | null
  buyPrice: number | null
  sellPrice: number | null
  limitPrice: number | null
  withdrawSec: number | null
  bridgeSec: number | null
  gateOutUsd: number | null
  depositTx: string | null
  depositHeight: number | null
  swapTx: string | null
  swapAttempts: number | null
  swapMinOutUsd: number | null
  returnTx: string | null
  returnUsd: number | null
  returnTo: string | null
  returned: boolean
  times: Record<
    | "bought"
    | "withdrawn"
    | "deposited"
    | "minted"
    | "sold"
    | "returned"
    | "halted",
    string | null
  >
}

export type Market = {
  at: string
  ageSec: number
  ok: boolean
  blockers: string[]
  limitPrice: number
  levels: number
  costUsd: number
  outUsd: number
  netAfterCushionUsd: number
  premiumPct: number
  signalPremiumPct: number | null
  gapPct: number | null
  gapUsd: number | null
}

export type Signal = {
  at: string
  buyAkt: number | null
  limitPrice: number | null
  worstCostUsd: number | null
  outUsd: number | null
  netAfterCushionUsd: number | null
  expectedNetUsd: number | null
  premiumPct: number | null
  followUp: {
    delaySec: number | null
    outUsd: number | null
    netUsd: number | null
    gateOpen: boolean
  } | null
}

export type SeriesPoint = { t: number; mean: number; min: number; max: number }

export type Summary = {
  generatedAt: string
  range: RangeKey
  rangeFrom: string | null
  bot: {
    status: BotStatus
    mode: "live" | "shadow" | null
    lastLogAt: string | null
    logAgeSec: number | null
    stopRequested: boolean
    stateUnreadable: boolean
    settings: Record<string, string | number> | null
    settingsAt: string | null
  }
  market: Market | null
  cycle: Cycle | null
  totals: {
    sales: number
    salesWithoutCost: number
    realizedUsd: number
    soldAkt: number
    soldUsd: number
    costUsd: number
    avgNetUsd: number | null
    bestNetUsd: number | null
    worstNetUsd: number | null
    cyclesStarted: number
    cyclesDone: number
    cyclesAborted: number
    cyclesAbandoned: number
    avgDurationSec: number | null
    lastSaleAt: string | null
  }
  cycles: Cycle[]
  signals: {
    count: number
    followedUp: number
    gateOpenLater: number
    avgLaterNetUsd: number | null
    lastAt: string | null
    rows: Signal[]
  }
  series: {
    source: "bot" | "price_watch" | null
    bucketSec: number
    points: SeriesPoint[]
    peak: { at: string; premiumPct: number } | null
    signalPremiumPct: number | null
  }
  events: { at: string; step: string; live: boolean; text: string }[]
  sources: Record<"log" | "journal" | "signals" | "state" | "priceLog", boolean>
}
