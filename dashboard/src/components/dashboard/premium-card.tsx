import { useMemo, useState } from "react"
import {
  Area,
  CartesianGrid,
  ComposedChart,
  Line,
  ReferenceLine,
  XAxis,
  YAxis,
} from "recharts"

import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card"
import {
  ChartContainer,
  ChartTooltip,
  type ChartConfig,
} from "@/components/ui/chart"
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table"
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { dateTime, dayOnly, pctSigned, span, timeOnly } from "@/lib/format"
import type { Summary } from "@/types"

const config = {
  mean: { label: "Prémium", color: "var(--chart-1)" },
} satisfies ChartConfig

/** Round axis values: steps of 1, 2, 2.5 or 5 times a power of ten. */
function valueTicks(lo: number, hi: number, target = 5) {
  const raw = Math.max(hi - lo, 0.1) / target
  const pow = 10 ** Math.floor(Math.log10(raw))
  const step =
    [1, 2, 2.5, 5, 10].map((m) => m * pow).find((v) => v >= raw) ?? 10 * pow
  const ticks: number[] = []
  for (
    let v = Math.floor(lo / step) * step;
    v <= Math.ceil(hi / step) * step + step / 2;
    v += step
  )
    ticks.push(Math.round(v * 1000) / 1000)
  return { ticks, digits: step >= 1 ? 0 : step >= 0.1 ? 1 : 2 }
}

/** Ticks on local midnights for long periods, on round hours or minutes for short ones. */
function timeTicks(from: number, to: number) {
  const hours = (to - from) / 3_600_000
  const ticks: number[] = []
  const d = new Date(from)
  if (hours > 36) {
    const every = Math.ceil(hours / 24 / 8)
    d.setHours(0, 0, 0, 0)
    d.setDate(d.getDate() + 1)
    for (let i = 0; d.getTime() <= to; i++, d.setDate(d.getDate() + 1))
      if (i % every === 0) ticks.push(d.getTime())
    return { ticks, daily: true }
  }
  if (hours > 2) {
    const step = [1, 2, 3, 6, 12].find((h) => hours / h <= 8) ?? 12
    d.setMinutes(0, 0, 0)
    while (d.getTime() < from || d.getHours() % step !== 0)
      d.setHours(d.getHours() + 1)
    for (; d.getTime() <= to; d.setHours(d.getHours() + step))
      ticks.push(d.getTime())
    return { ticks, daily: false }
  }
  const step = [5, 10, 15, 30].find((m) => (hours * 60) / m <= 8) ?? 30
  d.setSeconds(0, 0)
  while (d.getTime() < from || d.getMinutes() % step !== 0)
    d.setMinutes(d.getMinutes() + 1)
  for (; d.getTime() <= to; d.setMinutes(d.getMinutes() + step))
    ticks.push(d.getTime())
  return { ticks, daily: false }
}

type Row = {
  t: number
  mean: number | null
  band: [number, number] | null
  lone?: boolean
}

function PremiumTooltip({
  active,
  payload,
}: {
  active?: boolean
  payload?: ReadonlyArray<{ payload?: Row }>
}) {
  const row = payload?.[0]?.payload
  if (!active || !row || row.mean == null || !row.band) return null
  return (
    <div className="grid gap-1 rounded-lg border bg-background px-3 py-2 text-xs shadow-xl">
      <p className="text-muted-foreground">{dateTime(row.t)}</p>
      <p className="flex items-center gap-2 text-sm font-semibold tabular-nums">
        <span
          aria-hidden
          className="h-0.5 w-3 rounded-full bg-(--color-mean)"
        />
        {pctSigned(row.mean)}
      </p>
      <p className="text-muted-foreground tabular-nums">
        legkisebb {pctSigned(row.band[0])}, legnagyobb {pctSigned(row.band[1])}
      </p>
    </div>
  )
}

