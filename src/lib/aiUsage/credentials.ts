import GLib from "gi://GLib?version=2.0"
import { loadToken } from "../credentials"
import { getPath } from "./engine"
import type { ProviderRecipe } from "./types"

// Where a recipe's token comes from, in precedence order:
//
//   1. an environment variable, or that key in ai-usage.env
//   2. an entry of OpenCode's auth.json (`opencode auth login`)
//   3. a JSON file plus the path to the token inside it
//
// The shell only ever READS these. It never refreshes a token and never
// writes another program's credential file: a usage readout has no
// business being able to log the user out of something.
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
}

export function expandTilde(path: string): string {
    const home = GLib.getenv("HOME") ?? ""
    if (path === "~") return home
    return path.startsWith("~/") ? `${home}/${path.slice(2)}` : path
}

/** `~/.local/share/opencode/auth.json`, honouring XDG_DATA_HOME as OpenCode does */
export function opencodeAuthPath(dataHome?: string): string {
    const base = dataHome ?? GLib.getenv("XDG_DATA_HOME") ?? `${GLib.getenv("HOME")}/.local/share`
    return `${base}/opencode/auth.json`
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

/** the recipe's token, by precedence; null when the account is not logged in */
export function resolveCredential(
    recipe: ProviderRecipe,
    opts: CredentialOptions,
): Credential | null {
    if (recipe.tokenEnv) {
        const key = loadToken("AI usage", recipe.tokenEnv, opts.envFile)
        if (key) return { key, source: recipe.tokenEnv }
    }
    if (recipe.opencode) {
        const key = readOpencodeKey(opts.opencodePath ?? opencodeAuthPath(), recipe.opencode)
        if (key) return { key, source: `opencode:${recipe.opencode}` }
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
