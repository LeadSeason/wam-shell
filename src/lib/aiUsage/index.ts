import GLib from "gi://GLib?version=2.0"
import AstalNotifd from "gi://AstalNotifd?version=0.1"
import { Accessor, createState, Setter } from "gnim"
import Config from "../../config"
import { readFile } from "ags/file"
import { createJsonClient, USER_AGENT, type JsonReply } from "../httpJson"
import { writeFileAtomic } from "../atomicWrite"
import { registerDispose } from "../lifecycle"
import { createPollLoop, createRefreshGate, createSessionHide, openUrl } from "../providerCore"
import { registerProvider, type Provider, type ProviderItem } from "../notificationProviders"
import { addProviderPopup, removePopup } from "../notifd"
import { sourceRemove, timeoutAdd } from "../metrics"
import { configHome } from "../paths"
import { mergeRecipes } from "./recipe"
import { PRESETS } from "./presets"
import { parseWindows, planLabel, replyKind, replyProblem } from "./engine"
import {
    authHeaders,
    opencodeDbPath,
    readOpenCodeKeys,
    resolveCredential,
    urlAllowed,
} from "./credentials"
import { nextResetMs, trackExhausted, transitions, type Transition } from "./binding"
import { formatClock, formatCountdown } from "./format"
import { parseSnapshot, snapshotText } from "./snapshot"
import type { CredentialOptions } from "./credentials"
import type { AccountProblem, AccountUsage, ProviderRecipe, UsageWindow } from "./types"

// AI subscription usage: the stateful half of lib/aiUsage.
//
// The pure half (engine, binding, format, snapshot) turns a recipe and a
// reply into normalised windows; this module decides WHEN to ask and
// publishes what it learned. Nothing here starts unless
// [ai_usage] enabled = true — a default install arms no timer and sends
// no request, which is also why the perf gate never sees this module.
//
// What it publishes, and how it avoids needless work:
//
// - `accountIds` — the tracked accounts, in recipe order. A createState
//   (so its setter dedupes by reference) that only changes when an
//   account APPEARS: a `For` keyed on it rebuilds a row once per
//   account, not once per poll.
// - `account(id)` — that account's own state. A poll that changes a
//   number emits on that one accessor; the label bound to it updates in
//   place and nothing is removed and re-appended.
// - `lastFetched` — the newest reading, for "updated 2m ago".
// - the center's rows and the sync status.
//
// Polling is a fixed loop (lib/providerCore's createPollLoop) plus ONE
// one-shot timer at the earliest reset time: that is what makes
// "reached" turn into "available" — and the reset banner — when the
// window actually rolls over, instead of up to a poll interval late.

const LOG_TAG = "AI usage"
const ICON = "ai-usage-symbolic"
const ENV_FILE = `${configHome}/ai-usage.env`
const SNAPSHOT = `${Config.instanceCacheDir}/ai-usage.json`

/** how stale the last attempt must be before an open/refresh re-polls */
const REFRESH_MIN_AGE_MS = 60_000
/** a rejected key is not re-sent on every poll; a manual refresh lifts this */
const AUTH_BACKOFF_SEC = 30 * 60
/** GLib timeouts are guint milliseconds: arm in slices, never a month at once */
const MAX_ARM_MS = 6 * 60 * 60 * 1000
/** the poll's own margin: a window that just rolled over needs a moment to report */
const RESET_MARGIN_MS = 2000

// ------------------------------------------------------------- recipes

const wanted = Config.aiUsage.providers
const recipes = mergeRecipes(PRESETS, Config.aiUsageProviders)
if (Config.aiUsage.enabled)
    for (const id of wanted)
        if (!recipes.some(r => r.id === id))
            console.warn(
                `${LOG_TAG}: nothing to track for "${id}" — not a preset and no [[ai_usage.provider]] block has that id`,
            )

interface Runtime {
    recipe: ProviderRecipe
    /** the age gate + the server's backoff, per account: one vendor's 429 never holds another */
    gate: ReturnType<typeof createRefreshGate>
    current: AccountUsage | null
    inFlight: boolean
    /**
     * the key that was last rejected, while `authHold` is set: a poll
     * that resolves a DIFFERENT key was signed in again, and the hold
     * lifts by itself
     */
    rejectedKey: string | null
    /** a live reply was seen this session. Before that nothing is an event: a restart must not re-announce a limit that is still reached */
    primed: boolean
    /** held off because the key was rejected (as opposed to a server's 429) */
    authHold: boolean
}

