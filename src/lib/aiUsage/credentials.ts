import GLib from "gi://GLib?version=2.0"
import { execAsync } from "../metrics"
import { isFile } from "../utils"
import { loadToken } from "../credentials"
import { getPath } from "./engine"
import type { ProviderRecipe } from "./types"

// Where a recipe's token comes from, in precedence order:
//
//   1. an environment variable, or that key in ai-usage.env
//   2. OpenCode's credential store — where `opencode auth login` and
//      /connect save a sign-in: the `credential` table of its database
//      (opencode.db) since OpenCode 2.1, and before that auth.json
//   3. a JSON file plus the path to the token inside it
//
// The shell only ever READS these. It never refreshes a token and never
// writes another program's credential file or database: a usage readout
// has no business being able to log the user out of something.
//
// A resolved credential is { key, source }, and `source` is a short
// description of WHERE it came from — for the log and the "not
// configured" hint. The key itself is never logged anywhere: the JSON
// client this feeds (lib/httpJson) prints method, path and status, and
// that is the whole point of routing through it.

export interface Credential {
    key: string
    /** "ZAI_API_KEY", "opencode:zai-coding-plan" — never the key */
    source: string
}

export interface CredentialOptions {
    /** ~/.config/wam-shell/ai-usage.env */
    envFile: string
    /** OpenCode's auth.json; the real path by default, a temp file in tests */
    opencodePath?: string
    /**
     * the keys read from OpenCode's database, by integration id
     * (readOpenCodeKeys). undefined = the store could not be read (no
     * sqlite3 CLI, no database), and only the older auth.json is
     * consulted; a map — even an empty one — is a store that answered,
     * and an integration missing from it is logged out
     */
    opencodeKeys?: ReadonlyMap<string, string>
}

export function expandTilde(path: string): string {
    const home = GLib.getenv("HOME") ?? ""
    if (path === "~") return home
    return path.startsWith("~/") ? `${home}/${path.slice(2)}` : path
}

/** OpenCode's data directory, honouring XDG_DATA_HOME as OpenCode does */
function opencodeDataDir(dataHome?: string): string {
    return `${dataHome ?? GLib.getenv("XDG_DATA_HOME") ?? `${GLib.getenv("HOME")}/.local/share`}/opencode`
}

/** the store OpenCode wrote before v2.1: `~/.local/share/opencode/auth.json` */
export function opencodeAuthPath(dataHome?: string): string {
    return `${opencodeDataDir(dataHome)}/auth.json`
}

/** the store OpenCode has written since v2.1: `~/.local/share/opencode/opencode.db` */
export function opencodeDbPath(dataHome?: string): string {
    return `${opencodeDataDir(dataHome)}/opencode.db`
}

/**
 * One query for every integration at once. OpenCode keeps several
 * credentials per integration and marks the one in use, so the ACTIVE
 * key comes first and the newest after it; rows from before the column
 * existed carry no flag and sort as inactive. A key is stored as
 * `{ type: "key", key }`; OAuth and "external" logins are not keys and
 * are not this query's business.
 */
export function openCodeKeysQuery(integrationIds: readonly string[]): string {
    const ids = integrationIds.map(id => `'${id.replace(/'/g, "''")}'`).join(", ")
    return (
        "select integration_id, json_extract(value, '$.key') from credential" +
        " where json_extract(value, '$.type') = 'key'" +
        (ids ? ` and integration_id in (${ids})` : "") +
        " order by integration_id, coalesce(active, 0) desc, time_created desc"
    )
}

/**
 * The query's output as integration id -> key. The first row per
 * integration wins (the query sorts the active credential first); an
 * empty key, or a line that is not one, is dropped.
 */
export function parseOpenCodeKeys(text: string): Map<string, string> {
    const keys = new Map<string, string>()
    for (const line of text.split("\n")) {
        const tab = line.indexOf("\t")
        if (tab <= 0) continue
        const id = line.slice(0, tab)
        const key = line.slice(tab + 1).trim()
        if (id && key && !keys.has(id)) keys.set(id, key)
    }
    return keys
}

/**
 * OpenCode's keys, read through the sqlite3 CLI: one read-only
 * connection, one query, nothing written — a reader in WAL mode does
 * not block the process that owns the database, the same way
 * lib/browserArt reads a browser's history.
 *
 * null means "could not read the store": no database (an OpenCode older
 * than 2.1), and — through a rejected promise — no sqlite3 CLI or a
 * query that fails. The caller falls back to auth.json then. A map, even
 * an empty one, is a store that ANSWERED: an integration with no key in
 * it is logged out, and its years-old auth.json entry must not be
 * resurrected in its place.
 *
 * The keys travel on the child's stdout and nowhere else: the query
 * and the path are argv, and the result is returned to the caller and must
 * never be logged.
 */
