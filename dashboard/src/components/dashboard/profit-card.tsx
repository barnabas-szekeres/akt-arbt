import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card"
import { akt, count, dateTime, span, usd, usdSigned } from "@/lib/format"
import { cn } from "@/lib/utils"
import type { RangeKey, Summary } from "@/types"

const PERIOD: Record<RangeKey, string> = {
  "24h": "Az elmúlt 24 órában",
  "7d": "Az elmúlt 7 napban",
  "30d": "Az elmúlt 30 napban",
  all: "A teljes naplózott időszakban",
}

function Fact({
  label,
  children,
}: {
  label: string
  children: React.ReactNode
}) {
  return (
    <div className="flex flex-col gap-0.5 border-t pt-2">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="font-medium tabular-nums">{children}</dd>
    </div>
  )
}

/** The headline: money actually made by completed sales. */
export function ProfitCard({
  totals,
  range,
}: {
  totals: Summary["totals"]
  range: RangeKey
}) {
  const unfinished =
    totals.cyclesStarted - totals.cyclesDone - totals.cyclesAborted
  return (
    <Card>
      <CardHeader>
        <CardTitle>Realizált profit</CardTitle>
        <CardDescription>
          {PERIOD[range]}, az eladások bevétele mínusz a vétel teljes költsége.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <p
          className={cn(
            "text-5xl leading-none font-semibold tracking-tight",
            totals.realizedUsd > 0 && "text-success"
          )}
        >
          {usdSigned(totals.realizedUsd)}
        </p>
        {totals.sales === 0 ? (
          <p className="text-sm text-muted-foreground">
            Ebben az időszakban még nem volt eladás.
          </p>
        ) : (
          <dl className="grid grid-cols-2 gap-x-4 gap-y-3 text-sm">
            <Fact label="Eladások">{count(totals.sales)}</Fact>
            <Fact label="Eladott mennyiség">{akt(totals.soldAkt)}</Fact>
            <Fact label="Bevétel az eladásokból">{usd(totals.soldUsd)}</Fact>
            <Fact label="Átlag eladásonként">
              {usdSigned(totals.avgNetUsd)}
            </Fact>
            <Fact label="Legjobb kör">{usdSigned(totals.bestNetUsd)}</Fact>
            <Fact label="Leggyengébb kör">{usdSigned(totals.worstNetUsd)}</Fact>
            <Fact label="Átlagos köridő">{span(totals.avgDurationSec)}</Fact>
            <Fact label="Utolsó eladás">{dateTime(totals.lastSaleAt)}</Fact>
          </dl>
        )}
        {(totals.cyclesAborted > 0 ||
          unfinished > 0 ||
          totals.salesWithoutCost > 0) && (
          <p className="text-xs text-muted-foreground">
            {[
              totals.cyclesAborted > 0 &&
                `${count(totals.cyclesAborted)} kör vétel nélkül ért véget`,
              unfinished > 0 && `${count(unfinished)} kör nem zárult le`,
              totals.salesWithoutCost > 0 &&
                `${count(totals.salesWithoutCost)} eladásnak nem ismert a bekerülése, ezek nincsenek a profitban`,
            ]
              .filter(Boolean)
              .join("; ")}
            .
          </p>
        )}
      </CardContent>
    </Card>
  )
}