function makeRuntime(recipe: ProviderRecipe): Runtime {
    const rt = {
        recipe,
        current: null,
        inFlight: false,
        rejectedKey: null,
        primed: false,
        authHold: false,
    } as Runtime
    rt.gate = createRefreshGate(REFRESH_MIN_AGE_MS, () => poll(rt))
    return rt
}

const runtimes: Runtime[] = recipes
    .filter(r => wanted.length === 0 || wanted.includes(r.id))
    .map(makeRuntime)
const byId = new Map(runtimes.map(rt => [rt.recipe.id, rt]))

// OpenCode's keys, by integration id. Its credential store is a
// database OpenCode 2.1+ writes and auth.json is the file it used to
// write — a sign-in made today lands only in the database, so a reader
// that stops at auth.json keeps reporting the key that was expired
// there months ago. Reloaded before every poll and every Refresh, so a
// sign-in is picked up without a restart; callers within a few seconds
// share one read, so the accounts of one poll cost a single query.
const opencodeIds = [
    ...new Set(runtimes.map(rt => rt.recipe.opencode).filter((id): id is string => !!id)),
]
// undefined until the store has answered once: until then, and on a
// machine where it never can, each account's auth.json entry is used
let opencodeKeys: ReadonlyMap<string, string> | undefined
let keysLoaded = false
let keysReading: Promise<void> | null = null
let keysReadAt = 0
const KEYS_SHARE_MS = 15_000

/** null until the first poll has looked: the center's "needs a login" hint must not flash before then */
let configured: boolean | null = null

function noteConfigured(): void {
    configured = runtimes.some(rt => resolveCredential(rt.recipe, credOptions) !== null)
}

function loadKeys(): Promise<void> {
    if (keysReading) return keysReading
    if (keysLoaded && Date.now() - keysReadAt < KEYS_SHARE_MS) return Promise.resolve()
    if (opencodeIds.length === 0) {
        keysLoaded = true
        return Promise.resolve()
    }
    keysReading = readOpenCodeKeys(opencodeDbPath(), opencodeIds)
        .then(keys => {
            if (keys) opencodeKeys = keys
        })
        .catch(e => {
            // no sqlite3 CLI, or a database that would not answer: each
            // account still falls back to its auth.json entry
            warnOnce(`AI usage: could not read OpenCode's credential store: ${e}`)
        })
        .finally(() => {
            keysLoaded = true
            keysReading = null
            keysReadAt = Date.now()
            noteConfigured()
        })
    return keysReading
}

const credOptions: CredentialOptions = {
    envFile: ENV_FILE,
    get opencodeKeys() {
        return opencodeKeys
    },
}

// ---------------------------------------------------------------- http

// one client for every recipe, built on first use: baseUrl is empty and
// each request passes its full URL as the path, with the account's
// headers per request. The client logs method, path and status — never
// a header or a body, which is where the tokens are. Lazy so that a
// default (disabled) install never so much as creates a Soup session
let client: ReturnType<typeof createJsonClient> | null = null
const request = (...args: Parameters<ReturnType<typeof createJsonClient>>) => {
    if (!client)
        client = createJsonClient({
            baseUrl: "",
            logTag: LOG_TAG,
            headers: () => ({ "User-Agent": USER_AGENT }),
        })
    return client(...args)
}

// --------------------------------------------------------------- state

const [accountIds, setAccountIds] = createState<string[]>([])
export { accountIds }
const states = new Map<string, [Accessor<AccountUsage>, Setter<AccountUsage>]>()

const [ready, setReady] = createState(false)
export { ready }
const [lastFetched, setLastFetched] = createState(0)
export { lastFetched }

/** an account's state; the accessor is stable, so a widget can bind to it once */
export function account(id: string): Accessor<AccountUsage> {
    let st = states.get(id)
    if (!st) {
        st = createState<AccountUsage>({
            id,
            name: id,
            tag: id.charAt(0).toUpperCase(),
            plan: null,
            windows: [],
            fetchedAt: 0,
            problem: null,
            exhaustedSince: {},
        })
        states.set(id, st)
    }
    return st[0]
}

const [items, setItems] = createState<ProviderItem[]>([])
const [status, setStatus] = createState<string | null>(null)

function tagOf(recipe: ProviderRecipe): string {
    return recipe.tag?.trim() || recipe.name.trim().charAt(0).toUpperCase()
}

/** the provider's usage page, for the center's row and the pane's link; undefined when the recipe names none */
export function dashboard(id: string): string | undefined {
    return byId.get(id)?.recipe.dashboard
}

function live(): AccountUsage[] {
    return runtimes.map(rt => rt.current).filter((a): a is AccountUsage => a !== null)
}

