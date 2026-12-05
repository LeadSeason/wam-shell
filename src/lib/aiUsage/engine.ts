import { isBackoffStatus } from "../providerCore"
import type {
    AccountProblem,
    PathSpec,
    ProviderRecipe,
    RecipeValue,
    UsageWindow,
    WindowRecipe,
} from "./types"

// PURE: turns one recipe and one reply into normalised windows. No I/O,
// no GTK, no clock of its own (the fetch time is passed in) — which is
// what lets the suite pin every vendor shape without a network.
//
// The rule throughout is TOLERANCE. These endpoints are vendor contracts
// that change without notice (Z.ai renamed TOKENS_LIMIT to CREDIT_LIMIT
// between two first-party documents; Kimi grew a second response
// generation in November 2026). A field that is missing yields a null,
// a window that is missing yields no row, and a reply that is nonsense
// yields no windows — never a throw, because a usage readout is the last
// thing that should be able to take a shell down.

// integers and decimals in plain or exponent notation. `Number()` alone
// would also accept "0x10", "" and "Infinity", none of which a quota is
const NUMBER = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/

// a bare number is milliseconds above this and seconds below it: every
// unix-second stamp in use is ~1.7e9 and every millisecond one ~1.7e12
const EPOCH_MS_FLOOR = 1e11

/**
 * Read a path out of a reply. "" (and every other path) is the root;
 * a list of paths resolves to the first one that is present.
 */
export function getPath(root: unknown, path: PathSpec): unknown {
    if (Array.isArray(path)) {
        for (const p of path) {
            const v = getPath(root, p)
            if (v !== undefined) return v
        }
        return undefined
    }
    let cur: unknown = root
    for (const seg of path.split(".")) {
        if (seg === "") continue
        if (cur === null || typeof cur !== "object") return undefined
        if (Array.isArray(cur)) {
            const i = Number(seg)
            if (!Number.isInteger(i) || i < 0 || i >= cur.length) return undefined
            cur = cur[i]
        } else {
            cur = (cur as Record<string, unknown>)[seg]
        }
    }
    return cur
}

/** a finite number, or null: a number, or a string holding one (Kimi sends its counters as strings) */
export function toNumber(v: unknown): number | null {
    if (typeof v === "number") return Number.isFinite(v) ? v : null
    if (typeof v !== "string") return null
    const t = v.trim()
    if (!NUMBER.test(t)) return null
    const n = Number(t)
    return Number.isFinite(n) ? n : null
}

/** 0..100, or null. `scale` says whether the vendor counts in percent or in ratios */
export function toPercent(v: unknown, scale: "percent" | "ratio"): number | null {
    const n = toNumber(v)
    if (n === null) return null
    return clamp(n * (scale === "ratio" ? 100 : 1))
}

export function clamp(pct: number): number {
    return Math.min(100, Math.max(0, pct))
}

/**
 * An instant as epoch ms, or null. Accepts ISO 8601 (the fraction is cut
 * to milliseconds first — Kimi has been seen sending nanoseconds), epoch
 * seconds and epoch milliseconds, each as a number or a numeric string.
 */
export function toEpochMs(v: unknown): number | null {
    if (typeof v === "number") return Number.isFinite(v) ? fromEpoch(v) : null
    if (typeof v !== "string") return null
    const t = v.trim()
    if (!t) return null
    if (NUMBER.test(t)) return fromEpoch(Number(t))
    const ms = Date.parse(t.replace(/(\.\d{3})\d+/, "$1"))
    return Number.isNaN(ms) ? null : ms
}

function fromEpoch(n: number): number {
    return n > EPOCH_MS_FLOOR ? n : n * 1000
}

/** a recipe comparison: a number matches its string spelling ("3" equals 3) */
export function looseEquals(actual: unknown, expected: RecipeValue): boolean {
    if (typeof expected === "number") return toNumber(actual) === expected
    if (typeof expected === "boolean") return actual === expected
    return typeof actual === "string" ? actual === expected : String(actual) === expected
}

/**
 * Does every field match? A missing field never does. Used for `where`
 * (selecting an array element), `exhaustedWhen` and `okWhen`.
 */
