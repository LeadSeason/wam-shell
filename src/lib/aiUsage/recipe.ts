import type { PathSpec, ProviderRecipe, RecipeValue, WindowKind, WindowRecipe } from "./types"

// PURE validation of a user's [[ai_usage.provider]] blocks into recipes.
//
// Hand-rolled rather than a SectionReader, for the same reason
// [[panel]] is: these are anonymous tables in a list, and the useful
// label is the INDEX plus the id ("ai_usage.provider[1]"). The contract
// is the config reader's: a bad value is reported by name and that
// BLOCK is dropped — a typo in one provider must not take the shell
// down, and must not silently half-apply either.

export type Report = (message: string) => void

const KINDS: readonly WindowKind[] = ["session", "weekly", "monthly", "info"]
// ids end up in center item ids and log lines: keep them plain
const ID = /^[A-Za-z0-9][A-Za-z0-9_-]*$/

type Table = Record<string, unknown>
const table = (v: unknown): Table | null =>
    v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Table) : null

type Parsed<T> = { value: T; why?: undefined } | { value?: undefined; why: string }
const ok = <T>(value: T): Parsed<T> => ({ value })
const bad = (why: string): Parsed<never> => ({ why })
type Parser<T> = (v: unknown) => Parsed<T>

const show = (v: unknown) => JSON.stringify(v) ?? String(v)

const pString: Parser<string> = v =>
    typeof v === "string" && v.trim() !== "" ? ok(v) : bad("a non-empty string")

const pTag: Parser<string> = v =>
    typeof v === "string" && v.trim() !== "" ? ok(v.trim()) : bad("a non-empty string")

const pBool: Parser<boolean> = v => (typeof v === "boolean" ? ok(v) : bad("true or false"))

const pPathSpec: Parser<PathSpec> = v =>
    typeof v === "string" && v !== ""
        ? ok(v)
        : Array.isArray(v) && v.length > 0 && v.every(x => typeof x === "string" && x !== "")
          ? ok(v as string[])
          : bad("a path, or a list of paths")

const pScale: Parser<"percent" | "ratio"> = v =>
    v === "percent" || v === "ratio" ? ok(v) : bad('"percent" or "ratio"')

const pValueTable: Parser<Record<string, RecipeValue>> = v => {
    const t = table(v)
    if (!t) return bad("a table of string, number or boolean values")
    const out: Record<string, RecipeValue> = {}
    for (const [k, x] of Object.entries(t)) {
        if (typeof x === "number" && !Number.isFinite(x)) return bad("finite numbers only")
        if (x === null || !["string", "number", "boolean"].includes(typeof x))
            return bad(`a string, number or boolean for "${k}", got ${show(x)}`)
        out[k] = x as RecipeValue
    }
    return ok(out)
}

const pStringTable: Parser<Record<string, string>> = v => {
    const t = table(v)
    if (!t) return bad("a table of strings")
    const out: Record<string, string> = {}
    for (const [k, x] of Object.entries(t)) {
        if (typeof x !== "string") return bad(`a string for "${k}", got ${show(x)}`)
        out[k] = x
    }
    return ok(out)
}

// a thrown sentinel, caught per block: it keeps the validators linear
// (need this, need that) without a `return null` on every line
class Invalid extends Error {}

function need(cond: unknown, message: string): asserts cond {
    if (!cond) throw new Invalid(message)
}

/**
 * Copy one optional field into `out` when present; an invalid value is
 * reported under the key AS WRITTEN in the config.
 *
 * config.toml is snake_case throughout (poll_minutes, on_panel); the
 * recipe types use camelCase like the rest of the code. The `as`
 * argument of each call below is the only place the two spellings meet.
 */
function field<T>(
    raw: Table,
    key: string,
    parse: Parser<T>,
    out: Record<string, unknown>,
    as: string = key,
) {
    if (raw[key] === undefined) return
    const r = parse(raw[key])
    need(r.value !== undefined, `${key} must be ${r.why}, got ${show(raw[key])}`)
    out[as] = r.value
}