/** Premium over time: one line (the step's average) and a band between the step's extremes. */
export function PremiumCard({
  series,
  rangeFrom,
  generatedAt,
}: {
  series: Summary["series"]
  rangeFrom: string | null
  generatedAt: string
}) {
  const [view, setView] = useState("chart")
  const bucketMs = series.bucketSec * 1000
  const threshold = series.signalPremiumPct

  const rows = useMemo(() => {
    const out: Row[] = []
    series.points.forEach((p, i) => {
      const prev = series.points[i - 1]
      const next = series.points[i + 1]
      const gapBefore = !prev || p.t - prev.t > bucketMs * 1.5
      const gapAfter = !next || next.t - p.t > bucketMs * 1.5
      if (prev && gapBefore)
        out.push({ t: prev.t + bucketMs, mean: null, band: null }) // break the line over missing data
      out.push({
        t: p.t,
        mean: p.mean,
        band: [p.min, p.max],
        lone: gapBefore && gapAfter,
      })
    })
    return out
  }, [series.points, bucketMs])

  const to = Date.parse(generatedAt)
  const from = rangeFrom
    ? Date.parse(rangeFrom)
    : (series.points[0]?.t ?? to - 3_600_000)
  const values = series.points
    .flatMap((p) => [p.min, p.max])
    .concat(0, threshold ?? 0)
  const y = valueTicks(Math.min(...values), Math.max(...values))
  const x = timeTicks(from, to)

  const description =
    series.source === null
      ? "Ebben az időszakban nincs kiértékelés a naplóban."
      : `A Solana-ajánlat a teljes bekerüléshez képest, ${span(series.bucketSec)} lépésekben: a vonal az átlag, a sáv a legkisebb és a legnagyobb érték.` +
        (series.source === "price_watch"
          ? " Forrás: az árfigyelő naplója, mert a bot ebben az időszakban nem értékelt."
          : "")

  return (
    <Card className="flex-1">
      <CardHeader>
        <CardTitle>Prémium</CardTitle>
        <CardDescription>{description}</CardDescription>
      </CardHeader>
      {series.points.length > 0 && (
        <CardContent className="flex flex-1 flex-col">
          <Tabs value={view} onValueChange={setView} className="mb-3">
            <TabsList aria-label="Nézet">
              <TabsTrigger value="chart">Grafikon</TabsTrigger>
              <TabsTrigger value="table">Táblázat</TabsTrigger>
            </TabsList>
          </Tabs>
          {view === "chart" ? (
            <div className="relative min-h-72 flex-1">
              <ChartContainer
                config={config}
                className="absolute inset-0 aspect-auto h-full w-full"
              >
                <ComposedChart
                  data={rows}
                  margin={{ top: 16, right: 12, bottom: 0, left: 0 }}
                  accessibilityLayer
                >
                  <CartesianGrid vertical={false} />
                  <XAxis
                    dataKey="t"
                    type="number"
                    scale="time"
                    domain={[from, to]}
                    ticks={x.ticks}
                    tickFormatter={(t: number) =>
                      x.daily ? dayOnly(t) : timeOnly(t)
                    }
                    tickLine={false}
                    axisLine={false}
                    tickMargin={8}
                  />
                  <YAxis
                    domain={[y.ticks[0], y.ticks.at(-1) ?? 0]}
                    ticks={y.ticks}
                    tickFormatter={(v: number) => pctSigned(v, y.digits)}
                    tickLine={false}
                    axisLine={false}
                    width={56}
                  />
                  <ReferenceLine
                    y={0}
                    stroke="var(--muted-foreground)"
                    strokeOpacity={0.5}
                  />
                  {threshold != null && (
                    <ReferenceLine
                      y={threshold}
                      stroke="var(--muted-foreground)"
                      strokeDasharray="5 4"
                      label={{
                        value: `jelszint ${pctSigned(threshold)}`,
                        position: "insideBottomRight",
                        fill: "var(--muted-foreground)",
                        fontSize: 12,
                      }}
                    />
                  )}
                  <Area
                    dataKey="band"
                    type="linear"
                    stroke="none"
                    fill="var(--color-mean)"
                    fillOpacity={0.14}
                    isAnimationActive={false}
                    activeDot={false}
                  />
                  <Line
                    dataKey="mean"
                    type="linear"
                    stroke="var(--color-mean)"
                    strokeWidth={2}
                    strokeLinejoin="round"
                    strokeLinecap="round"
                    isAnimationActive={false}
                    dot={(props: {
                      cx?: number
                      cy?: number
                      index?: number
                      payload?: Row
                    }) =>
                      props.payload?.lone &&
                      props.cx != null &&
                      props.cy != null ? (
                        <circle
                          key={props.index}
                          cx={props.cx}
                          cy={props.cy}
                          r={2.5}
                          fill="var(--color-mean)"
                        />
                      ) : (
                        <g key={props.index} />
                      )
                    }
                    activeDot={{ r: 4, stroke: "var(--card)", strokeWidth: 2 }}
                  />
                  <ChartTooltip
                    cursor={{
                      stroke: "var(--muted-foreground)",
                      strokeOpacity: 0.4,
                    }}
                    content={<PremiumTooltip />}
                  />
                </ComposedChart>
              </ChartContainer>
            </div>
          ) : (
            <div className="max-h-72 overflow-y-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Időpont</TableHead>
                    <TableHead className="text-right">Átlag</TableHead>
                    <TableHead className="text-right">Legkisebb</TableHead>
                    <TableHead className="text-right">Legnagyobb</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {[...series.points].reverse().map((p) => (
                    <TableRow key={p.t}>
                      <TableCell>{dateTime(p.t)}</TableCell>
                      <TableCell className="text-right tabular-nums">
                        {pctSigned(p.mean)}
                      </TableCell>
                      <TableCell className="text-right tabular-nums">
                        {pctSigned(p.min)}
                      </TableCell>
                      <TableCell className="text-right tabular-nums">
                        {pctSigned(p.max)}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
          {series.peak && (
            <p className="mt-3 text-sm text-muted-foreground">
              A legmagasabb érték {pctSigned(series.peak.premiumPct)} volt,{" "}
              {dateTime(series.peak.at)}.
              {threshold != null &&
                (series.peak.premiumPct >= threshold
                  ? " Ez elérte a jelszintet."
                  : " A jelszintet ebben az időszakban nem érte el.")}
            </p>
          )}
        </CardContent>
      )}
    </Card>
  )
}
