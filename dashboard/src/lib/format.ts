// Hungarian number and time formatting for the dashboard.

const LOCALE = "hu-HU"
const MINUS = "−"
export const DASH = "–"

const fixed = (digits: number) =>
  new Intl.NumberFormat(LOCALE, {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  })

const f0 = fixed(0)
const f2 = fixed(2)
const f4 = fixed(4)

const sign = (v: number) => (v > 0 ? "+" : v < 0 ? MINUS : "")

export const usd = (v: number | null | undefined) =>
  v == null ? DASH : `${f2.format(v)} USDC`
export const usdSigned = (v: number | null | undefined) =>
  v == null ? DASH : `${sign(v)}${f2.format(Math.abs(v))} USDC`
export const pctSigned = (v: number | null | undefined, digits = 2) =>
  v == null ? DASH : `${sign(v)}${fixed(digits).format(Math.abs(v))}%`
export const points = (v: number | null | undefined) =>
  v == null ? DASH : `${f2.format(Math.abs(v))} százalékpont`
export const akt = (v: number | null | undefined) =>
  v == null ? DASH : `${f2.format(v)} AKT`
export const price = (v: number | null | undefined) =>
  v == null ? DASH : f4.format(v)
export const count = (v: number) => f0.format(v)

const dayTime = new Intl.DateTimeFormat(LOCALE, {
  month: "short",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
})
const clock = new Intl.DateTimeFormat(LOCALE, {
  hour: "2-digit",
  minute: "2-digit",
})
const clockSec = new Intl.DateTimeFormat(LOCALE, {
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
})
const day = new Intl.DateTimeFormat(LOCALE, { month: "short", day: "numeric" })

export const dateTime = (iso: string | number | null | undefined) =>
  iso == null ? DASH : dayTime.format(new Date(iso))
export const timeOnly = (iso: string | number) => clock.format(new Date(iso))
export const timeSec = (iso: string | number) => clockSec.format(new Date(iso))
export const dayOnly = (iso: string | number) => day.format(new Date(iso))

/** "42 mp", "7 perc", "3 óra", "5 nap" */
export function span(sec: number | null | undefined) {
  if (sec == null) return DASH
  if (sec < 90) return `${Math.round(sec)} mp`
  if (sec < 90 * 60) return `${Math.round(sec / 60)} perc`
  if (sec < 36 * 3600) return `${Math.round(sec / 3600)} óra`
  return `${Math.round(sec / 86_400)} nap`
}

export const secondsSince = (iso: string | null | undefined, nowMs: number) =>
  iso == null ? null : Math.max(0, Math.round((nowMs - Date.parse(iso)) / 1000))

export const shortId = (value: string) =>
  value.length <= 14 ? value : `${value.slice(0, 6)}…${value.slice(-4)}`