export function readWindowRecipe(raw: unknown): WindowRecipe {
    const t = table(raw)
    need(t, "must be a table")

    const id = pString(t.id)
    need(
        id.value !== undefined && ID.test(id.value),
        `id must be letters, digits, "-" or "_", got ${show(t.id)}`,
    )
    const text = pString(t.label)
    need(text.value !== undefined, `label must be ${text.why}, got ${show(t.label)}`)
    need(
        KINDS.includes(t.kind as WindowKind),
        `kind must be one of ${KINDS.map(k => `"${k}"`).join(", ")}, got ${show(t.kind)}`,
    )

    const w: Record<string, unknown> = { id: id.value, label: text.value, kind: t.kind }
    field(t, "from", pPathSpec, w)
    field(t, "where", pValueTable, w)
    field(t, "used_pct", pPathSpec, w, "usedPct")
    field(t, "remaining_pct", pPathSpec, w, "remainingPct")
    field(t, "used", pPathSpec, w)
    field(t, "total", pPathSpec, w)
    field(t, "remaining", pPathSpec, w)
    field(t, "scale", pScale, w)
    field(t, "resets_at", pPathSpec, w, "resetsAt")
    field(t, "resets_in", pPathSpec, w, "resetsIn")
    field(t, "exhausted_when", pValueTable, w, "exhaustedWhen")
    field(t, "optional", pBool, w)
    need(
        [w.usedPct, w.remainingPct, w.used, w.total, w.remaining].some(x => x !== undefined),
        "reads nothing: give it at least one of used_pct, remaining_pct, used, total or remaining",
    )
    return w as unknown as WindowRecipe
}

export function readProviderRecipe(raw: unknown): ProviderRecipe {
    const t = table(raw)
    need(t, "must be a table")

    const id = pString(t.id)
    need(
        id.value !== undefined && ID.test(id.value),
        `id must be letters, digits, "-" or "_", got ${show(t.id)}`,
    )
    const name = pString(t.name === undefined ? id.value : t.name)
    need(name.value !== undefined, `name must be ${name.why}, got ${show(t.name)}`)
    const url = pString(t.url)
    need(url.value !== undefined, `url must be ${url.why}, got ${show(t.url)}`)
    need(
        /^https?:\/\/\S+$/.test(url.value),
        `url must start with http:// or https://, got ${show(url.value)}`,
    )

    const p: Record<string, unknown> = { id: id.value, name: name.value, url: url.value }
    field(t, "tag", pTag, p)
    field(t, "dashboard", pString, p)
    field(t, "token_env", pString, p, "tokenEnv")
    field(t, "opencode", pString, p)
    field(t, "token_file", pString, p, "tokenFile")
    field(t, "token_path", pString, p, "tokenPath")
    field(t, "plan", pString, p)
    field(t, "headers", pStringTable, p)
    field(t, "ok_when", pValueTable, p, "okWhen")
    field(t, "error_messages", pStringTable, p, "errorMessages")
    field(t, "error_paths", pPathSpec, p, "errorPaths")
    p.auth = t.auth === undefined ? "bearer" : t.auth
    need(
        p.auth === "bearer" || p.auth === "raw",
        `auth must be "bearer" or "raw", got ${show(t.auth)}`,
    )

    need(
        Array.isArray(t.windows) && t.windows.length > 0,
        `windows must be a non-empty list of tables, got ${show(t.windows)}`,
    )
    p.windows = (t.windows as unknown[]).map((w, i) => {
        try {
            return readWindowRecipe(w)
        } catch (e) {
            // name the window: its fields are relative to it
            if (e instanceof Invalid) throw new Invalid(`windows[${i}] ${e.message}`)
            throw e
        }
    })
    return p as unknown as ProviderRecipe
}

/**
 * Every valid block. An invalid one is reported with its label and
 * skipped; a `provider` key that is not a list at all is reported and
 * yields nothing.
 */
export function readProviderRecipes(raw: unknown, report: Report): ProviderRecipe[] {
    if (raw === undefined) return []
    if (!Array.isArray(raw)) {
        report(`Config "ai_usage.provider" must be a list of [[ai_usage.provider]] tables`)
        return []
    }
    const out: ProviderRecipe[] = []
    raw.forEach((entry, i) => {
        const label = `ai_usage.provider[${i}]`
        try {
            out.push(readProviderRecipe(entry))
        } catch (e) {
            if (e instanceof Invalid) report(`Config "${label}" ${e.message}`)
            else throw e
        }
    })
    return out
}

/**
 * Presets plus user blocks: a block with a preset's id REPLACES that
 * preset in place (point the GLM preset at the mainland host, add a
 * header), anything else is appended in config order.
 */
export function mergeRecipes(presets: ProviderRecipe[], user: ProviderRecipe[]): ProviderRecipe[] {
    const byId = new Map(user.map(u => [u.id, u]))
    const merged = presets.map(p => byId.get(p.id) ?? p)
    const known = new Set(presets.map(p => p.id))
    for (const u of user) if (!known.has(u.id)) merged.push(u)
    return merged
}
