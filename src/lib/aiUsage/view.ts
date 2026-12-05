import { bindingWindow, pausedByKind, pausedNote, windowState, type WindowState } from "./binding"
import {
    countsLabel,
    formatClock,
    formatCountdown,
    formatReset,
    formatUntil,
    formatUpdated,
    isStale,
    pctRemaining,
    usageLine,
} from "./format"
import type { AccountUsage, UsageWindow } from "./types"

// PURE: what each surface SAYS, before GTK gets involved — the same
// role widgets/notifications/rowData.ts plays for the banner and the
// center. Detail rises with the surface:
//
//   segment   the panel pill: one letter, one percentage per account
//   summary   its popover: per account, a name, a meter, the window
//             that binds right now, when it comes back
//   tile      the quick settings pill: every account reduced to the
//             one line a pill's subtitle has room for — what can still
//             be used, or what comes back first
//   window    the details pane: every window with used, left, counts,
//             both reset times
//   tooltip   the hover text: every window, clock times only
//
// so a wording change is a test away from every surface at once.

export type Tone = WindowState | "error" | "unknown"

/** CSS classes for a tone; the neutral ones add none */
export function toneClass(tone: Tone): string[] {
    return tone === "ok" || tone === "unknown" ? [] : [tone]
}

export interface SegmentView {
    tag: string
    /** "34%", "0%" when the limit is reached, "!" for a rejected key, "–" for nothing to show */
    text: string
    tone: Tone
}

export function segment(
    a: AccountUsage,
    nowMs: number,
    warnPercent: number,
    criticalPercent: number,
): SegmentView {
    if (a.problem?.fatal) return { tag: a.tag, text: "!", tone: "error" }
    const b = bindingWindow(a, nowMs)
    if (!b) return { tag: a.tag, text: "–", tone: "unknown" }
    if (b.exhausted) return { tag: a.tag, text: "0%", tone: "exhausted" }
    if (b.remainingPct === null) return { tag: a.tag, text: "–", tone: "unknown" }
    return {
        tag: a.tag,
        text: pctRemaining(b.remainingPct),
        tone: windowState(b, warnPercent, criticalPercent),
    }
}

export interface SummaryView {
    tone: Tone
    name: string
    /** "34% left", "Limit reached", "No limits reported", a problem's text */
    headline: string
    /** "5-hour limit · in 2h 37m" — which window, when it comes back */
    detail: string
    /** 0..1 of the meter */
    fill: number
}

/** one account reduced to the window that decides what its user can still do */
export function summary(
    a: AccountUsage,
    nowMs: number,
    warnPercent: number,
    criticalPercent: number,
): SummaryView {
    // short on the right, the explanation on the line under: a vendor's
    // message is a sentence, and it belongs where it can wrap
    if (a.problem?.fatal)
        return {
            tone: "error",
            name: a.name,
            headline: "Error",
            detail: a.problem.hint ? `${a.problem.text} — ${a.problem.hint}` : a.problem.text,
            fill: 0,
        }
    const b = bindingWindow(a, nowMs)
    if (!b)
        return {
            tone: "unknown",
            name: a.name,
            headline: "–",
            detail: a.problem?.text ?? "No limits reported",
            fill: 0,
        }
    const countdown = b.resetsAt === null ? "no reset time" : formatCountdown(b.resetsAt, nowMs)
    return {
        tone: windowState(b, warnPercent, criticalPercent),
        name: a.name,
        headline: b.exhausted ? "Limit reached" : `${pctRemaining(b.remainingPct)} left`,
        detail: `${b.label} · ${countdown}`,
        fill: (b.remainingPct ?? 0) / 100,
    }
}

export interface DetailHead {
    name: string
    plan: string | null
    /** "Updated 2m ago" — and "— retrying" once the reading is too old to trust as live */
    updated: string
    stale: boolean
}

/** an account's heading in the pane: who, on what plan, and how fresh the numbers are */
export function detailHead(a: AccountUsage, nowMs: number, pollMinutes: number): DetailHead {
    const stale = isStale(a.fetchedAt, nowMs, pollMinutes)
    return {
        name: a.name,
        plan: a.plan,
        stale,
        updated:
            a.fetchedAt > 0
                ? `Updated ${formatUpdated(a.fetchedAt, nowMs)}${stale ? " — retrying" : ""}`
                : "Waiting for the first reading",
    }
}

export interface WindowView {
    id: string
    label: string
    tone: Tone | "paused"
    /** 0..1 of the meter */
    fill: number
    /** "66% used · 34% left" */
    usage: string
    /** "16,149 / 28,000 left", "" when the vendor reports no counts */
    counts: string
    /** "in 2h 37m · 16:00" */
    reset: string
    /** "limit reached", "paused — weekly limit in effect", "" */
    note: string
}

export function windowView(
    w: UsageWindow,
    a: AccountUsage,
    nowMs: number,
    warnPercent: number,
    criticalPercent: number,
): WindowView {
    const blocker = w.exhausted ? null : pausedByKind(a, w, nowMs)
    return {
        id: w.id,
        label: w.label,
        tone: w.exhausted
            ? "exhausted"
            : blocker
              ? "paused"
              : windowState(w, warnPercent, criticalPercent),
        fill: (w.remainingPct ?? 0) / 100,
        usage: usageLine(w),
        counts: countsLabel(w),
        reset: formatReset(w.resetsAt, nowMs),
        note: w.exhausted ? "limit reached" : blocker ? pausedNote(blocker) : "",
    }
}

/**
 * One account as hover text: every window with its clock times (never a
 * countdown — the text is built when a reading lands and would otherwise
 * age between polls) and every problem.
 */