const sameList = (a: readonly string[], b: readonly string[]) =>
    a.length === b.length && a.every((v, i) => v === b[i])

/** a shape-change warning is worth reading once per session, not once per poll */
const warned = new Set<string>()
function warnOnce(message: string): void {
    if (warned.has(message)) return
    warned.add(message)
    console.warn(message)
}

// --------------------------------------------------------------- polls

function setProblem(rt: Runtime, problem: AccountProblem | null): void {
    const a = rt.current
    if (!a) return
    rt.current = { ...a, problem }
    rebuild()
}

/** an account's poll: OpenCode's keys first (shared, and usually already fresh), then the request */
function poll(rt: Runtime): void {
    void loadKeys().then(() => {
        if (!disposed) fetchNow(rt)
    })
}

function fetchNow(rt: Runtime): void {
    if (!Config.aiUsage.enabled || rt.inFlight) return
    const cred = resolveCredential(rt.recipe, credOptions)
    // a rejected key holds the account off for half an hour rather than
    // being re-sent every poll. That hold is about THAT key: when a poll
    // resolves a different one, the user has signed in again since, and
    // waiting out the hold (or finding Refresh) would only delay the
    // recovery they just made
    if (rt.authHold && rt.gate.blocked() && cred && cred.key !== rt.rejectedKey) {
        rt.authHold = false
        rt.gate.clearBackoff()
    }
    if (rt.gate.blocked()) return
    if (!cred) {
        // an account that was tracked and lost its login keeps its place
        // on the bar and says why, rather than vanishing silently
        if (rt.current && rt.current.problem?.text !== noLogin(rt.recipe.name))
            setProblem(rt, {
                text: noLogin(rt.recipe.name),
                hint: "Run `opencode auth login` and pick it, or set its token in ai-usage.env",
                fatal: true,
            })
        return
    }
    if (!urlAllowed(rt.recipe.url)) {
        setProblem(rt, {
            text: `Refused ${rt.recipe.url}: not HTTPS, so the key would be sent in the clear`,
            fatal: true,
        })
        return
    }
    rt.inFlight = true
    request(
        "GET",
        rt.recipe.url,
        reply => {
            rt.inFlight = false
            // torn down while the request was in flight: nothing to publish
            if (disposed) return
            applyReply(rt, reply)
        },
        authHeaders(rt.recipe, cred.key),
    )
}

/** the key a request would be sent with right now, to tell "rejected again" from "a new key" */
function credKey(recipe: ProviderRecipe): string | null {
    return resolveCredential(recipe, credOptions)?.key ?? null
}

function noLogin(name: string): string {
    return `No login found for ${name}`
}

function applyReply(rt: Runtime, reply: JsonReply): void {
    const { recipe } = rt
    const now = Date.now()
    const prev = rt.current

    // no reply at all (offline, DNS): the last reading stays, and its
    // own age says "retrying" — there is nothing specific to report
    if (reply.status === 0) {
        rebuild()
        return
    }

    const kind = replyKind(recipe, reply.status, reply.json)
    if (kind === "auth") {
        rt.authHold = true
        rt.rejectedKey = credKey(rt.recipe)
        rt.gate.backOff(AUTH_BACKOFF_SEC)
        if (prev) setProblem(rt, replyProblem(recipe, "auth", reply.status, reply.json))
        else
            seed(rt, {
                problem: replyProblem(recipe, "auth", reply.status, reply.json),
            })
        return
    }
    if (kind === "backoff") {
        rt.authHold = false
        // the server said how long to stop for; re-asking on schedule is
        // what turns a short limit into a long one (lib/providerCore)
        rt.gate.noteBackoff(reply, recipe.name, text => {
            if (rt.current) setProblem(rt, { text, fatal: false })
        })
        return
    }
    if (kind !== "ok") {
        const problem = replyProblem(recipe, kind, reply.status, reply.json)
        if (prev) setProblem(rt, problem)
        else seed(rt, { problem })
        return
    }

    rt.authHold = false
    rt.gate.clearBackoff()
    const windows = parseWindows(recipe, reply.json, now, warnOnce)
    const next: AccountUsage = {
        id: recipe.id,
        name: recipe.name,
        tag: tagOf(recipe),
        plan: planLabel(recipe, reply.json),
        windows,
        fetchedAt: now,
        // a reply with nothing readable in it is a shape change, not an
        // account without limits — say so, without calling it fatal
        problem:
            windows.length === 0
                ? { text: "No limits found in the reply — the API may have changed", fatal: false }
                : null,
        exhaustedSince: trackExhausted(prev?.exhaustedSince, windows, now),
    }
    rt.current = next
    const events = rt.primed ? transitions(prev ? [prev] : [], [next]) : []
    rt.primed = true
    rebuild()
    emit(events, next)
}

