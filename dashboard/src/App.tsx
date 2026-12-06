import { useEffect, useState } from "react"

import { LoginCard } from "@/components/dashboard/login-card"
import { MarketCard } from "@/components/dashboard/market-card"
import { PremiumCard } from "@/components/dashboard/premium-card"
import { ProfitCard } from "@/components/dashboard/profit-card"
import { RouteCard } from "@/components/dashboard/route-card"
import {
  CyclesCard,
  EventsCard,
  SignalsCard,
} from "@/components/dashboard/tables"
import { ToneBadge, type Tone } from "@/components/dashboard/tone"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { fetchSummary, logout, UnauthorizedError } from "@/lib/api"
import { span, timeSec } from "@/lib/format"
import type { BotStatus, RangeKey, Summary } from "@/types"

const REFRESH_MS = 5000
const RANGES: { key: RangeKey; label: string }[] = [
  { key: "24h", label: "24 óra" },
  { key: "7d", label: "7 nap" },
  { key: "30d", label: "30 nap" },
  { key: "all", label: "Minden" },
]

const STATUS: Record<BotStatus, { label: string; tone: Tone }> = {
  watching: { label: "Figyel", tone: "good" },
  stop_requested: { label: "Új vétel letiltva", tone: "warning" },
  in_cycle: { label: "Kör folyamatban", tone: "good" },
  cycle_stale: { label: "Nyitott kör, a bot nem fut", tone: "critical" },
  halted: { label: "Megállt, rád vár", tone: "critical" },
  not_running: { label: "Nem fut", tone: "warning" },
  no_log: { label: "Nincs napló", tone: "neutral" },
}

function statusSentence(bot: Summary["bot"]) {
  const age = bot.logAgeSec == null ? null : span(bot.logAgeSec)
  switch (bot.status) {
    case "watching":
      return bot.mode === "live"
        ? "Élesben fut: másodpercenként értékel, és jelre vásárol."
        : "Árnyék-módban fut: másodpercenként értékel, a jeleket naplózza, de nem vesz."
    case "stop_requested":
      return "STOP fájl van érvényben: a bot fut, de nem kezd új kört."
    case "in_cycle":
      return "Egy kör úton van, lent látod, hol tart."
    case "cycle_stale":
      return `Van egy befejezetlen kör, de a bot ${age} óta nem írt naplót. Folytatás: node sink_arb_bot.mjs --execute --resume`
    case "halted":
      return "A bot megállt egy kör közben. A pénzhez nem nyúl, amíg nem döntesz."
    case "not_running":
      return `Az utolsó naplósor ${age} ezelőtt érkezett, a bot valószínűleg nem fut.`
    case "no_log":
      return "A dashboard nem talál botnaplót. Ellenőrizd az ARB_REPORTS_DIR és az ARB_LOG_FILE beállítást."
  }
}

function settingsSentence(settings: Summary["bot"]["settings"]) {
  if (!settings) return null
  const parts = [
    settings.bridgeAkt != null && `${Number(settings.bridgeAkt)} AKT körönként`,
    settings.takerFeePct != null &&
      `${String(settings.takerFeePct).replace(".", ",")}% vételi díj`,
    settings.cushionBps != null &&
      `${String(Number(settings.cushionBps) / 100).replace(".", ",")}% párna`,
    settings.minNetUsd != null &&
      `legalább ${String(Number(settings.minNetUsd)).replace(".", ",")} USDC nettó`,
  ].filter(Boolean)
  return parts.length ? `A bot beállításai: ${parts.join(", ")}.` : null
}