export function accountTooltip(a: AccountUsage, nowMs: number): string {
    const head = [a.name, a.plan].filter(Boolean).join(" · ")
    const lines = a.windows.map(w => {
        const state = w.exhausted
            ? "reached"
            : w.remainingPct !== null
              ? `${pctRemaining(w.remainingPct)} left`
              : countsLabel(w) || "–"
        const bits = [`${w.label}: ${state}`]
        if (w.resetsAt !== null) bits.push(`resets ${formatClock(w.resetsAt, nowMs)}`)
        const blocker = w.exhausted ? null : pausedByKind(a, w, nowMs)
        if (blocker) bits.push(pausedNote(blocker))
        return `  ${bits.join(" · ")}`
    })
    if (a.problem) {
        lines.push(`  ${a.problem.fatal ? "Problem" : "Note"}: ${a.problem.text}`)
        if (a.problem.hint) lines.push(`  Fix: ${a.problem.hint}`)
    }
    return [head, ...lines].join("\n")
}

/** the pill's hover text: every account, separated by a blank line */
export function tooltip(accounts: AccountUsage[], nowMs: number): string {
    return accounts.map(a => accountTooltip(a, nowMs)).join("\n\n")
}

// "5-hour", "weekly": the first word of a window's label, which every
// shipped preset writes as its length — all a pill's subtitle has room
// for beside a tag
function shortKind(label: string): string {
    return label.trim().split(/\s+/)[0].toLowerCase()
}

/** what a quick settings pill's subtitle has room for at the default popup width */
export const PILL_MAX_CHARS = 18

export interface TileView {
    /**
     * One line for a quick settings pill's subtitle (18 characters at
     * the default popup width): "G 71% · 5-hour" while an account can
     * still be used, "K weekly in 4d 21h" once every one has reached a
     * limit, "O · login issue" when the only accounts are broken ones
     */
    subtitle: string
    /**
     * every account has reached its limit: nothing is usable until the
     * first one resets, and the pill is lit — the way a running sleep
     * timer lights its own
     */
    active: boolean
    /** every window of every account, for the hover */
    tooltip: string
}

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

/**
 * How long until a limit lifts, in the most precise form that fits
 * `room` characters. A day or more coarsens to whole days, less than a
 * day to whole hours ("4d 21h" → "4d", "23h 59m" → "23h"). Never "now":
 * a limit seconds from lifting reads as about to, not as if it already had.
 */
function countdown(resetsAt: number, nowMs: number, room: number): string {
    const ms = Math.max(0, resetsAt - nowMs)
    const hours = Math.floor(ms / HOUR)
    const coarse = ms >= DAY ? `${Math.floor(hours / 24)}d` : `${hours}h`
    const candidates = [ms < MINUTE ? "1m" : formatUntil(ms), coarse]
    return candidates.find(text => text.length <= room) ?? coarse
}

/** null sorts last: an unknown reset time is never "the soonest" */
function recoversFirst(a: number | null, b: number | null): number {
    if (a === b) return 0
    if (a === null) return 1
    if (b === null) return -1
    return a - b
}

/**
 * Every account reduced to the one line a quick settings pill has room
 * for, answering "what can I still use?":
 *
 * 1. an account that has NOT reached its limit — among several, the one
 *    with the least left, the next to run out — and how much is left of
 *    it: "G 71% · 5-hour"
 * 2. once every account has reached a limit, the one that comes back
 *    first, and when: "K weekly in 4d 21h"
 * 3. failing both (nothing but rejected keys): "O · login issue"
 *
 * A reached limit elsewhere does not take the line: with one account
 * blocked and another usable, the pill shows the usable one.
 */
export function tile(
    accounts: AccountUsage[],
    nowMs: number,
    maxChars: number = PILL_MAX_CHARS,
): TileView {
    const tip = tooltip(accounts, nowMs)
    const bindings = accounts
        .map(a => ({ a, b: bindingWindow(a, nowMs) }))
        .filter((x): x is { a: AccountUsage; b: UsageWindow } => x.b !== null)

    const usable = bindings
        .filter(x => !x.b.exhausted && x.b.remainingPct !== null)
        .sort((x, y) => x.b.remainingPct! - y.b.remainingPct!)[0]
    if (usable)
        return {
            subtitle: `${usable.a.tag} ${pctRemaining(usable.b.remainingPct!)} · ${shortKind(usable.b.label)}`,
            active: false,
            tooltip: tip,
        }

    const first = bindings
        .filter(x => x.b.exhausted)
        .sort((x, y) => recoversFirst(x.b.resetsAt, y.b.resetsAt))[0]
    if (first) {
        const tag = first.a.tag
        const kind = shortKind(first.b.label)
        const lead = `${tag} ${kind} in `
        const lines =
            first.b.resetsAt === null
                ? [`${tag} ${kind} reached`]
                : [
                      lead + countdown(first.b.resetsAt, nowMs, maxChars - lead.length),
                      // a pill too narrow for the window's name keeps the time
                      `${tag} in ${countdown(first.b.resetsAt, nowMs, maxChars - `${tag} in `.length)}`,
                  ]
        return {
            subtitle: lines.find(line => line.length <= maxChars) ?? lines[lines.length - 1],
            active: true,
            tooltip: tip,
        }
    }

    const broken = accounts.filter(a => a.problem?.fatal)
    if (broken.length === 1)
        return { subtitle: `${broken[0].tag} · login issue`, active: false, tooltip: tip }
    if (broken.length > 1)
        return {
            subtitle: `${broken.map(a => a.tag).join(" ")}: login issues`,
            active: false,
            tooltip: tip,
        }
    return { subtitle: "No limits reported", active: false, tooltip: tip }
}