/**
 * The first REPLY for an account that has nothing cached — a failure
 * (a rejected key, a 500): the account exists from here on, so its
 * problem can be shown. It is not primed by this: the first GOOD reading
 * still only sets the baseline, or a limit that is already reached
 * would be announced as news the moment the key starts working.
 */
function seed(rt: Runtime, patch: Partial<AccountUsage>): void {
    const { recipe } = rt
    rt.current = {
        id: recipe.id,
        name: recipe.name,
        tag: tagOf(recipe),
        plan: null,
        windows: [],
        fetchedAt: Date.now(),
        problem: null,
        exhaustedSince: {},
        ...patch,
    }
    rebuild()
}

function pollAll(): void {
    void loadKeys().then(() => {
        if (disposed) return
        for (const rt of runtimes) {
            rt.gate.touch()
            fetchNow(rt)
        }
    })
}

/** every account, bypassing the age gate — for the reset timer, whose whole point is being on time */
function fetchAll(): void {
    for (const rt of runtimes) poll(rt)
}

/**
 * Re-poll, at most once a minute per account. A click on Refresh also
 * lifts a hold that came from a REJECTED key — the usual reason to
 * click it is having just fixed the key. A server's 429 is never
 * overridden.
 */
export function refresh(): void {
    for (const rt of runtimes) {
        if (rt.authHold) {
            rt.authHold = false
            rt.gate.clearBackoff()
        }
        rt.gate.refresh()
    }
}

const loop = createPollLoop("ai_usage:poll", Config.aiUsage.pollMinutes, pollAll)

// ------------------------------------------------------------- publish

let resetSource = 0

function armResetPoll(): void {
    if (resetSource) {
        sourceRemove(resetSource)
        resetSource = 0
    }
    const at = nextResetMs(live(), Date.now())
    if (at === null) return
    const delay = Math.max(0, Math.min(at - Date.now(), MAX_ARM_MS) + RESET_MARGIN_MS)
    resetSource = timeoutAdd("ai_usage:resetPoll", GLib.PRIORITY_DEFAULT, delay, () => {
        resetSource = 0
        fetchAll()
        // re-armed from the data on hand: a reset further out than one
        // slice gets its own timer, and the reply lands through rebuild()
        armResetPoll()
        return GLib.SOURCE_REMOVE
    })
}

let snapshotSig = ""

function writeSnapshotIfChanged(): void {
    const accounts = live()
    // the reading's AGE is not a reason to touch the disk: an idle
    // account's snapshot is rewritten only when something in it changed
    const sig = JSON.stringify(accounts.map(a => ({ ...a, fetchedAt: 0 })))
    if (sig === snapshotSig) return
    snapshotSig = sig
    writeFileAtomic(SNAPSHOT, snapshotText(accounts)).catch(e =>
        console.warn(`${LOG_TAG}: could not write the usage snapshot:`, e),
    )
}

const sig = (v: unknown) => JSON.stringify(v)

function rebuild(): void {
    const ids: string[] = []
    let newest = 0
    for (const rt of runtimes) {
        const a = rt.current
        if (!a) continue
        ids.push(a.id)
        newest = Math.max(newest, a.fetchedAt)
        const st = states.get(a.id)
        if (st) st[1](a)
        else states.set(a.id, createState(a))
    }
    if (!sameList(ids, accountIds.peek())) setAccountIds(ids)
    if (newest !== lastFetched.peek()) setLastFetched(newest)
    if (!ready.peek() && ids.length > 0) setReady(true)
    rebuildItems()
    writeSnapshotIfChanged()
    armResetPoll()
}

const rowId = (accountId: string, windowId: string) => `ai_usage:${accountId}:${windowId}`

// session-only: "hide" on a row takes it out of the center until the
// shell restarts. There is no service to tell — a reached limit is a
// fact, not a notification to mark read
const sessionHide = createSessionHide(items, setItems)

function rowItem(a: AccountUsage, w: UsageWindow, id: string, nowMs: number): ProviderItem {
    return {
        id,
        provider: "ai_usage",
        // when the limit was FIRST seen reached, not when a number last moved
        time: Math.floor((a.exhaustedSince[w.id] ?? a.fetchedAt) / 1000),
        appName: a.name,
        summary: `${w.label} reached`,
        body:
            w.resetsAt === null
                ? "No reset time reported"
                : `Resets ${formatClock(w.resetsAt, nowMs)} (${formatCountdown(w.resetsAt, nowMs)})`,
        iconName: ICON,
        url: dashboard(a.id) ?? "",
        hide: () => sessionHide.hide(id),
        dismiss: () => sessionHide.hide(id),
        activate: () => {
            const url = dashboard(a.id)
            if (url) openUrl(url, LOG_TAG)
        },
    }
}

