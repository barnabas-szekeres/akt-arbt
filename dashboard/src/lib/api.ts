import type { RangeKey, Summary } from "@/types"

export class UnauthorizedError extends Error {}

export async function fetchSummary(
  range: RangeKey,
  signal?: AbortSignal
): Promise<Summary> {
  const res = await fetch(`/api/summary?range=${range}`, {
    signal,
    credentials: "same-origin",
    cache: "no-store",
  })
  if (res.status === 401) throw new UnauthorizedError()
  if (!res.ok) throw new Error(`A szerver ${res.status} hibával válaszolt.`)
  return (await res.json()) as Summary
}

/** Returns null on success, otherwise the message to show under the field. */
export async function login(token: string): Promise<string | null> {
  const res = await fetch("/api/login", {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token }),
  })
  if (res.ok) return null
  if (res.status === 429) {
    const wait = Number(res.headers.get("retry-after") ?? 60)
    return `Túl sok hibás próbálkozás. Próbáld újra ${wait} másodperc múlva.`
  }
  if (res.status === 401)
    return "Ez a token nem jó. A szerveren a dashboard/.env fájlban találod."
  return `A szerver ${res.status} hibával válaszolt.`
}

export async function logout() {
  await fetch("/api/logout", { method: "POST", credentials: "same-origin" })
}