export function App() {
  const [signedOut, setSignedOut] = useState(false)
  const [range, setRange] = useState<RangeKey>("all")
  const [summary, setSummary] = useState<Summary | null>(null)
  const [problem, setProblem] = useState<string | null>(null)

  useEffect(() => {
    if (signedOut) return
    let stopped = false
    const controller = new AbortController()
    async function load() {
      try {
        const next = await fetchSummary(range, controller.signal)
        if (stopped) return
        setSummary(next)
        setProblem(null)
      } catch (e) {
        if (stopped) return
        if (e instanceof UnauthorizedError) {
          setSummary(null)
          setSignedOut(true)
        } else
          setProblem(
            "A szerver most nem válaszol. Az utolsó ismert állapotot látod."
          )
      }
    }
    void load()
    const timer = setInterval(() => {
      if (!document.hidden) void load()
    }, REFRESH_MS)
    return () => {
      stopped = true
      controller.abort()
      clearInterval(timer)
    }
  }, [signedOut, range])

  if (signedOut) return <LoginCard onSignedIn={() => setSignedOut(false)} />
  if (!summary) {
    return (
      <main className="flex min-h-svh items-center justify-center p-6 text-sm text-muted-foreground">
        {problem ?? "Betöltés…"}
      </main>
    )
  }

  const { bot } = summary
  const status = STATUS[bot.status]
  const nowMs = Date.parse(summary.generatedAt)
  const shownCycle = summary.cycle ?? summary.cycles[0] ?? null
  const settings = settingsSentence(bot.settings)
  // While another period loads, the previous one stays on screen, dimmed.
  const stale = summary.range !== range

  return (
    <main className="mx-auto flex min-h-svh w-full max-w-6xl flex-col gap-4 p-4 sm:p-6">
      <header className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="mr-1 text-xl font-semibold tracking-tight">
              AKT híd-arbitrázs
            </h1>
            <ToneBadge tone={status.tone}>{status.label}</ToneBadge>
            {bot.mode && (
              <Badge variant="secondary">
                {bot.mode === "live" ? "Éles" : "Árnyék-mód"}
              </Badge>
            )}
          </div>
          <div className="flex items-center gap-2">
            <Tabs value={range} onValueChange={(v) => setRange(v as RangeKey)}>
              <TabsList aria-label="Időszak">
                {RANGES.map((r) => (
                  <TabsTrigger key={r.key} value={r.key}>
                    {r.label}
                  </TabsTrigger>
                ))}
              </TabsList>
            </Tabs>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                void logout().finally(() => setSignedOut(true))
              }}
            >
              Kilépés
            </Button>
          </div>
        </div>
        <p className="text-sm text-muted-foreground">{statusSentence(bot)}</p>
      </header>

      {problem && (
        <Alert>
          <AlertTitle>Nincs kapcsolat</AlertTitle>
          <AlertDescription>{problem}</AlertDescription>
        </Alert>
      )}
      {bot.stateUnreadable && (
        <Alert variant="destructive">
          <AlertTitle>Az állapotfájl nem olvasható</AlertTitle>
          <AlertDescription>
            Az arb_state.json sérült vagy éppen íródik. Ha ez az üzenet
            megmarad, nézd meg a fájlt és a journalt, mielőtt bármit indítasz.
          </AlertDescription>
        </Alert>
      )}

      <div
        className={
          stale
            ? "flex flex-col gap-4 opacity-60 transition-opacity"
            : "flex flex-col gap-4 transition-opacity"
        }
      >
        <div className="grid gap-4 lg:grid-cols-3">
          <div className="flex flex-col gap-4">
            <ProfitCard totals={summary.totals} range={summary.range} />
            <MarketCard market={summary.market} />
          </div>
          <div className="flex flex-col gap-4 lg:col-span-2">
            <RouteCard
              cycle={shownCycle}
              isCurrent={summary.cycle !== null}
              nowMs={nowMs}
            />
            <PremiumCard
              series={summary.series}
              rangeFrom={summary.rangeFrom}
              generatedAt={summary.generatedAt}
            />
          </div>
        </div>
        <CyclesCard cycles={summary.cycles} />
        <div className="grid gap-4 lg:grid-cols-2">
          <SignalsCard signals={summary.signals} />
          <EventsCard events={summary.events} />
        </div>
      </div>

      <footer className="pb-4 text-xs text-muted-foreground">
        <p>
          Csak olvasó nézet a bot naplóiból, {REFRESH_MS / 1000} másodpercenként
          frissül. Utolsó frissítés: {timeSec(summary.generatedAt)}.
          {settings ? ` ${settings}` : ""}
        </p>
      </footer>
    </main>
  )
}

export default App
