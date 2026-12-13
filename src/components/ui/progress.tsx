import { cn } from "@/lib/utils"

/**
 * A determinate (value 0–100) or indeterminate (value null) progress bar with its ARIA values.
 * `valueText` is what assistive technology reads instead of the bare percentage.
 */
function Progress({
  value,
  label,
  valueText,
  className,
}: {
  value: number | null
  label: string
  valueText: string
  className?: string
}) {
  const determinate = value !== null
  return (
    <div
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      {...(determinate ? { "aria-valuenow": value } : {})}
      aria-valuetext={valueText}
      data-slot="progress"
      className={cn("relative h-1.5 w-full overflow-hidden rounded-full bg-muted", className)}
    >
      <div
        data-slot="progress-indicator"
        className={cn("h-full rounded-full bg-primary transition-[width] duration-300", !determinate && "w-1/3 animate-pulse")}
        style={determinate ? { width: `${value}%` } : undefined}
      />
    </div>
  )
}

export { Progress }
