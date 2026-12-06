// AI subscription usage: the shapes everything else is written against.
//
// A PROVIDER is described by a recipe — where to ask, how to authenticate
// and which windows the reply carries. Recipes are data, not code: the
// three shipped presets (lib/aiUsage/presets.ts) and a user's
// [[ai_usage.provider]] blocks in config.toml share this schema, and one
// engine (lib/aiUsage/engine.ts) evaluates both. There is no standard
// usage/quota API across AI vendors, but they all share one shape — GET
// a JSON document with a static token and read N windows out of it —
// and that is what a recipe describes.

/**
 * Where a value sits in a reply: dot-separated keys, a numeric segment
 * indexing an array ("limits.0.detail.remaining"). A list of paths is
 * tried in order and the first that resolves wins — for fields whose
 * name changed between generations of a vendor's response.
 */
export type PathSpec = string | string[]

/** what a `where` / `exhaustedWhen` / `okWhen` field may be compared against */
export type RecipeValue = string | number | boolean

/**
 * How a window relates to the others of its account. `info` pools are a
 * different resource (Z.ai's monthly tool quota): they are shown with
 * their counts but never decide what the pill shows, never dim a
 * shorter window and never raise a center row — an empty tool quota
 * does not pause the 5-hour limit.
 */
export type WindowKind = "session" | "weekly" | "monthly" | "info"

export interface WindowRecipe {
    /** stable id: row identity, center item ids, exhausted-since keys */
    id: string
    /** "5-hour limit", "Weekly limit" — the center row says "<label> reached" */
    label: string
    kind: WindowKind
    /** path to the object (or array) the other paths resolve against; the reply root by default */
    from?: PathSpec
    /**
     * with an array at `from`: the first element whose fields all equal
     * these (Z.ai names its pools by type/unit/number, never by index).
     * Keys may be dot paths into the element
     */
    where?: Record<string, RecipeValue>
    usedPct?: PathSpec
    remainingPct?: PathSpec
    used?: PathSpec
    total?: PathSpec
    remaining?: PathSpec
    /** whether the percentage fields are 0..100 (default) or 0..1 */
    scale?: "percent" | "ratio"
    /** an absolute reset time: ISO 8601, epoch seconds or milliseconds */
    resetsAt?: PathSpec
    /** …or a relative one: seconds from the fetch */
    resetsIn?: PathSpec
    /** a sibling field that says "blocked" outright (OpenCode Go: status = "rate-limited") */
    exhaustedWhen?: Record<string, RecipeValue>
    /** absent from the reply → no row, no warning; required windows warn once */
    optional?: boolean
}

export interface ProviderRecipe {
    /** "zai-coding-plan" — the OpenCode provider id where the login comes from */
    id: string
    name: string
    /** one letter for the panel pill; the first letter of `name` by default */
    tag?: string
    url: string
    /** opened by the center row and the pane's link button */
    dashboard?: string
    /** "raw" sends the bare key in Authorization (Z.ai rejects the Bearer prefix) */
    auth: "bearer" | "raw"
    /** extra static headers */
    headers?: Record<string, string>
    /** env var, or that key in ~/.config/wam-shell/ai-usage.env */
    tokenEnv?: string
    /**
     * integration id in OpenCode's credential store — the active key for
     * it in OpenCode's database (`opencode auth login`, /connect), with
     * the older auth.json entry as the fallback
     */
    opencode?: string
    /** a JSON file holding the token, and the path to it inside */
    tokenFile?: string
    tokenPath?: string
    /** path to a plan label ("pro", "LEVEL_INTERMEDIATE") */
    plan?: string
    /**
     * root fields that must match for the reply to count as a success —
     * only when PRESENT. Vendors that answer HTTP 200 with a business
     * error code are caught here (Z.ai: `success`); an older reply that
     * lacks the field still passes
     */
    okWhen?: Record<string, RecipeValue>
    /** HTTP status → the known fix, shown under the vendor's own message */
    errorMessages?: Record<string, string>
    /** where a vendor's error text lives; the defaults cover most APIs */
    errorPaths?: PathSpec[]
    windows: WindowRecipe[]
}

/** one limit window, normalised: what every surface renders */
export interface UsageWindow {
    id: string
    label: string
    kind: WindowKind
    /** 0..100 */
    usedPct: number | null
    remainingPct: number | null
    /** counts when the API reports them (requests, credits) */
    used: number | null
    total: number | null
    remaining: number | null
    /** epoch ms, null when the vendor gives none */
    resetsAt: number | null
    exhausted: boolean
}

/**
 * A sync problem on one account. `fatal` means the reading cannot be
 * trusted to update (key rejected, no subscription): the pill shows "!"
 * instead of a number. A transient one (rate limit, a 500) keeps the
 * last reading on screen and only explains itself.
 */
export interface AccountProblem {
    /** the vendor's own message when it sent one, else ours */
    text: string
    /** how to fix it, when the recipe knows */
    hint?: string
    fatal: boolean
}

export interface AccountUsage {
    id: string
    name: string
    tag: string
    plan: string | null
    windows: UsageWindow[]
    /** epoch ms of the last good reply */
    fetchedAt: number
    problem: AccountProblem | null
    /** window id → epoch ms it was first seen exhausted (survives restarts) */
    exhaustedSince: Record<string, number>
}