function rebuildItems(): void {
    const now = Date.now()
    const rows: ProviderItem[] = []
    let firstProblem: string | null = null
    for (const rt of runtimes) {
        const a = rt.current
        if (!a) continue
        if (a.problem && firstProblem === null) firstProblem = `${a.name}: ${a.problem.text}`
        for (const w of a.windows) {
            if (w.kind === "info" || !w.exhausted) continue
            // reset by the clock: a fact about the previous window. The
            // next poll says what replaced it; until then no row claims
            // a limit that has already lifted
            if (w.resetsAt !== null && w.resetsAt <= now) continue
            const id = rowId(a.id, w.id)
            if (!sessionHide.has(id)) rows.push(rowItem(a, w, id, now))
        }
    }
    if (sig(rows) !== sig(items.peek())) setItems(rows)
    setStatus(firstProblem)
}

function emit(events: Transition[], a: AccountUsage): void {
    const mode = Config.aiUsage.notify
    const now = Date.now()
    for (const e of events) {
        if (e.kind === "reached" ? mode === "off" : mode !== "reached_and_reset") continue
        const w = a.windows.find(x => x.id === e.windowId)
        // the window may be gone from the reply by the time the event is read
        if (!w || w.kind === "info") continue
        const item = rowItem(a, w, `${rowId(a.id, w.id)}:${e.kind}`, now)
        // the banner of the OPPOSITE transition is old news now. These
        // stay up until dismissed, so "reached" could otherwise sit on
        // screen beside "reset" for as long as the limit lasted
        removePopup(`${rowId(a.id, w.id)}:${e.kind === "reached" ? "reset" : "reached"}`)
        // CRITICAL: high priority, and it stays until it is dismissed —
        // right-click, a swipe, or the click that opens the usage page.
        // Never folded away, never evicted, and it shows under DND, like
        // every other critical in this shell. An ordinary banner drains
        // in five seconds; a limit lasts hours or days
        addProviderPopup(
            e.kind === "reached"
                ? item
                : { ...item, summary: `${w.label} reset`, body: "Available again" },
            AstalNotifd.Urgency.CRITICAL,
        )
    }
}

// --------------------------------------------------------------- cache

function loadSnapshot(): AccountUsage[] {
    let text: string
    try {
        text = readFile(SNAPSHOT)
    } catch {
        return []
    }
    return parseSnapshot(text, e => console.warn(`${LOG_TAG}: ignoring a malformed snapshot:`, e))
}

// -------------------------------------------------------------- startup

let started = false
let disposed = false

/**
 * From app.tsx, beside the other providers' init(): OpenCode's keys,
 * then the cached readings, then the first poll. Async for the key
 * read; callers don't await it.
 */
export async function init(): Promise<void> {
    if (!Config.aiUsage.enabled || started) return
    started = true
    await loadKeys()
    if (disposed) return
    for (const a of loadSnapshot()) {
        const rt = byId.get(a.id)
        // an account with no login any more must not linger from its
        // snapshot: nothing would ever re-poll it
        if (rt && resolveCredential(rt.recipe, credOptions)) rt.current = a
    }
    rebuild()
    loop.start()
}

// convention for lib modules with long-lived sources (see AGENTS.md);
// idempotent and safe when the module never started
export function dispose(): void {
    disposed = true
    loop.stop()
    if (resetSource) {
        sourceRemove(resetSource)
        resetSource = 0
    }
}
registerDispose("aiUsage", dispose)

// ------------------------------------------------------ the center's provider

// Registered at import whenever the feature is on — the center builds
// its window lazily and reads the registry when it does. One row per
// exhausted limit; a row arrives when the limit is reached and leaves
// when it resets. NOT actionable: nobody is waiting on the user.
if (Config.aiUsage.enabled) {
    registerProvider({
        name: "ai_usage",
        iconName: ICON,
        displayName: "AI usage",
        items,
        refresh,
        status,
        // a getter: whether any account is logged in is only known once
        // OpenCode's credential store has been read (after import)
        get setupHint() {
            return configured === false
                ? "AI usage needs a login: sign in to a provider in its own CLI (`opencode auth login`), or set a token in ~/.config/wam-shell/ai-usage.env"
                : null
        },
    } satisfies Provider)
}
