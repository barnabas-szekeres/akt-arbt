import { useState } from "react"

import { Button } from "@/components/ui/button"
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { login } from "@/lib/api"

export function LoginCard({ onSignedIn }: { onSignedIn: () => void }) {
  const [token, setToken] = useState("")
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    setBusy(true)
    try {
      const problem = await login(token.trim())
      if (problem) setError(problem)
      else onSignedIn()
    } catch {
      setError("A szerver nem érhető el. Fut a dashboard?")
    } finally {
      setBusy(false)
    }
  }

  return (
    <main className="flex min-h-svh items-center justify-center p-6">
      <Card className="w-full max-w-sm">
        <CardHeader>
          <CardTitle>AKT híd-arbitrázs</CardTitle>
          <CardDescription>
            A bot állapota és eredményei. A megnyitáshoz add meg a belépési
            tokent.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <form onSubmit={submit} className="flex flex-col gap-3">
            <Label htmlFor="token">Belépési token</Label>
            <Input
              id="token"
              type="password"
              autoComplete="current-password"
              autoFocus
              value={token}
              onChange={(e) => setToken(e.target.value)}
              aria-invalid={error !== null}
              aria-describedby={error ? "token-error" : undefined}
            />
            {error && (
              <p
                id="token-error"
                role="alert"
                className="text-sm text-destructive"
              >
                {error}
              </p>
            )}
            <Button type="submit" disabled={busy || token.trim() === ""}>
              {busy ? "Belépés…" : "Belépés"}
            </Button>
          </form>
        </CardContent>
      </Card>
    </main>
  )
}