export async function readOpenCodeKeys(
    dbPath: string,
    integrationIds: readonly string[],
): Promise<Map<string, string> | null> {
    if (!isFile(dbPath)) return null
    const out = await execAsync([
        "sqlite3",
        "-readonly",
        "-noheader",
        "-list",
        "-separator",
        "\t",
        `file:${dbPath}?mode=ro`,
        openCodeKeysQuery(integrationIds),
    ])
    return parseOpenCodeKeys(out)
}

/** a file's text, or null when it is missing or unreadable (that is an ordinary state here, not a warning) */
export function readText(path: string): string | null {
    try {
        return new TextDecoder().decode(GLib.file_get_contents(path)[1])
    } catch {
        return null
    }
}

function nonEmpty(v: unknown): string | null {
    return typeof v === "string" && v.trim() !== "" ? v.trim() : null
}

/**
 * The key of one entry in OpenCode's auth.json, from the file's text.
 * Entries are `{ type: "api", key: "…" }`; a few providers (Copilot)
 * store an OAuth token under `access` instead, which is what their
 * usage endpoints want. null for a malformed file, a missing entry or
 * an empty key.
 */
export function keyFromAuthText(text: string, providerId: string): string | null {
    let parsed: unknown
    try {
        parsed = JSON.parse(text)
    } catch {
        return null
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null
    // indexed directly, not through getPath: a provider id is one key,
    // even if it ever contained a dot
    const entry = (parsed as Record<string, unknown>)[providerId]
    if (entry === null || typeof entry !== "object") return null
    const e = entry as Record<string, unknown>
    return nonEmpty(e.key) ?? nonEmpty(e.access)
}

export function readOpencodeKey(path: string, providerId: string): string | null {
    const text = readText(path)
    return text === null ? null : keyFromAuthText(text, providerId)
}

/** the token at `pointer` inside a JSON file, from the file's text */
export function keyFromTokenText(text: string, pointer: string): string | null {
    let parsed: unknown
    try {
        parsed = JSON.parse(text)
    } catch {
        return null
    }
    return nonEmpty(getPath(parsed, pointer))
}

export function readTokenKey(path: string, pointer: string): string | null {
    const text = readText(path)
    return text === null ? null : keyFromTokenText(text, pointer)
}

/**
 * The recipe's token, by precedence; null when the account is not
 * logged in anywhere. `opencodeKeys` (OpenCode's database) is consulted
 * before the older auth.json entry: a login made in OpenCode 2.1 or
 * later lands only in the database, and auth.json keeps whatever key
 * was there the day OpenCode stopped writing it.
 */
export function resolveCredential(
    recipe: ProviderRecipe,
    opts: CredentialOptions,
): Credential | null {
    if (recipe.tokenEnv) {
        const key = loadToken("AI usage", recipe.tokenEnv, opts.envFile)
        if (key) return { key, source: recipe.tokenEnv }
    }
    if (recipe.opencode) {
        const key = opts.opencodeKeys?.get(recipe.opencode)
        if (key) return { key, source: `opencode:${recipe.opencode}` }
        // the older file is consulted only when the store could not be
        // read at all. A store that answered and knows no key for this
        // integration means the user is logged out of it — and OpenCode
        // stopped writing auth.json in 2.1 and never removes from it, so
        // its entry would outlive the logout. A token_file is still
        // honoured below: logging out of OpenCode says nothing about a
        // key the user configured by hand
        if (opts.opencodeKeys === undefined) {
            const legacy = readOpencodeKey(opts.opencodePath ?? opencodeAuthPath(), recipe.opencode)
            if (legacy) return { key: legacy, source: `opencode:${recipe.opencode} (auth.json)` }
        }
    }
    if (recipe.tokenFile && recipe.tokenPath) {
        const key = readTokenKey(expandTilde(recipe.tokenFile), recipe.tokenPath)
        if (key) return { key, source: recipe.tokenFile }
    }
    return null
}

/** the headers that authenticate one request */
export function authHeaders(recipe: ProviderRecipe, key: string): Record<string, string> {
    return {
        Accept: "application/json",
        Authorization: recipe.auth === "raw" ? key : `Bearer ${key}`,
        ...recipe.headers,
    }
}

/**
 * May this recipe's token be sent to `url`? HTTPS, always. Plain HTTP
 * only to loopback — which is also what lets a local stub exercise the
 * reached/reset states without waiting for a real limit.
 *
 * A URL carrying userinfo (https://key@host) is refused too: the client
 * logs the request path, and a token in it would reach the journal.
 */
export function urlAllowed(url: string): boolean {
    let uri: GLib.Uri | null
    try {
        uri = GLib.Uri.parse(url, GLib.UriFlags.NONE)
    } catch {
        return false
    }
    if (uri === null) return false
    const scheme = (uri.get_scheme() ?? "").toLowerCase()
    if (uri.get_userinfo() !== null) return false
    if (scheme === "https") return true
    if (scheme !== "http") return false
    const host = (uri.get_host() ?? "").toLowerCase()
    return host === "localhost" || host === "::1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)
}
