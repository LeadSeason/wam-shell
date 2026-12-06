import type { AccountUsage, UsageWindow, WindowKind } from "./types"

// PURE: which window matters, how it reads, and what changed between two
// readings. The rule the user stated is the first function here:
//
//     if a weekly limit is hit, the 5-hour limit becomes irrelevant —
//     you cannot consume it while a weekly limit is in place
//
// which live data confirmed the same day: Kimi reported its weekly
// allowance used up while the 5-hour window read 100% free. A pill that
// showed "K 100%" there would be the exact lie this module exists to
// prevent.

export type WindowState = "ok" | "warn" | "critical" | "exhausted"

/** longer limits outrank shorter ones; `info` pools never rank */
const RANK: Record<WindowKind, number> = { info: 0, session: 1, weekly: 2, monthly: 3 }

/**
 * Is this window's reading still about the present? One whose reset
 * time has passed is a fact about the previous window: unknown until the
 * next poll, never "still exhausted" and never "available" either.
 */
export function isLive(w: UsageWindow, nowMs: number): boolean {
    return w.kind !== "info" && (w.resetsAt === null || w.resetsAt > nowMs)
}

function recoversFirst(a: UsageWindow, b: UsageWindow): number {
    // a null reset time sorts last: "unknown" is never "soonest"
    if (a.resetsAt === b.resetsAt) return 0
    if (a.resetsAt === null) return 1
    if (b.resetsAt === null) return -1
    return a.resetsAt - b.resetsAt
}

/**
 * The one window of an account that decides what the user can still do:
 *
 * 1. an exhausted limit, the longest first (monthly > weekly > session)
 *    — the weekly pool is what stops the account whatever the 5-hour
 *    one says; between two exhausted ones, the one that recovers first
 * 2. otherwise the one with the least left; a tie goes to the longer
 *    limit, because it is the slower to come back
 *
 * `info` windows and windows whose reset time has passed never bind.
 * null when the account reports nothing usable.
 */
export function bindingWindow(account: AccountUsage, nowMs: number): UsageWindow | null {
    const live = account.windows.filter(w => isLive(w, nowMs))
    const exhausted = live.filter(w => w.exhausted)
    if (exhausted.length > 0)
        return exhausted.sort((a, b) => RANK[b.kind] - RANK[a.kind] || recoversFirst(a, b))[0]
    const scored = live.filter(w => w.remainingPct !== null)
    if (scored.length === 0) return null
    return scored.sort(
        (a, b) => a.remainingPct! - b.remainingPct! || RANK[b.kind] - RANK[a.kind],
    )[0]
}

/**
 * The longer limit that makes this window unusable: "weekly" for a
 * 5-hour window under an exhausted weekly limit, "monthly" for either
 * under an exhausted monthly one. null when nothing pauses it.
 */
export function pausedByKind(
    account: AccountUsage,
    w: UsageWindow,
    nowMs: number,
): WindowKind | null {
    // an info pool is a different resource: a reached limit pauses the
    // shorter LIMITS, never the tool quota beside them
    if (w.kind === "info") return null
    const blockers = account.windows.filter(
        o => o.exhausted && RANK[o.kind] > RANK[w.kind] && isLive(o, nowMs),
    )
    return blockers.length === 0
        ? null
        : blockers.sort((a, b) => RANK[b.kind] - RANK[a.kind])[0].kind
}

export function pausedNote(blocker: WindowKind): string {
    return blocker === "monthly"
        ? "paused — monthly limit in effect"
        : "paused — weekly limit in effect"
}

/** how a window reads at a glance. A window without a percentage is "ok" — unknown is not a warning */
export function windowState(
    w: UsageWindow,
    warnPercent: number,
    criticalPercent: number,
): WindowState {
    if (w.exhausted) return "exhausted"
    if (w.remainingPct === null) return "ok"
    if (w.remainingPct <= criticalPercent) return "critical"
    if (w.remainingPct <= warnPercent) return "warn"
    return "ok"
}

/** the CSS classes for a state; "ok" adds none */
export function stateClass(state: WindowState | "error"): string[] {
    return state === "ok" ? [] : [state]
}

export interface Transition {
    accountId: string
    windowId: string
    kind: "reached" | "reset"
}

/**
 * The limit events between two readings: a window that became
 * exhausted ("reached") and one that stopped being ("reset"). A window
 * that merely vanished from the reply is neither — that is a shape
 * change, not an event. `info` pools never report events.
 */
export function transitions(prev: AccountUsage[], next: AccountUsage[]): Transition[] {
    const before = new Map(prev.map(a => [a.id, a]))
    const out: Transition[] = []
    for (const a of next) {
        const old = before.get(a.id)
        for (const w of a.windows) {
            if (w.kind === "info") continue
            const was = old?.windows.find(x => x.id === w.id)?.exhausted ?? false
            if (w.exhausted && !was) out.push({ accountId: a.id, windowId: w.id, kind: "reached" })
            else if (!w.exhausted && was)
                out.push({ accountId: a.id, windowId: w.id, kind: "reset" })
        }
    }
    return out
}

/**
 * When a window was FIRST seen exhausted, carried across polls (and,
 * through the snapshot cache, restarts): the center row's time, so a
 * limit reached on Tuesday does not read as news every time a number
 * moves. Windows no longer exhausted drop out.
 */
export function trackExhausted(
    prev: Record<string, number> | undefined,
    windows: UsageWindow[],
    nowMs: number,
): Record<string, number> {
    const out: Record<string, number> = {}
    for (const w of windows) if (w.exhausted) out[w.id] = prev?.[w.id] ?? nowMs
    return out
}

/** the earliest reset still in the future, for the one-shot re-poll; null when none is known */
export function nextResetMs(accounts: AccountUsage[], nowMs: number): number | null {
    let next: number | null = null
    for (const a of accounts)
        for (const w of a.windows) {
            if (w.resetsAt === null || w.resetsAt <= nowMs) continue
            if (next === null || w.resetsAt < next) next = w.resetsAt
        }
    return next
}
