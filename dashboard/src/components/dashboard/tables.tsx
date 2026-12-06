import { Delta, ToneBadge } from "@/components/dashboard/tone"
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card"
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table"
import { akashTxUrl, outcome, solanaTxUrl } from "@/lib/cycle"
import {
  akt,
  count,
  dateTime,
  pctSigned,
  span,
  timeSec,
  usd,
  usdSigned,
} from "@/lib/format"
import type { Cycle, Summary } from "@/types"

function TxLink({
  href,
  children,
}: {
  href: string
  children: React.ReactNode
}) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noreferrer noopener"
      className="underline underline-offset-4 hover:text-foreground"
    >
      {children}
    </a>
  )
}

function Transactions({ c }: { c: Cycle }) {
  const links = [
    c.depositTx && (
      <TxLink key="d" href={akashTxUrl(c.depositTx)}>
        letét
      </TxLink>
    ),
    c.swapTx && c.outUsd != null && (
      <TxLink key="s" href={solanaTxUrl(c.swapTx)}>
        eladás
      </TxLink>
    ),
    c.returnTx && c.returned && (
      <TxLink key="r" href={solanaTxUrl(c.returnTx)}>
        visszautalás
      </TxLink>
    ),
  ].filter(Boolean)
  return (
    <span className="flex gap-3 text-muted-foreground">
      {links.length ? links : "–"}
    </span>
  )
}

export function CyclesCard({ cycles }: { cycles: Cycle[] }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>Körök</CardTitle>
        <CardDescription>
          {cycles.length === 0
            ? "Ebben az időszakban nem indult kör. Árnyék-módban a bot nem vesz, csak jeleket naplóz."
            : "Minden kör a vételtől az USDC visszaérkezéséig, a legfrissebb elöl."}
        </CardDescription>
      </CardHeader>
      {cycles.length > 0 && (
        <CardContent>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Indult</TableHead>
                <TableHead>Állapot</TableHead>
                <TableHead className="text-right">Mennyiség</TableHead>
                <TableHead className="text-right">Bekerülés</TableHead>
                <TableHead className="text-right">Eladás</TableHead>
                <TableHead className="text-right">Nettó</TableHead>
                <TableHead className="text-right">Köridő</TableHead>
                <TableHead>Tranzakciók</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {cycles.map((c) => {
                const state = outcome(c)
                return (
                  <TableRow key={c.id}>
                    <TableCell className="whitespace-nowrap">
                      {dateTime(c.startedAt)}
                    </TableCell>
                    <TableCell>
                      <ToneBadge tone={state.tone}>{state.label}</ToneBadge>
                    </TableCell>
                    <TableCell className="text-right tabular-nums">
                      {akt(c.amountAkt)}
                    </TableCell>
                    <TableCell className="text-right tabular-nums">
                      {usd(c.costUsd)}
                    </TableCell>
                    <TableCell className="text-right tabular-nums">
                      {usd(c.outUsd)}
                    </TableCell>
                    <TableCell className="text-right font-medium">
                      <Delta value={c.netUsd}>
                        {usdSigned(c.netUsd)}
                        {c.netPct != null && (
                          <span className="ml-1.5 font-normal text-muted-foreground">
                            {pctSigned(c.netPct)}
                          </span>
                        )}
                      </Delta>
                    </TableCell>
                    <TableCell className="text-right tabular-nums">
                      {c.phase === "ABORTED" ? "–" : span(c.durationSec)}
                    </TableCell>
                    <TableCell>
                      <Transactions c={c} />
                    </TableCell>
                  </TableRow>
                )
              })}
            </TableBody>
          </Table>
        </CardContent>
      )}
    </Card>
  )
}

export function SignalsCard({ signals }: { signals: Summary["signals"] }) {
  const description =
    signals.count === 0
      ? "Még nem volt jel. Árnyék-módban a bot ide írja, mikor vett volna, és mennyit ért volna a pozíció a kiutalás és a híd ideje után."
      : `${count(signals.count)} jel. ${count(signals.followedUp)} esetben megvan az ár a kiutalás és a híd ideje után is: ebből ${count(signals.gateOpenLater)} alkalommal akkor is nyitva lett volna a kapu` +
        (signals.avgLaterNetUsd != null
          ? `, az átlagos későbbi nettó ${usdSigned(signals.avgLaterNetUsd)}.`
          : ".") +
        " A várt nettó a jel pillanatában, a párna levonása után értendő."
  return (
    <Card>
      <CardHeader>
        <CardTitle>Jelek árnyék-módban</CardTitle>
        <CardDescription>{description}</CardDescription>
      </CardHeader>
      {signals.count > 0 && (
        <CardContent>
          <div className="max-h-80 overflow-y-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Jel</TableHead>
                  <TableHead className="text-right">Prémium</TableHead>
                  <TableHead className="text-right">Várt nettó</TableHead>
                  <TableHead className="text-right">Később</TableHead>
                  <TableHead>Kapu később</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {signals.rows.map((s) => (
                  <TableRow key={s.at}>
                    <TableCell className="whitespace-nowrap">
                      {dateTime(s.at)}
                    </TableCell>
                    <TableCell className="text-right tabular-nums">
                      {pctSigned(s.premiumPct)}
                    </TableCell>
                    <TableCell className="text-right tabular-nums">
                      {usdSigned(s.netAfterCushionUsd)}
                    </TableCell>
                    <TableCell className="text-right">
                      {s.followUp ? (
                        <Delta value={s.followUp.netUsd}>
                          {usdSigned(s.followUp.netUsd)}
                        </Delta>
                      ) : (
                        <span className="text-muted-foreground">még nincs</span>
                      )}
                    </TableCell>
                    <TableCell>
                      {s.followUp ? (
                        <ToneBadge
                          tone={s.followUp.gateOpen ? "good" : "warning"}
                        >
                          {s.followUp.gateOpen ? "Nyitva" : "Zárva"}
                        </ToneBadge>
                      ) : (
                        <span className="text-muted-foreground">–</span>
                      )}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        </CardContent>
      )}
    </Card>
  )
}

export function EventsCard({ events }: { events: Summary["events"] }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>Napló</CardTitle>
        <CardDescription>
          {events.length === 0
            ? "Ebben az időszakban nincs bejegyzés."
            : "A bot legutóbbi sorai, a másodpercenkénti kiértékelések nélkül. A címek rövidítve, a kulcsnak látszó részek kitakarva."}
        </CardDescription>
      </CardHeader>
      {events.length > 0 && (
        <CardContent>
          <ul className="max-h-80 divide-y overflow-y-auto text-sm">
            {events.map((e, i) => (
              <li
                key={`${e.at}-${i}`}
                className="grid grid-cols-[auto_1fr] gap-x-3 py-2"
              >
                <time
                  dateTime={e.at}
                  title={dateTime(e.at)}
                  className="text-muted-foreground tabular-nums"
                >
                  {timeSec(e.at)}
                </time>
                <p className="min-w-0 break-words">
                  <span className="font-medium">{e.step}</span> {e.text}
                </p>
              </li>
            ))}
          </ul>
        </CardContent>
      )}
    </Card>
  )
}
