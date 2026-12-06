import {
  CircleAlert,
  CircleCheck,
  CircleDashed,
  OctagonAlert,
} from "lucide-react"

import { Badge } from "@/components/ui/badge"
import { cn } from "@/lib/utils"

export type Tone = "good" | "warning" | "critical" | "neutral"

const ICON = {
  good: CircleCheck,
  warning: CircleAlert,
  critical: OctagonAlert,
  neutral: CircleDashed,
}
const ICON_COLOR: Record<Tone, string> = {
  good: "text-good",
  warning: "text-warning",
  critical: "text-critical",
  neutral: "text-muted-foreground",
}

/** A state shown as icon + words: the color is never the only carrier. */
export function ToneBadge({
  tone,
  children,
  className,
}: {
  tone: Tone
  children: React.ReactNode
  className?: string
}) {
  const Icon = ICON[tone]
  return (
    <Badge variant="outline" className={cn("gap-1.5 font-medium", className)}>
      <Icon aria-hidden className={cn("size-3.5", ICON_COLOR[tone])} />
      {children}
    </Badge>
  )
}

/** Signed money or percentage: a gain is marked with the success ink, a loss stays in the text color. */
export function Delta({
  value,
  children,
  className,
}: {
  value: number | null
  children: React.ReactNode
  className?: string
}) {
  return (
    <span
      className={cn(
        "tabular-nums",
        value != null && value > 0 && "text-success",
        className
      )}
    >
      {children}
    </span>
  )
}
