import { bindingWindow, pausedByKind, pausedNote, windowState, type WindowState } from "./binding"
import {
    countsLabel,
    formatClock,
    formatCountdown,
    formatReset,
    pctRemaining,
    usageLine,
} from "./format"
import type { AccountUsage, UsageWindow } from "./types"

// PURE: what each surface SAYS, before GTK gets involved — the same
// role widgets/notifications/rowData.ts plays for the banner and the
// center. Detail rises with the surface:
//
//   segment   the panel pill: one letter, one percentage
//   summary   the popover and the quick settings card: name, meter,
//             the window that binds right now, when it comes back
//   window    the pane: every window with used, left, counts, both
//             reset times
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