export function matchesWhere(obj: unknown, where: Record<string, RecipeValue>): boolean {
    if (obj === null || typeof obj !== "object") return false
    return Object.entries(where).every(([path, expected]) =>
        looseEquals(getPath(obj, path), expected),
    )
}

/**
 * Every field that is PRESENT matches. The variant `okWhen` needs: an
 * older reply that simply lacks the field is still a success, a reply
 * that carries `success: false` is not.
 */
export function presentFieldsMatch(obj: unknown, where: Record<string, RecipeValue>): boolean {
    if (obj === null || typeof obj !== "object") return false
    return Object.entries(where).every(([path, expected]) => {
        const actual = getPath(obj, path)
        return actual === undefined || looseEquals(actual, expected)
    })
}

/** the object a window's paths resolve against: the root, a path into it, or a selected array element */
export function resolveBase(json: unknown, w: WindowRecipe): unknown {
    const base = w.from === undefined ? json : getPath(json, w.from)
    if (base === undefined || base === null) return undefined
    const { where } = w
    if (where === undefined) return base
    if (Array.isArray(base)) return base.find(item => matchesWhere(item, where))
    return matchesWhere(base, where) ? base : undefined
}

/**
 * One window, or null when the reply does not carry it. Percentages and
 * counts are derived from each other where possible, so a recipe only
 * names the fields the vendor actually sends.
 */
export function parseWindow(
    w: WindowRecipe,
    json: unknown,
    fetchedAtMs: number,
): UsageWindow | null {
    const base = resolveBase(json, w)
    if (base === undefined) return null

    const pick = (spec?: PathSpec) => (spec === undefined ? undefined : getPath(base, spec))
    const scale = w.scale ?? "percent"
    let usedPct = w.usedPct === undefined ? null : toPercent(pick(w.usedPct), scale)
    let remainingPct = w.remainingPct === undefined ? null : toPercent(pick(w.remainingPct), scale)
    let used = toNumber(pick(w.used))
    let total = toNumber(pick(w.total))
    let remaining = toNumber(pick(w.remaining))

    // counts first: any two of used / total / remaining give the third.
    // A count may go negative in the derivation (over quota); the
    // percentage already says "exhausted", the count only reads badly
    if (total === null && used !== null && remaining !== null) total = used + remaining
    if (used === null && total !== null && remaining !== null) used = Math.max(0, total - remaining)
    if (remaining === null && total !== null && used !== null) remaining = Math.max(0, total - used)
    // then percentages: from each other first, so what the vendor sent
    // is kept and the other side agrees with it (its 42 is not
    // contradicted by a derived 42.3), and from the counts only when it
    // sent no percentage at all
    const share = (n: number) => (total !== null && total > 0 ? clamp((n / total) * 100) : null)
    if (usedPct === null && remainingPct !== null) usedPct = 100 - remainingPct
    if (remainingPct === null && usedPct !== null) remainingPct = 100 - usedPct
    if (usedPct === null && used !== null) usedPct = share(used)
    if (remainingPct === null && remaining !== null) remainingPct = share(remaining)

    let resetsAt = w.resetsAt === undefined ? null : toEpochMs(pick(w.resetsAt))
    if (resetsAt === null && w.resetsIn !== undefined) {
        const seconds = toNumber(pick(w.resetsIn))
        if (seconds !== null) resetsAt = fetchedAtMs + seconds * 1000
    }

    let exhausted = false
    if (w.exhaustedWhen && matchesWhere(base, w.exhaustedWhen)) exhausted = true
    // a zero count is the vendor's own "nothing left"; a percentage
    // floored to 100 is OpenCode Go's, where only `status` tells "just
    // used up" from "being rejected" — both are exhausted either way
    else if (remaining !== null && remaining <= 0) exhausted = true
    else if (usedPct !== null && usedPct >= 100) exhausted = true

    if (usedPct === null && remainingPct === null && used === null && remaining === null)
        return null // the fields are there but hold nothing usable

    return {
        id: w.id,
        label: w.label,
        kind: w.kind,
        usedPct,
        remainingPct,
        used,
        total,
        remaining,
        resetsAt,
        exhausted,
    }
}

