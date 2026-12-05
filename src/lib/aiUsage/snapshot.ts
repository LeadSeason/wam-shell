import type { AccountUsage, UsageWindow, WindowKind } from "./types"

// PURE: the snapshot cache's text <-> accounts. The cache is what puts a
// reading on the bar at login instead of a blank pill until the first
// poll answers, and what keeps "first seen exhausted" (the center row's
// time) across restarts.
//
// It is a file in the user's cache dir that survives updates, so it gets
// the same treatment as cache.ts: every field is checked and a bad one
// is no field. `JSON.parse("null")` returns null rather than throwing,
// and a `null` reaching a GObject getter or a `createState` setter is a
// crash at startup — in the one module whose whole job is to be inert.

const KINDS: readonly WindowKind[] = ["session", "weekly", "monthly", "info"]

type Table = Record<string, unknown>

const table = (v: unknown): Table | null =>
    v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Table) : null

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null)
const str = (v: unknown): string | null => (typeof v === "string" ? v : null)

export function parseWindowSnapshot(raw: unknown): UsageWindow | null {
    const o = table(raw)
    if (!o) return null
    const id = str(o.id)
    const label = str(o.label)
    const kind = KINDS.includes(o.kind as WindowKind) ? (o.kind as WindowKind) : null
    if (!id || !label || !kind) return null
    return {
        id,
        label,
        kind,
        usedPct: num(o.usedPct),
        remainingPct: num(o.remainingPct),
        used: num(o.used),
        total: num(o.total),
        remaining: num(o.remaining),
        resetsAt: num(o.resetsAt),
        exhausted: o.exhausted === true,
    }
}

/** the file's text as accounts. Unusable as a whole -> [] (reported); one bad window -> that window is dropped */
export function parseSnapshot(text: string, onError?: (e: unknown) => void): AccountUsage[] {
    let parsed: unknown
    try {
        parsed = JSON.parse(text)
    } catch (e) {
        onError?.(e)
        return []
    }
    const root = table(parsed)
    if (!root || !Array.isArray(root.accounts)) {
        onError?.(new Error("expected { accounts: [] }"))
        return []
    }
    const out: AccountUsage[] = []
    for (const raw of root.accounts) {
        const a = table(raw)
        if (!a) continue
        const id = str(a.id)
        const name = str(a.name)
        if (!id || !name) continue

        const p = table(a.problem)
        // built without an absent `hint` key, so a problem round-trips
        // through the file as the same object it was
        const problem =
            p && typeof p.text === "string"
                ? {
                      text: p.text,
                      ...(str(p.hint) ? { hint: str(p.hint)! } : {}),
                      fatal: p.fatal === true,
                  }
                : null
        const exhaustedSince: Record<string, number> = {}
        const since = table(a.exhaustedSince)
        if (since)
            for (const [k, v] of Object.entries(since)) {
                const n = num(v)
                if (n !== null) exhaustedSince[k] = n
            }
        out.push({
            id,
            name,
            tag: str(a.tag) || name.charAt(0).toUpperCase(),
            plan: str(a.plan),
            windows: Array.isArray(a.windows)
                ? a.windows.map(parseWindowSnapshot).filter((w): w is UsageWindow => w !== null)
                : [],
            fetchedAt: num(a.fetchedAt) ?? 0,
            problem,
            exhaustedSince,
        })
    }
    return out
}

export function snapshotText(accounts: AccountUsage[]): string {
    return JSON.stringify({ v: 1, accounts })
}
