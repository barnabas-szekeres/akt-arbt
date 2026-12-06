import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card"
import { pctSigned, points, price, span, usd, usdSigned } from "@/lib/format"
import type { Market } from "@/types"

const BLOCKER: Record<string, string> = {
  not_profitable: "a kör most nem éri meg",
  stale_quote: "elavult a Solana-ajánlat",
  price_impact: "túl nagy az árhatás a Solanán",
  max_notional: "a vétel meghaladná a körönkénti keretet",
  insufficient_depth: "kevés az eladó a Coinbase könyvében",
  below_min_premium: "a prémium a beállított minimum alatt van",
}

const blockerText = (code: string) =>
  BLOCKER[code] ??
  (code.startsWith("health:")
    ? `ellenőrzés nem ment át (${code.slice(7).trim()})`
    : code)

function Row({
  label,
  children,
}: {
  label: string
  children: React.ReactNode
}) {
  return (
    <div className="flex items-baseline justify-between gap-4 py-1.5">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="text-right font-medium tabular-nums">{children}</dd>
    </div>
  )
}

/** The bot's latest look at the market and how far it is from buying. */
export function MarketCard({ market }: { market: Market | null }) {
  if (!market) {
    return (
      <Card>
        <CardHeader>
          <CardTitle>A piac most</CardTitle>
          <CardDescription>
            A bot még nem írt kiértékelést a naplóba. Indítsd el --auto módban,
            és itt megjelenik.
          </CardDescription>
        </CardHeader>
      </Card>
    )
  }
  const others = market.blockers.filter((b) => b !== "not_profitable")
  const old = market.ageSec > 120
  return (
    <Card>
      <CardHeader>
        <CardTitle>A piac most</CardTitle>
        <CardDescription>
          {old
            ? `Régi adat: a bot ${span(market.ageSec)} óta nem értékelt.`
            : `A bot utolsó kiértékelése, ${span(market.ageSec)} ezelőtt.`}
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <div>
          <p className="text-3xl leading-none font-semibold tracking-tight">
            {pctSigned(market.premiumPct)}
          </p>
          <p className="mt-2 text-sm text-muted-foreground">
            {market.ok
              ? "Jel: a kör a párnával együtt is megéri."
              : market.gapPct != null
                ? `Ennyit hozna a kör a bekerüléshez képest. A vételhez ${pctSigned(market.signalPremiumPct)} kell, még ${points(market.gapPct)} hiányzik.`
                : "Ennyit hozna a kör a bekerüléshez képest."}
          </p>
        </div>
        <dl className="divide-y text-sm">
          <Row label={`Coinbase limitár (${market.levels} szint)`}>
            {price(market.limitPrice)}
          </Row>
          <Row label="Bekerülés díjakkal">{usd(market.costUsd)}</Row>
          <Row label="Solana-ajánlat">{usd(market.outUsd)}</Row>
          <Row label="Nettó a párna után">
            {usdSigned(market.netAfterCushionUsd)}
          </Row>
        </dl>
        {others.length > 0 && (
          <p className="text-sm">
            <span className="text-muted-foreground">
              Ami még visszatartja:{" "}
            </span>
            {others.map(blockerText).join(", ")}.
          </p>
        )}
      </CardContent>
    </Card>
  )
}