/**
 * Every window the reply carries. A REQUIRED window that is missing is
 * reported — that is the signal that a vendor changed shape — through
 * the callback, so the caller can say it once per session.
 */
export function parseWindows(
    recipe: ProviderRecipe,
    json: unknown,
    fetchedAtMs: number,
    report?: (message: string) => void,
): UsageWindow[] {
    const out: UsageWindow[] = []
    for (const w of recipe.windows) {
        const window = parseWindow(w, json, fetchedAtMs)
        if (window) out.push(window)
        else if (!w.optional)
            report?.(`ai_usage: ${recipe.id}: window "${w.id}" missing from reply`)
    }
    return out
}

/** the plan label at the recipe's path, or null */
export function planLabel(recipe: ProviderRecipe, json: unknown): string | null {
    if (!recipe.plan) return null
    const v = getPath(json, recipe.plan)
    if (typeof v !== "string" || v.trim() === "") return null
    // Kimi spells it LEVEL_INTERMEDIATE; "Level Intermediate" reads, the
    // constant does not. Anything already human ("pro", "Max") is kept
    return /^[A-Z0-9]+(_[A-Z0-9]+)*$/.test(v)
        ? v
              .split("_")
              .filter(Boolean)
              .map(word => word.charAt(0) + word.slice(1).toLowerCase())
              .join(" ")
        : v
}

export type ReplyKind = "ok" | "auth" | "backoff" | "bad" | "business"

/**
 * What a reply IS, beyond ok/not: "auth" means this key does not work
 * and re-sending it every poll helps nobody, "backoff" means the server
 * said how long to stop for, "business" is an HTTP 200 carrying an
 * error code.
 */
export function replyKind(recipe: ProviderRecipe, status: number, json: unknown): ReplyKind {
    if (status === 401 || status === 403) return "auth"
    if (isBackoffStatus(status)) return "backoff"
    if (status < 200 || status >= 300) return "bad"
    if (recipe.okWhen && !presentFieldsMatch(json, recipe.okWhen)) return "business"
    return "ok"
}

const DEFAULT_ERROR_PATHS: PathSpec[] = ["error.message", "message", "msg"]
const MAX_ERROR_CHARS = 300

/** the vendor's own error text, wherever this API keeps it; null when it sent none */
export function vendorError(recipe: ProviderRecipe, json: unknown): string | null {
    const paths = recipe.errorPaths ?? DEFAULT_ERROR_PATHS
    for (const p of paths) {
        const v = getPath(json, p)
        if (typeof v === "string" && v.trim() !== "") {
            const t = v.trim()
            return t.length > MAX_ERROR_CHARS ? `${t.slice(0, MAX_ERROR_CHARS - 1)}…` : t
        }
    }
    return null
}

/**
 * The first sentence, capped: a vendor's message is written for a log
 * ("This API key has expired. Create a new API key in OpenCode Console
 * and replace it in your client or secret store. Signing in again will
 * not renew this key. …"), and a panel has one line for it. The fix is
 * the recipe's to state.
 */
export function firstSentence(text: string): string {
    const m = text.match(/^.*?[.!?](?=\s|$)/)
    const head = m ? m[0] : text
    return head.length > 140 ? `${head.slice(0, 139)}…` : head
}

/** the problem a non-ok reply leaves on the account */
export function replyProblem(
    recipe: ProviderRecipe,
    kind: Exclude<ReplyKind, "ok" | "backoff">,
    status: number,
    json: unknown,
): AccountProblem {
    const vendor = vendorError(recipe, json)
    if (kind === "auth") {
        const known = recipe.errorMessages?.[String(status)]
        const text = (vendor && firstSentence(vendor)) ?? known
        if (!text) return { text: `Key rejected (HTTP ${status})`, fatal: true }
        // the vendor's message is the what; the recipe's known fix is the how
        return vendor && known ? { text, hint: known, fatal: true } : { text, fatal: true }
    }
    const why = vendor ? `: ${firstSentence(vendor)}` : ""
    return kind === "business"
        ? { text: `${recipe.name} reported an error${why}`, fatal: false }
        : { text: `Couldn't sync (HTTP ${status})${why} — retrying next poll`, fatal: false }
}
