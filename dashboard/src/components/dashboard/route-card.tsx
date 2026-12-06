import { Check, X } from "lucide-react"

import { ToneBadge } from "@/components/dashboard/tone"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card"
import {
  haltAdvice,
  isHalted,
  moneyLocation,
  outcome,
  stepsOf,
  type StepState,
} from "@/lib/cycle"
import { dateTime, secondsSince, span, usdSigned } from "@/lib/format"
import { cn } from "@/lib/utils"
import type { Cycle } from "@/types"

const STATE_WORD: Record<StepState, string> = {
  done: "kész",
  active: "folyamatban",
  stopped: "itt állt meg",
  pending: "hátra van",
  byHand: "kézzel történt",
}

function Marker({ state }: { state: StepState }) {
  return (
    <span
      className={cn(
        "flex size-6 shrink-0 items-center justify-center rounded-full",
        state === "done" && "bg-foreground text-background",
        state === "byHand" &&
          "border border-foreground/40 text-muted-foreground",
        state === "active" && "border-2 border-chart-1",
        state === "stopped" && "bg-critical text-white",
        state === "pending" && "border border-border"
      )}
    >
      {(state === "done" || state === "byHand") && (
        <Check aria-hidden className="size-3.5" strokeWidth={3} />
      )}
      {state === "stopped" && (
        <X aria-hidden className="size-3.5" strokeWidth={3} />
      )}
      {state === "active" && (
        <span className="size-2 animate-pulse rounded-full bg-chart-1 motion-reduce:animate-none" />
      )}
    </span>
  )
}

function headline(cycle: Cycle, nowMs: number) {
  if (cycle.open) {
    const since = secondsSince(cycle.updatedAt, nowMs)
    return `${moneyLocation(cycle)}${since != null ? `, ${span(since)} óta` : ""}.`
  }
  if (cycle.phase === "ABORTED")
    return `${dateTime(cycle.startedAt)}: a vételi megbízás nem teljesült, pénz nem mozdult.`
  const parts = [dateTime(cycle.startedAt)]
  if (cycle.durationSec != null)
    parts.push(`${span(cycle.durationSec)} alatt ért körbe`)
  if (cycle.netUsd != null) parts.push(`nettó ${usdSigned(cycle.netUsd)}`)
  return `${parts.join(", ")}.`
}

/** The six steps of one cycle, with the money's current position. */
export function RouteCard({
  cycle,
  isCurrent,
  nowMs,
}: {
  cycle: Cycle | null
  isCurrent: boolean
  nowMs: number
}) {
  if (!cycle) {
    return (
      <Card>
        <CardHeader>
          <CardTitle>Futó kör</CardTitle>
          <CardDescription>
            Még nem indult éles kör. Amikor a bot vesz, itt követheted, hol tart
            a pénz a Coinbase és a Solana között.
          </CardDescription>
        </CardHeader>
      </Card>
    )
  }
  const steps = stepsOf(cycle)
  const state = outcome(cycle)
  return (
    <Card>
      <CardHeader>
        <CardTitle>{isCurrent ? "Futó kör" : "Legutóbbi kör"}</CardTitle>
        <CardDescription>{headline(cycle, nowMs)}</CardDescription>
        <CardAction>
          <ToneBadge tone={state.tone}>{state.label}</ToneBadge>
        </CardAction>
      </CardHeader>
      <CardContent className="flex flex-col gap-5">
        {isHalted(cycle) && (
          <Alert variant="destructive">
            <AlertTitle>A bot megállt, és a döntésedre vár</AlertTitle>
            <AlertDescription>
              <p>{cycle.haltReason ?? "Az ok nincs rögzítve."}</p>
              <p className="text-foreground">{haltAdvice(cycle)}</p>
            </AlertDescription>
          </Alert>
        )}
        <ol className="grid gap-x-2 gap-y-4 lg:grid-cols-6">
          {steps.map((step, i) => (
            <li
              key={step.key}
              className="flex gap-3 lg:flex-col lg:gap-2.5"
              aria-current={step.state === "active" ? "step" : undefined}
            >
              <div className="flex items-center gap-2">
                <Marker state={step.state} />
                {i < steps.length - 1 && (
                  <span
                    aria-hidden
                    className={cn(
                      "hidden h-px flex-1 lg:block",
                      step.state === "done" || step.state === "byHand"
                        ? "bg-foreground/50"
                        : "bg-border"
                    )}
                  />
                )}
              </div>
              <div className="min-w-0">
                <p
                  className={cn(
                    "text-sm font-medium",
                    step.state === "pending" && "text-muted-foreground"
                  )}
                >
                  {step.label}
                </p>
                <p className="text-xs text-muted-foreground tabular-nums">
                  {step.detail ?? STATE_WORD[step.state]}
                </p>
              </div>
            </li>
          ))}
        </ol>
      </CardContent>
    </Card>
  )
}
