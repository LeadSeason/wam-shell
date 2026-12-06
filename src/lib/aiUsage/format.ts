import * as tz from "../tz"
import { MONTHS, WEEKDAYS } from "../relTime"
import type { UsageWindow } from "./types"

// PURE formatters for the usage surfaces. Every "when" is printed twice
// on purpose — relative, because "in 22m" is the answer to "can I keep
// working", and as a clock time, because "16:00" is the answer to
// "when exactly" and, unlike a countdown, never goes stale between two
// polls. Clock times are in the configured zone (lib/tz), and day and
// month names are relTime's English lists — the same ones the rest of
// the shell draws.

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

/** "22m", "1h 12m", "2d 4h", "12d" — a duration, floored to the minute */
export function formatUntil(ms: number): string {
    if (ms <= 0) return "now"
    const minutes = Math.floor(ms / MINUTE)
    if (minutes < 1) return "<1m"
    if (minutes < 60) return `${minutes}m`
    const hours = Math.floor(minutes / 60)
    if (hours < 24) return minutes % 60 ? `${hours}h ${minutes % 60}m` : `${hours}h`
    const days = Math.floor(hours / 24)
    return hours % 24 ? `${days}d ${hours % 24}h` : `${days}d`
}

/** "in 2h 37m"; "" when the vendor gave no reset time */
export function formatCountdown(atMs: number | null, nowMs: number): string {
    return atMs === null ? "" : `in ${formatUntil(atMs - nowMs)}`
}

// whole civil days between two instants in the configured zone — atMs
// gives each day's midnight, so a 23- or 25-hour DST day still counts 1
function daysBetween(aMs: number, bMs: number): number {
    const a = tz.civil(aMs)
    const b = tz.civil(bMs)
    return Math.round((tz.atMs(a.y, a.m, a.d) - tz.atMs(b.y, b.m, b.d)) / DAY)
}

/**
 * The clock time an instant lands on: "16:00" later today, "Thu 19:12"
 * within the week, "1 Jan" beyond it (with the year when it is not this
 * one).
 */
export function formatClock(atMs: number, nowMs: number): string {
    const dt = tz.fromMs(atMs)
    const time = dt.format("%H:%M") ?? ""
    const days = daysBetween(atMs, nowMs)
    if (days === 0) return time
    if (days > 0 && days < 7) return `${WEEKDAYS[dt.get_day_of_week() - 1].slice(0, 3)} ${time}`
    const date = `${dt.get_day_of_month()} ${MONTHS[dt.get_month() - 1].slice(0, 3)}`
    return dt.get_year() === tz.fromMs(nowMs).get_year() ? date : `${date} ${dt.get_year()}`
}

/** "in 2h 37m · 16:00" — both answers on one line; "no reset time" when the vendor sent none */
export function formatReset(atMs: number | null, nowMs: number): string {
    if (atMs === null) return "no reset time"
    return `${formatCountdown(atMs, nowMs)} · ${formatClock(atMs, nowMs)}`
}

// Remaining is rounded UP and used DOWN, so the two never cross: a
// window with 0.4% left reads "1% left", never "0% left" — on this
// readout "0%" means the limit is reached
export function pctRemaining(remainingPct: number | null): string {
    return remainingPct === null ? "–" : `${Math.ceil(remainingPct)}%`
}

export function pctUsed(usedPct: number | null): string {
    return usedPct === null ? "–" : `${Math.floor(usedPct)}%`
}

/** "16,149" — grouped for reading, always en-US whatever the locale */
export function group(n: number): string {
    const rounded = Math.round(Math.abs(n)).toString()
    return `${n < 0 ? "-" : ""}${rounded.replace(/\B(?=(\d{3})+(?!\d))/g, ",")}`
}

/** the counts behind a percentage, when the vendor reports any: "16,149 / 28,000 left" */
export function countsLabel(w: UsageWindow): string {
    if (w.remaining !== null && w.total !== null)
        return `${group(w.remaining)} / ${group(w.total)} left`
    if (w.used !== null && w.total !== null) return `${group(w.used)} / ${group(w.total)} used`
    if (w.remaining !== null) return `${group(w.remaining)} left`
    if (w.used !== null) return `${group(w.used)} used`
    return ""
}

/** "66% used · 34% left" */
export function usageLine(w: UsageWindow): string {
    return `${pctUsed(w.usedPct)} used · ${pctRemaining(w.remainingPct)} left`
}

/** "just now", "2m ago", "3h ago", "2d ago" */
export function formatUpdated(fetchedAt: number, nowMs: number): string {
    const age = Math.max(0, nowMs - fetchedAt)
    if (age < MINUTE) return "just now"
    if (age < HOUR) return `${Math.floor(age / MINUTE)}m ago`
    if (age < DAY) return `${Math.floor(age / HOUR)}h ago`
    return `${Math.floor(age / DAY)}d ago`
}

/**
 * Past two poll intervals (+ a minute of grace) without a reading: the
 * number on screen is history, and the surfaces say so.
 */
export function isStale(fetchedAt: number, nowMs: number, pollMinutes: number): boolean {
    return nowMs - fetchedAt > pollMinutes * 2 * MINUTE + MINUTE
}
