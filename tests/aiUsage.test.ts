import GLib from "gi://GLib?version=2.0"
import Gio from "gi://Gio?version=2.0"
import { runAsync, test, eq } from "./framework"
import * as tz from "../src/lib/tz"
import { execAsync } from "../src/lib/metrics"
import {
    clamp,
    firstSentence,
    getPath,
    matchesWhere,
    parseWindow,
    parseWindows,
    planLabel,
    presentFieldsMatch,
    replyKind,
    replyProblem,
    resolveBase,
    toEpochMs,
    toNumber,
    toPercent,
    vendorError,
} from "../src/lib/aiUsage/engine"
import {
    bindingWindow,
    isLive,
    nextResetMs,
    pausedByKind,
    pausedNote,
    stateClass,
    trackExhausted,
    transitions,
    windowState,
} from "../src/lib/aiUsage/binding"
import {
    authHeaders,
    keyFromAuthText,
    keyFromTokenText,
    openCodeKeysQuery,
    opencodeAuthPath,
    opencodeDbPath,
    parseOpenCodeKeys,
    readOpencodeKey,
    readOpenCodeKeys,
    resolveCredential,
    urlAllowed,
} from "../src/lib/aiUsage/credentials"
import {
    countsLabel,
    formatClock,
    formatCountdown,
    formatReset,
    formatUntil,
    formatUpdated,
    group,
    isStale,
    pctRemaining,
    pctUsed,
    usageLine,
} from "../src/lib/aiUsage/format"
import {
    accountTooltip,
    detailHead,
    segment,
    summary,
    tile,
    tooltip,
    toneClass,
    windowView,
} from "../src/lib/aiUsage/view"
import { PRESETS, presetById } from "../src/lib/aiUsage/presets"
import {
    mergeRecipes,
    readProviderRecipe,
    readProviderRecipes,
    readWindowRecipe,
} from "../src/lib/aiUsage/recipe"
import { parseSnapshot, snapshotText } from "../src/lib/aiUsage/snapshot"
import type { AccountUsage, ProviderRecipe, UsageWindow } from "../src/lib/aiUsage/types"

// Every fixture below has the SHAPE of a real reply and synthetic
// numbers: the three presets are pinned against the shapes their
// vendors sent on the day they were written, never against anyone's
// actual usage.

const TMP = GLib.getenv("WAM_TEST_TMP")!
const FETCHED = Date.parse("2026-12-05T20:00:00Z")

const zai = presetById("zai-coding-plan")!
const kimi = presetById("kimi-for-coding")!
const go = presetById("opencode-go")!

const ZAI_REPLY = {
    code: 200,
    msg: "Operation successful",
    success: true,
    data: {
        level: "max",
        limits: [
            {
                type: "CREDIT_LIMIT",
                unit: 3,
                number: 5,
                usage: 20000,
                currentValue: 8000,
                remaining: 12000,
                percentage: 40,
                nextResetTime: 1796503895000,
            },
            {
                type: "CREDIT_LIMIT",
                unit: 6,
                number: 1,
                usage: 100000,
                currentValue: 15000,
                remaining: 85000,
                percentage: 15,
                nextResetTime: 1797015758998,
            },
        ],
    },
}

// the vendor's own first-party documents spell the pools TOKENS_LIMIT
// and add a monthly tool quota; an account must read either way
const ZAI_DOCUMENTED_REPLY = {
    code: 200,
    msg: "ok",
    success: true,
    data: {
        level: "pro",
        limits: [
            {
                type: "TOKENS_LIMIT",
                unit: 3,
                number: 5,
                percentage: 100,
                nextResetTime: 1796503895000,
            },
            {
                type: "TIME_LIMIT",
                unit: 5,
                number: 1,
                usage: 1000,
                currentValue: 990,
                remaining: 10,
                percentage: 99,
                nextResetTime: 1798800000000,
                usageDetails: [{ modelCode: "web-reader", usage: 5 }],
            },
        ],
    },
}

// the weekly allowance used up while the 5-hour window reads entirely
// free — the situation the binding rule exists for
const KIMI_REPLY = {
    usage: { limit: "100", used: "100", resetTime: "2026-12-10T19:12:50Z" },
    limits: [
        {
            window: { duration: 300, timeUnit: "TIME_UNIT_MINUTE" },
            detail: {
                limit: "100",
                remaining: "100",
                resetTime: "2026-12-05T21:12:50Z",
            },
        },
    ],
    usages: {
        limit_5h: { used_ratio: 0, reset_time: "2026-12-05T21:12:49Z" },
        limit_7d: { used_ratio: 1, reset_time: "2026-12-10T19:12:49Z" },
    },
    booster_wallet: { id: "not-read", userId: "not-read" },
}

const GO_REPLY = {
    usage: {
        rolling: { status: "ok", percent: 12, resetsAt: "2026-12-07T06:54:09.396Z" },
        weekly: { status: "ok", percent: 25, resetsAt: "2026-12-14T00:00:00.396Z" },
        monthly: { status: "rate-limited", percent: 100, resetsAt: null },
    },
}

const check = (cond: boolean, message: string) => {
    if (!cond) throw new Error(message)
}

const collect = () => {
    const messages: string[] = []
    return { messages, report: (m: string) => messages.push(m) }
}

// ------------------------------------------------------------- engine

test("aiUsage getPath: nested keys, array indices, alternative paths", () => {
    const json = { a: { b: [{ c: 1 }, { c: 2 }] }, d: null }
    eq(getPath(json, "a.b.1.c"), 2)
    eq(getPath(json, "a.b.5.c"), undefined, "past the end")
    eq(getPath(json, "a.x.c"), undefined, "through a missing key")
    eq(getPath(json, "d.x"), undefined, "through null")
    eq(getPath(json, ""), json, "the empty path is the root")
    eq(getPath(json, ["nope", "a.b.0.c"]), 1, "first path that resolves wins")
    eq(getPath(json, ["nope", "also-nope"]), undefined)
})

test("aiUsage toNumber: numbers and numeric strings, nothing else", () => {
    eq(toNumber(12), 12)
    eq(toNumber(-1.5), -1.5)
    eq(toNumber(" 42 "), 42)
    eq(toNumber("1.5e2"), 150)
    for (const bad of ["", "  ", "0x10", "12px", "Infinity", null, true, {}, NaN])
        eq(toNumber(bad), null, String(bad))
})

test("aiUsage toPercent: ratio scale and clamping", () => {
    eq(toPercent(42, "percent"), 42)
    eq(toPercent(0.42, "ratio"), 42)
    eq(toPercent("0.075", "ratio"), 7.5)
    eq(toPercent(150, "percent"), 100, "over the limit reads as 100")
    eq(toPercent(-3, "percent"), 0)
    eq(toPercent("n/a", "percent"), null)
    eq(clamp(50), 50)
})

test("aiUsage toEpochMs: ISO, nanosecond fractions, epoch seconds and milliseconds", () => {
    const iso = Date.parse("2026-12-10T19:12:50Z")
    eq(toEpochMs("2026-12-10T19:12:50Z"), iso)
    eq(toEpochMs("2026-12-10T19:12:50+00:00"), iso)
    eq(toEpochMs("2026-12-10T19:12:50.000Z"), iso)
    // Kimi has been seen sending nine fractional digits
    eq(toEpochMs("2025-12-23T05:24:18.443553353Z"), Date.parse("2025-12-23T05:24:18.443Z"))
    eq(toEpochMs(1796503895), 1796503895000, "seconds")
    eq(toEpochMs(1796503895000), 1796503895000, "milliseconds")
    eq(toEpochMs("1796503895"), 1796503895000, "seconds as a string")
    for (const bad of ["", "  ", "tomorrow", "NaN", null, {}, true])
        eq(toEpochMs(bad), null, String(bad))
})

test("aiUsage where filters: loose equality, missing never matches", () => {
    eq(matchesWhere({ unit: 3, number: 5, type: "CREDIT_LIMIT" }, { unit: 3, number: 5 }), true)
    eq(matchesWhere({ unit: "3", number: "5" }, { unit: 3, number: 5 }), true, "string spelling")
    eq(matchesWhere({ unit: 3 }, { unit: 3, number: 5 }), false)
    eq(matchesWhere({ window: { duration: 300 } }, { "window.duration": 300 }), true, "dot path")
    eq(matchesWhere(null, { a: 1 }), false)
    eq(matchesWhere([1], { a: 1 }), false)
    // okWhen: a field that is ABSENT is not a mismatch, one that is present must match
    eq(presentFieldsMatch({}, { success: true }), true)
    eq(presentFieldsMatch({ success: true }, { success: true }), true)
    eq(presentFieldsMatch({ success: false }, { success: true }), false)
})

test("aiUsage resolveBase: root, a path, and the first matching array element", () => {
    const json = { data: { limits: [{ n: 1 }, { n: 2 }] }, top: "x" }
    eq(resolveBase(json, { id: "w", label: "w", kind: "info" }), json)
    eq(
        resolveBase(json, {
            id: "w",
            label: "w",
            kind: "info",
            from: "data.limits",
            where: { n: 2 },
        }),
        { n: 2 },
    )
    eq(
        resolveBase(json, {
            id: "w",
            label: "w",
            kind: "info",
            from: "data.limits",
            where: { n: 9 },
        }),
        undefined,
        "no element matches",
    )
    eq(resolveBase(json, { id: "w", label: "w", kind: "info", from: "nope" }), undefined)
})

test("aiUsage zai preset: the live CREDIT_LIMIT shape", () => {
    const { messages, report } = collect()
    const w = parseWindows(zai, ZAI_REPLY, FETCHED, report)
    eq(w.length, 2)
    eq(w[0].id, "5h")
    eq(w[0].kind, "session")
    eq(w[0].usedPct, 40)
    eq(w[0].remainingPct, 60)
    eq(w[0].used, 8000)
    eq(w[0].total, 20000)
    eq(w[0].remaining, 12000)
    eq(w[0].resetsAt, 1796503895000)
    eq(w[0].exhausted, false)
    eq(w[1].id, "weekly")
    eq(w[1].kind, "weekly")
    eq(w[1].usedPct, 15)
    eq(messages, [], "an account without the optional tool pool is not a shape change")
})

test("aiUsage zai preset: the documented TOKENS_LIMIT shape, tools pool as info", () => {
    const { messages, report } = collect()
    const w = parseWindows(zai, ZAI_DOCUMENTED_REPLY, FETCHED, report)
    eq(
        w.map(x => x.id),
        ["5h", "tools"],
    )
    eq(w[0].exhausted, true, "a percentage of 100 is a reached limit")
    eq(w[0].remainingPct, 0)
    eq(w[0].total, null, "no counts in this generation of the reply")
    eq(w[1].kind, "info")
    eq(w[1].usedPct, 99)
    eq(w[1].remaining, 10)
    eq(messages, [], "the weekly pool is optional")
})

test("aiUsage zai preset: pools are found by unit and number, whatever their type is called", () => {
    const renamed = {
        success: true,
        data: {
            limits: [
                { type: "SOMETHING_NEW", unit: 6, number: 1, percentage: 50 },
                { type: "SOMETHING_NEW", unit: 3, number: 5, percentage: 10 },
            ],
        },
    }
    const w = parseWindows(zai, renamed, FETCHED)
    eq(
        w.map(x => x.id),
        ["5h", "weekly"],
        "recipe order, not reply order",
    )
})

test("aiUsage zai preset: HTTP 200 carrying a business error is not a reading", () => {
    const failed = { code: 401, msg: "login has expired", success: false }
    eq(replyKind(zai, 200, failed), "business")
    const problem = replyProblem(zai, "business", 200, failed)
    eq(problem.fatal, false)
    eq(problem.text, "GLM Coding Plan reported an error: login has expired")
    // a reply without the field at all still passes: older generation
    eq(replyKind(zai, 200, { data: { limits: [] } }), "ok")
})

test("aiUsage kimi preset: weekly limit reached while the 5-hour window reads free", () => {
    const w = parseWindows(kimi, KIMI_REPLY, FETCHED)
    eq(
        w.map(x => x.id),
        ["5h", "weekly"],
    )
    const [fiveHour, weekly] = w
    eq(weekly.usedPct, 100)
    eq(weekly.remainingPct, 0)
    eq(weekly.remaining, 0, "derived: limit - used")
    eq(weekly.exhausted, true)
    eq(weekly.resetsAt, Date.parse("2026-12-10T19:12:50Z"))
    eq(fiveHour.usedPct, 0, "counts arrive as strings and are read anyway")
    eq(fiveHour.remainingPct, 100)
    eq(fiveHour.used, 0, "derived: limit - remaining")
    eq(fiveHour.total, 100)
    eq(fiveHour.exhausted, false)
    eq(fiveHour.resetsAt, Date.parse("2026-12-05T21:12:50Z"))
})

test("aiUsage kimi preset: counters on the item itself, the newer ratio shape, nothing at all", () => {
    const flat = { limits: [{ window: { duration: 300 }, limit: "50", remaining: "20" }] }
    const a = parseWindows(kimi, flat, FETCHED)
    eq(a.length, 1)
    eq(a[0].used, 30)
    eq(a[0].usedPct, 60)

    const newer = {
        usages: {
            limit_month_code: { used_ratio: 0.25, reset_time: "2027-01-01T00:00:00Z" },
            limit_5h: { used_ratio: 0.5, reset_time: "2026-12-05T21:00:00Z" },
        },
    }
    const b = parseWindows(kimi, newer, FETCHED)
    eq(
        b.map(x => x.id),
        ["monthly"],
        "usages.limit_5h repeats limits[] and is not read",
    )
    eq(b[0].kind, "monthly")
    eq(b[0].usedPct, 25)
    eq(b[0].remainingPct, 75)
    eq(parseWindows(kimi, {}, FETCHED), [], "every Kimi window is optional")
})

test("aiUsage opencode-go preset: three windows, status says what a floored 100 cannot", () => {
    const { messages, report } = collect()
    const w = parseWindows(go, GO_REPLY, FETCHED, report)
    eq(
        w.map(x => x.id),
        ["5h", "weekly", "monthly"],
    )
    eq(w[0].usedPct, 12)
    eq(w[0].remainingPct, 88)
    eq(w[0].resetsAt, Date.parse("2026-12-07T06:54:09.396Z"))
    eq(w[0].exhausted, false)
    eq(w[2].exhausted, true)
    eq(w[2].resetsAt, null, "a null resetsAt is no reset time")
    eq(messages, [])
})

test("aiUsage opencode-go preset: rate-limited at 99 is exhausted, ok at 100 is too", () => {
    const at99 = {
        usage: { rolling: { status: "rate-limited", percent: 99, resetsAt: null } },
    }
    eq(parseWindows(go, at99, FETCHED)[0].exhausted, true, "the status alone")
    const ok100 = { usage: { rolling: { status: "ok", percent: 100, resetsAt: null } } }
    eq(parseWindows(go, ok100, FETCHED)[0].exhausted, true, "the percentage alone")
})

test("aiUsage a required window missing from the reply is reported, an optional one is not", () => {
    const { messages, report } = collect()
    const w = parseWindows(go, { usage: { weekly: GO_REPLY.usage.weekly } }, FETCHED, report)
    eq(
        w.map(x => x.id),
        ["weekly"],
    )
    eq(messages, [
        'ai_usage: opencode-go: window "5h" missing from reply',
        'ai_usage: opencode-go: window "monthly" missing from reply',
    ])
})

test("aiUsage parseWindow: derivation from any two fields, nothing usable means no window", () => {
    const recipe = { id: "w", label: "w", kind: "info" as const }
    // [recipe fields (paths), the reply's values, what the window must say]
    const cases: [Record<string, unknown>, Record<string, unknown>, Partial<UsageWindow>][] = [
        [
            { remaining: "r", total: "t" },
            { r: "3", t: "12" },
            { used: 9, usedPct: 75, remainingPct: 25 },
        ],
        [
            { used: "u", remaining: "r" },
            { u: "9", r: "3" },
            { total: 12, usedPct: 75, remainingPct: 25 },
        ],
        [
            { used: "u", total: "t" },
            { u: 9, t: 12 },
            { remaining: 3, usedPct: 75, remainingPct: 25 },
        ],
        [{ usedPct: "p" }, { p: "25" }, { remainingPct: 75, used: null, total: null }],
        [{ remainingPct: "p", scale: "ratio" }, { p: "0.25" }, { usedPct: 75, remainingPct: 25 }],
        // over quota: the count cannot read below zero, the percentage says 100
        [
            { used: "u", total: "t" },
            { u: "15", t: "10" },
            { remaining: 0, usedPct: 100 },
        ],
        // what the vendor sent is kept; the other side derives from it
        [
            { usedPct: "p", used: "u", total: "t" },
            { p: 42, u: 11850, t: 28000 },
            { usedPct: 42, remainingPct: 58, used: 11850, total: 28000, remaining: 16150 },
        ],
    ]
    for (const [spec, json, expected] of cases) {
        const w = parseWindow({ ...recipe, ...spec }, json, FETCHED)
        if (!w) throw new Error(`no window for ${JSON.stringify(spec)}`)
        for (const [k, v] of Object.entries(expected))
            eq((w as any)[k], v, `${JSON.stringify(spec)} ${k}`)
    }
    eq(parseWindow({ ...recipe, used: "u" }, { u: "n/a" }, FETCHED), null)
    eq(
        parseWindow({ ...recipe, used: "u", resetsAt: "at" }, { u: "1", at: "when?" }, FETCHED)
            ?.resetsAt,
        null,
    )
})

test("aiUsage parseWindow: relative reset times count from the fetch", () => {
    const w = parseWindow(
        { id: "w", label: "w", kind: "info", used: "u", resetsIn: "ttl" },
        { u: "1", ttl: "90" },
        FETCHED,
    )
    eq(w?.resetsAt, FETCHED + 90_000)
    // an absolute time wins over a relative one
    const abs = parseWindow(
        { id: "w", label: "w", kind: "info", used: "u", resetsAt: "at", resetsIn: "ttl" },
        { u: "1", ttl: "90", at: "2026-12-06T00:00:00Z" },
        FETCHED,
    )
    eq(abs?.resetsAt, Date.parse("2026-12-06T00:00:00Z"))
})

test("aiUsage replyKind and replyProblem: auth, backoff, bad", () => {
    eq(replyKind(go, 401, {}), "auth")
    eq(replyKind(go, 403, {}), "auth")
    eq(replyKind(go, 429, {}), "backoff")
    eq(replyKind(go, 503, {}), "backoff")
    eq(replyKind(go, 500, {}), "bad")
    eq(replyKind(go, 200, GO_REPLY), "ok")
    eq(replyKind(go, 304, {}), "bad", "a redirect is not a reading either")

    // the shape OpenCode's console sent for an expired key
    const expired = {
        error: {
            type: "authentication_error",
            code: "api_key_expired",
            message:
                "This API key has expired. Create a new API key in OpenCode Console and replace it in your client or secret store.",
        },
    }
    eq(replyProblem(go, "auth", 401, expired), {
        text: "This API key has expired.",
        hint: "Create a new key in the OpenCode console, then `opencode auth login` and pick OpenCode Go",
        fatal: true,
    })
    eq(replyProblem(go, "auth", 403, {}), {
        text: "This key has no OpenCode Go subscription — the usage endpoint needs the Go plan",
        fatal: true,
    })
    eq(replyProblem(zai, "auth", 401, {}), {
        text: "Run `opencode auth login` and pick Z.AI Coding Plan, or set ZAI_API_KEY in ai-usage.env",
        fatal: true,
    })
    eq(replyProblem(kimi, "auth", 401, { message: "invalid api key" }), {
        text: "invalid api key",
        hint: "Run `opencode auth login` and pick Kimi for Coding, or set KIMI_API_KEY in ai-usage.env",
        fatal: true,
    })
    eq(replyProblem(kimi, "auth", 401, {}), {
        text: "Run `opencode auth login` and pick Kimi for Coding, or set KIMI_API_KEY in ai-usage.env",
        fatal: true,
    })
    eq(replyProblem({ ...go, errorMessages: undefined }, "auth", 401, {}), {
        text: "Key rejected (HTTP 401)",
        fatal: true,
    })
})

test("aiUsage replyProblem: a bad reply is transient and keeps the reading", () => {
    eq(replyProblem(go, "bad", 500, {}), {
        text: "Couldn't sync (HTTP 500) — retrying next poll",
        fatal: false,
    })
    eq(replyProblem(go, "bad", 502, { message: "Bad gateway!" }), {
        text: "Couldn't sync (HTTP 502): Bad gateway! — retrying next poll",
        fatal: false,
    })
})

test("aiUsage vendorError and firstSentence", () => {
    const recipe = { ...go, errorPaths: undefined }
    eq(vendorError(recipe, { error: { message: "nope" } }), "nope")
    eq(vendorError(recipe, { msg: "nope" }), "nope")
    eq(vendorError(recipe, { message: "   " }), null)
    eq(vendorError({ ...recipe, errorPaths: ["e.text"] }, { e: { text: "x" }, msg: "y" }), "x")
    eq(vendorError(recipe, { error: { message: "x".repeat(400) } })?.length, 300, "capped")
    eq(firstSentence("One. Two. Three."), "One.")
    eq(firstSentence("No end"), "No end")
    eq(firstSentence("x".repeat(200)).length, 140, "capped")
})

test("aiUsage planLabel", () => {
    eq(planLabel(zai, ZAI_REPLY), "max")
    eq(planLabel(kimi, { membership: { level: "LEVEL_INTERMEDIATE" } }), "Level Intermediate")
    eq(planLabel(kimi, KIMI_REPLY), null, "this account carries no plan field")
    eq(planLabel(zai, { data: { level: 3 } }), null)
    eq(planLabel(go, GO_REPLY), null, "no plan path in the recipe")
})

// ------------------------------------------------------------ recipes

test("aiUsage presets: the three shipped ones, each with a letter for the pill", () => {
    eq(
        PRESETS.map(p => p.id),
        ["zai-coding-plan", "kimi-for-coding", "opencode-go"],
    )
    for (const p of PRESETS) {
        eq(p.tag?.length, 1, `${p.id} tag`)
        eq(p.url.startsWith("https://"), true, `${p.id} url`)
        eq(urlAllowed(p.url), true, `${p.id} url allowed`)
        eq(p.windows.length > 0, true)
        eq(p.name.trim().length > 0, true)
        // every preset carries its own fix for a rejected key
        eq(typeof p.errorMessages?.["401"], "string", `${p.id} 401 hint`)
    }
    eq(zai.auth, "raw")
    eq(kimi.auth, "bearer")
})

test("aiUsage recipe: a user block validates and defaults", () => {
    const [r] = readProviderRecipes(
        [
            {
                id: "my-gateway",
                url: "https://gateway.example/usage",
                unknownKey: "ignored, for forward compatibility",
                windows: [
                    {
                        id: "weekly",
                        label: "Weekly limit",
                        kind: "weekly",
                        from: "quota",
                        where: { name: "week" },
                        used_pct: "pct",
                        resets_at: ["resetAt", "reset_at"],
                        optional: true,
                    },
                ],
            },
        ],
        () => {
            throw new Error("nothing to report")
        },
    )
    eq(r.name, "my-gateway", "name defaults to the id")
    eq(r.auth, "bearer", "auth defaults to bearer")
    eq(r.windows[0].optional, true)
    eq(r.windows[0].resetsAt, ["resetAt", "reset_at"])
})

test("aiUsage recipe: a bad block is named and dropped, its neighbours kept", () => {
    const reports: string[] = []
    const ok = {
        id: "fine",
        url: "https://x.example",
        windows: [{ id: "a", label: "A", kind: "weekly", used_pct: "p" }],
    }
    const bad = [
        { id: "no-url", windows: [] },
        { id: "bad id!", url: "https://x.example", windows: ok.windows },
        { id: "ftp", url: "ftp://x.example", windows: ok.windows },
        { id: "bad-auth", url: "https://x.example", auth: "digest", windows: ok.windows },
        { id: "no-windows", url: "https://x.example" },
        { id: "empty-windows", url: "https://x.example", windows: [] },
        {
            id: "bad-window",
            url: "https://x.example",
            windows: [{ id: "a", label: "A", kind: "daily", usedPct: "p" }],
        },
        {
            id: "blind-window",
            url: "https://x.example",
            windows: [{ id: "a", label: "A", kind: "weekly", resetsAt: "t" }],
        },
        {
            id: "bad-where",
            url: "https://x.example",
            windows: [{ id: "a", label: "A", kind: "weekly", usedPct: "p", where: { a: null } }],
        },
        "not a table",
    ]
    const recipes = readProviderRecipes([ok, ...bad], m => reports.push(m))
    eq(
        recipes.map(r => r.id),
        ["fine"],
    )
    eq(reports.length, bad.length)
    for (const [i, msg] of reports.entries()) {
        eq(msg.startsWith(`Config "ai_usage.provider[${i + 1}]" `), true, msg)
    }
    eq(reports[0], 'Config "ai_usage.provider[1]" url must be a non-empty string, got undefined')
    eq(
        reports[1],
        'Config "ai_usage.provider[2]" id must be letters, digits, "-" or "_", got "bad id!"',
    )
    eq(reports[6].includes("windows[0] kind must be one of"), true, reports[6])
    eq(reports[7].includes("windows[0] reads nothing"), true, reports[7])
    eq(reports[9], 'Config "ai_usage.provider[10]" must be a table')
})

test("aiUsage recipe: a key that is not a list, and no key at all", () => {
    const reports: string[] = []
    eq(
        readProviderRecipes(undefined, m => reports.push(m)),
        [],
    )
    eq(reports, [])
    eq(
        readProviderRecipes({ id: "x" }, m => reports.push(m)),
        [],
    )
    eq(reports, ['Config "ai_usage.provider" must be a list of [[ai_usage.provider]] tables'])
})

test("aiUsage recipe: field checks inside a window", () => {
    const base = { id: "a", label: "A", kind: "weekly", used_pct: "p" }
    const bare = (window: Record<string, unknown>) => {
        try {
            readWindowRecipe(window)
            return "accepted"
        } catch (e) {
            return (e as Error).message
        }
    }
    const check = (over: Record<string, unknown>) => bare({ ...base, ...over })
    eq(check({ optional: "yes" }), 'optional must be true or false, got "yes"')
    eq(check({ scale: "half" }), 'scale must be "percent" or "ratio", got "half"')
    eq(check({ from: 5 }), "from must be a path, or a list of paths, got 5")
    eq(check({ used: [] }), "used must be a path, or a list of paths, got []")
    eq(
        check({ exhausted_when: { status: "x", n: 1, b: true, bad: {} } }).startsWith(
            "exhausted_when",
        ),
        true,
    )
    // the config's keys are snake_case; the internal spelling is not accepted
    eq(bare({ id: "a", label: "A", kind: "weekly", used_pct: "p" }), "accepted")
    eq(
        bare({ id: "a", label: "A", kind: "weekly", usedPct: "p", resetsAt: "t" }),
        "reads nothing: give it at least one of used_pct, remaining_pct, used, total or remaining",
    )
})

test("aiUsage mergeRecipes: a block with a preset's id replaces it in place, the rest append", () => {
    const override = { ...zai, url: "https://open.bigmodel.cn/api/monitor/usage/quota/limit" }
    const extra = readProviderRecipe({
        id: "mine",
        url: "https://x.example",
        windows: [{ id: "a", label: "A", kind: "weekly", used_pct: "p" }],
    })
    const merged = mergeRecipes(PRESETS, [extra, override])
    eq(
        merged.map(r => r.id),
        ["zai-coding-plan", "kimi-for-coding", "opencode-go", "mine"],
    )
    eq(merged[0].url, override.url)
    eq(merged[1], kimi, "untouched presets keep their identity")
})

// --------------------------------------------------------- credentials

test("aiUsage credentials: OpenCode's auth.json, field by field", () => {
    const text = JSON.stringify({
        "zai-coding-plan": { type: "api", key: "k-zai" },
        "kimi-for-coding": { type: "api", key: " kimi " },
        "github-copilot": { type: "oauth", access: "gh-oauth" },
        empty: { type: "api", key: "" },
    })
    eq(keyFromAuthText(text, "zai-coding-plan"), "k-zai")
    eq(keyFromAuthText(text, "kimi-for-coding"), "kimi", "trimmed")
    eq(
        keyFromAuthText(text, "github-copilot"),
        "gh-oauth",
        "an OAuth entry carries its token under access",
    )
    eq(keyFromAuthText(text, "empty"), null)
    eq(keyFromAuthText(text, "not-there"), null)
    eq(keyFromAuthText("not json", "zai-coding-plan"), null)
    eq(keyFromAuthText("null", "zai-coding-plan"), null)
    eq(keyFromAuthText("[1,2]", "zai-coding-plan"), null)
    eq(keyFromAuthText(JSON.stringify({ a: { key: 5 } }), "a"), null)
})

test("aiUsage credentials: a token file with a path into it", () => {
    const text = JSON.stringify({ claudeAiOauth: { accessToken: "tok", expiresAt: 0 } })
    eq(keyFromTokenText(text, "claudeAiOauth.accessToken"), "tok")
    eq(keyFromTokenText(text, "claudeAiOauth.refreshToken"), null)
    eq(keyFromTokenText(text, "claudeAiOauth.expiresAt"), null, "a number is not a token")
    eq(keyFromTokenText("{", "a"), null)
})

test("aiUsage credentials: auth headers, raw vs bearer", () => {
    eq(authHeaders(zai, "KEY"), {
        Accept: "application/json",
        Authorization: "KEY",
    })
    eq(authHeaders(kimi, "KEY").Authorization, "Bearer KEY")
    eq(
        authHeaders({ ...kimi, headers: { "X-Extra": "1", Accept: "text/plain" } }, "KEY"),
        { Accept: "text/plain", Authorization: "Bearer KEY", "X-Extra": "1" },
        "a recipe's own headers win over the defaults",
    )
})

test("aiUsage credentials: urlAllowed — HTTPS anywhere, HTTP on loopback only", () => {
    eq(urlAllowed("https://api.z.ai/api/monitor/usage/quota/limit"), true)
    eq(urlAllowed("http://127.0.0.1:8080/usage"), true)
    eq(urlAllowed("http://localhost/usage"), true)
    eq(urlAllowed("http://[::1]:8080/usage"), true)
    eq(urlAllowed("http://api.z.ai/x"), false, "a token in the clear")
    eq(urlAllowed("http://127.0.0.1.evil.example/x"), false)
    eq(urlAllowed("ftp://x.example"), false)
    eq(urlAllowed("https://key@x.example/usage"), false, "userinfo would be logged with the path")
    eq(urlAllowed("not a url"), false)
    eq(urlAllowed(""), false)
})

test("aiUsage credentials: where OpenCode keeps its logins", () => {
    eq(opencodeDbPath("/data"), "/data/opencode/opencode.db")
    eq(opencodeAuthPath("/data"), "/data/opencode/auth.json")
    // both honour XDG_DATA_HOME the way OpenCode does
    GLib.setenv("XDG_DATA_HOME", "/xdg-data", true)
    eq(opencodeDbPath(), "/xdg-data/opencode/opencode.db")
    eq(opencodeAuthPath(), "/xdg-data/opencode/auth.json")
    GLib.unsetenv("XDG_DATA_HOME")
})

test("aiUsage credentials: the one query for OpenCode's keys", () => {
    const sql = openCodeKeysQuery(["zai-coding-plan", "opencode-go"])
    check(sql.includes("from credential"), "reads the credential table")
    check(
        sql.includes("'zai-coding-plan'") && sql.includes("'opencode-go'"),
        "names the integrations",
    )
    check(
        sql.includes("json_extract(value, '$.type') = 'key'"),
        "keys only: OAuth logins are not keys",
    )
    check(
        sql.indexOf("coalesce(active, 0) desc") < sql.indexOf("time_created desc"),
        "the active credential first, then the newest",
    )
    // an integration id is data, not SQL: a quote in one cannot end the literal
    eq(openCodeKeysQuery(["it's"]).includes("'it''s'"), true, "quotes are escaped")
    check(!openCodeKeysQuery([]).includes("integration_id in"), "no integrations: no filter")
})

test("aiUsage credentials: the query's rows as a map, first row per integration", () => {
    const keys = parseOpenCodeKeys(
        [
            "opencode-go\tnew-key",
            "opencode-go\told-key",
            "zai-coding-plan\tzai-key",
            "bad",
            "\tkey-only",
            "id\t",
            "",
        ].join("\n"),
    )
    eq(
        [...keys],
        [
            ["opencode-go", "new-key"],
            ["zai-coding-plan", "zai-key"],
        ],
    )
    eq(parseOpenCodeKeys("").size, 0)
})

test("aiUsage credentials: OpenCode's database answers a real read-only query", () => {
    // the sqlite3 CLI is optional on a user's machine; where it is
    // missing the reader answers {} and accounts fall back to auth.json
    if (!GLib.find_program_in_path("sqlite3")) return
    const dir = `${TMP}/ai-usage-ocdb`
    GLib.mkdir_with_parents(dir, 0o755)
    const db = `${dir}/opencode.db`
    // the columns the query names, in the shape OpenCode's schema has them
    const ddl =
        "create table credential (id text primary key, integration_id text, label text not null, value text not null, " +
        "connector_id text, method_id text, active integer, time_created integer, time_updated integer);"
    const row = (
        id: string,
        integration: string,
        key: string,
        active: number | null,
        created: number,
    ) =>
        `insert into credential values ('${id}', '${integration}', 'default', '${JSON.stringify({ type: "key", key })}', null, null, ${active}, ${created}, ${created});`
    const oauth = `insert into credential values ('cred-oauth', 'opencode', 'account', '${JSON.stringify({ type: "oauth", access: "a", refresh: "r", expires: 0 })}', null, 'browser', 1, 30, 30);`
    const rows =
        row("cred-old", "opencode-go", "expired-key", 0, 10) +
        row("cred-new", "opencode-go", "current-key", 1, 20) +
        row("cred-legacy", "zai-coding-plan", "legacy-key", null, 5) +
        oauth
    // the database is created first: runAsync drives each to completion
    runAsync(execAsync(["sqlite3", db, ddl + rows]))
    runAsync(
        readOpenCodeKeys(db, ["opencode-go", "zai-coding-plan", "opencode"]).then(keys => {
            // the active credential beats the deactivated one, an OAuth
            // login is not a key, a row from before `active` existed
            // still reads
            check(keys !== null, "the store answered")
            eq(
                [...(keys ?? [])],
                [
                    ["opencode-go", "current-key"],
                    ["zai-coding-plan", "legacy-key"],
                ],
            )
        }),
    )
    // a store that is not there is not an error, and not an answer either
    runAsync(
        readOpenCodeKeys(`${dir}/nope.db`, ["opencode-go"]).then(keys => {
            eq(keys, null)
        }),
    )
    // an answered store with no key for an integration is an answer too
    runAsync(
        readOpenCodeKeys(db, ["kimi-for-coding"]).then(keys => {
            eq(keys?.size, 0)
        }),
    )
    // the owner's file is untouched: read-only means no journal, no WAL
    eq(GLib.file_test(`${db}-wal`, GLib.FileTest.EXISTS), false)
    eq(GLib.file_test(`${db}-journal`, GLib.FileTest.EXISTS), false)
})

test("aiUsage credentials: precedence, and what a logged-out OpenCode means", () => {
    const dir = `${TMP}/ai-usage-creds`
    GLib.mkdir_with_parents(dir, 0o755)
    const opencode = `${dir}/auth.json`
    const tokenFile = `${dir}/other.json`
    const envFile = `${dir}/ai-usage.env`
    GLib.file_set_contents(
        opencode,
        JSON.stringify({ mine: { type: "api", key: "from-auth-json" } }),
    )
    GLib.file_set_contents(tokenFile, JSON.stringify({ token: "from-file" }))
    GLib.file_set_contents(envFile, "AI_USAGE_TEST_KEY=from-env-file\n")
    // 0600, or every read warns about the mode (lib/credentials)
    Gio.File.new_for_path(envFile).set_attribute_uint32(
        "unix::mode",
        0o600,
        Gio.FileQueryInfoFlags.NONE,
        null,
    )
    const dbKeys = new Map([["mine", "from-database"]])
    const opts = { envFile, opencodePath: opencode, opencodeKeys: dbKeys }
    const recipe: ProviderRecipe = {
        id: "mine",
        name: "mine",
        url: "https://x.example",
        auth: "bearer",
        tokenEnv: "AI_USAGE_TEST_KEY",
        opencode: "mine",
        tokenFile,
        tokenPath: "token",
        windows: [{ id: "a", label: "A", kind: "weekly", usedPct: "p" }],
    }

    GLib.unsetenv("AI_USAGE_TEST_KEY")
    eq(resolveCredential(recipe, opts), { key: "from-env-file", source: "AI_USAGE_TEST_KEY" })
    GLib.setenv("AI_USAGE_TEST_KEY", "from-env", true)
    eq(resolveCredential(recipe, opts), { key: "from-env", source: "AI_USAGE_TEST_KEY" })
    GLib.unsetenv("AI_USAGE_TEST_KEY")

    GLib.file_set_contents(envFile, "# no key here\n")
    Gio.File.new_for_path(envFile).set_attribute_uint32(
        "unix::mode",
        0o600,
        Gio.FileQueryInfoFlags.NONE,
        null,
    )
    // the database outranks the older file: a sign-in made in OpenCode
    // 2.1+ lands only there
    eq(resolveCredential(recipe, opts), { key: "from-database", source: "opencode:mine" })
    // a store that ANSWERED and knows no key for the integration means
    // logged out: the old file is not consulted in its place, and the
    // hand-configured token file still is
    eq(resolveCredential(recipe, { ...opts, opencodeKeys: new Map() }), {
        key: "from-file",
        source: tokenFile,
    })
    // with the database never read, auth.json is all there is
    eq(resolveCredential(recipe, { envFile, opencodePath: opencode }), {
        key: "from-auth-json",
        source: "opencode:mine (auth.json)",
    })
    // and when neither has the integration, the token file
    GLib.file_set_contents(opencode, "{ malformed")
    eq(resolveCredential(recipe, { ...opts, opencodeKeys: new Map() }), {
        key: "from-file",
        source: tokenFile,
    })
    GLib.unlink(tokenFile)
    eq(resolveCredential(recipe, { ...opts, opencodeKeys: new Map() }), null)
    // logged out of OpenCode with nothing configured by hand: no login,
    // however valid the file's old entry still is
    GLib.file_set_contents(
        opencode,
        JSON.stringify({ mine: { type: "api", key: "old-but-valid" } }),
    )
    eq(resolveCredential(recipe, { ...opts, opencodeKeys: new Map() }), null)
    eq(resolveCredential(recipe, { envFile, opencodePath: opencode }), {
        key: "old-but-valid",
        source: "opencode:mine (auth.json)",
    })
    eq(resolveCredential(zai, { envFile: "no-such-file", opencodePath: "no-such-file" }), null)
    // ~ is expanded against HOME
    const tilde: ProviderRecipe = {
        id: "t",
        name: "t",
        url: "https://x.example",
        auth: "bearer",
        tokenFile: "~/tilde.json",
        tokenPath: "token",
        windows: [],
    }
    eq(resolveCredential(tilde, { envFile: "no-such-file", opencodePath: "no-such-file" }), null)
    GLib.file_set_contents(`${GLib.getenv("HOME")}/tilde.json`, JSON.stringify({ token: "tilde" }))
    eq(resolveCredential(tilde, { envFile: "no-such-file", opencodePath: "no-such-file" }), {
        key: "tilde",
        source: "~/tilde.json",
    })
    eq(readOpencodeKey(opencode, "mine"), "old-but-valid", "the file rewritten above")
})

// ------------------------------------------------------------- binding

const win = (over: Partial<UsageWindow>): UsageWindow => ({
    id: "5h",
    label: "5-hour limit",
    kind: "session",
    usedPct: 50,
    remainingPct: 50,
    used: null,
    total: null,
    remaining: null,
    resetsAt: FETCHED + 3_600_000,
    exhausted: false,
    ...over,
})
const weekly = (over: Partial<UsageWindow> = {}) =>
    win({ id: "weekly", label: "Weekly limit", kind: "weekly", ...over })
const monthly = (over: Partial<UsageWindow> = {}) =>
    win({ id: "monthly", label: "Monthly limit", kind: "monthly", ...over })
const tools = (over: Partial<UsageWindow> = {}) =>
    win({ id: "tools", label: "Tools (monthly)", kind: "info", ...over })
const account = (windows: UsageWindow[], over: Partial<AccountUsage> = {}): AccountUsage => ({
    id: "a",
    name: "A",
    tag: "A",
    plan: null,
    windows,
    fetchedAt: FETCHED,
    problem: null,
    exhaustedSince: {},
    ...over,
})

test("aiUsage binding: an exhausted weekly limit beats a 5-hour window at 80% free", () => {
    const b = bindingWindow(
        account([
            win({ remainingPct: 80 }),
            weekly({ usedPct: 100, remainingPct: 0, exhausted: true }),
        ]),
        FETCHED,
    )
    eq(b?.id, "weekly")
})

test("aiUsage binding: otherwise the least left, ties to the longer limit", () => {
    eq(
        bindingWindow(account([win({ remainingPct: 34 }), weekly({ remainingPct: 57 })]), FETCHED)
            ?.id,
        "5h",
    )
    eq(
        bindingWindow(account([win({ remainingPct: 61 }), weekly({ remainingPct: 57 })]), FETCHED)
            ?.id,
        "weekly",
    )
    eq(
        bindingWindow(account([win({ remainingPct: 40 }), weekly({ remainingPct: 40 })]), FETCHED)
            ?.id,
        "weekly",
    )
    eq(
        bindingWindow(account([win({ remainingPct: 40 }), monthly({ remainingPct: 40 })]), FETCHED)
            ?.id,
        "monthly",
    )
})

test("aiUsage binding: the longest exhausted limit, then the one that recovers first", () => {
    eq(
        bindingWindow(
            account([
                win({ exhausted: true, remainingPct: 0 }),
                weekly({ exhausted: true, remainingPct: 0 }),
                monthly({ exhausted: true, remainingPct: 0 }),
            ]),
            FETCHED,
        )?.id,
        "monthly",
    )
    eq(
        bindingWindow(
            account([
                win({ exhausted: true, remainingPct: 0, resetsAt: FETCHED + 9_000_000 }),
                weekly({ exhausted: true, remainingPct: 0, resetsAt: FETCHED + 5_000_000 }),
            ]),
            FETCHED,
        )?.id,
        "weekly",
        "both exhausted: the sooner reset binds",
    )
    eq(
        bindingWindow(
            account([
                win({ exhausted: true, remainingPct: 0, resetsAt: FETCHED + 9_000_000 }),
                weekly({ exhausted: true, remainingPct: 0, resetsAt: null }),
            ]),
            FETCHED,
        )?.id,
        "weekly",
        "the longer one still wins over an unknown reset",
    )
})

test("aiUsage binding: what never binds", () => {
    eq(bindingWindow(account([]), FETCHED), null)
    eq(
        bindingWindow(account([tools({ remainingPct: 1, exhausted: true })]), FETCHED),
        null,
        "info pools",
    )
    eq(
        bindingWindow(
            account([win({ resetsAt: FETCHED - 1, exhausted: true, remainingPct: 0 })]),
            FETCHED,
        ),
        null,
        "a window that has reset by the clock",
    )
    eq(isLive(win({ resetsAt: FETCHED }), FETCHED), false)
    eq(isLive(win({ resetsAt: null }), FETCHED), true, "no reset time is still a live reading")
    eq(isLive(tools(), FETCHED), false)
    eq(
        bindingWindow(account([win({ remainingPct: null, usedPct: null, used: 5 })]), FETCHED),
        null,
        "a window with counts but no percentage cannot be scored",
    )
})

test("aiUsage binding: which longer limit pauses a window", () => {
    const a = account([win({}), weekly({ exhausted: true, remainingPct: 0 })])
    eq(pausedByKind(a, a.windows[0], FETCHED), "weekly")
    eq(pausedByKind(a, a.windows[1], FETCHED), null, "nothing pauses the paused-by")
    const m = account([win({}), weekly({}), monthly({ exhausted: true, remainingPct: 0 })])
    eq(pausedByKind(m, m.windows[0], FETCHED), "monthly")
    eq(pausedByKind(m, m.windows[1], FETCHED), "monthly")
    // reset by the clock: no longer in effect
    eq(
        pausedByKind(
            account([win({}), weekly({ exhausted: true, resetsAt: FETCHED - 1 })]),
            win({}),
            FETCHED,
        ),
        null,
    )
    const withTools = account([win({}), tools({}), monthly({ exhausted: true, remainingPct: 0 })])
    eq(pausedByKind(withTools, withTools.windows[1], FETCHED), null, "never an info pool")
    eq(pausedNote("weekly"), "paused — weekly limit in effect")
    eq(pausedNote("monthly"), "paused — monthly limit in effect")
})

test("aiUsage windowState and stateClass", () => {
    eq(windowState(win({ remainingPct: 31 }), 30, 10), "ok")
    eq(windowState(win({ remainingPct: 30 }), 30, 10), "warn", "at the threshold")
    eq(windowState(win({ remainingPct: 11 }), 30, 10), "warn")
    eq(windowState(win({ remainingPct: 10 }), 30, 10), "critical")
    eq(windowState(win({ remainingPct: 0.4 }), 30, 10), "critical", "not exhausted until told")
    eq(windowState(win({ remainingPct: 70, exhausted: true }), 30, 10), "exhausted")
    eq(windowState(win({ remainingPct: null }), 30, 10), "ok", "unknown is not a warning")
    eq(stateClass("ok"), [])
    eq(stateClass("warn"), ["warn"])
    eq(stateClass("error"), ["error"])
})

test("aiUsage transitions: reached, reset, and what is not an event", () => {
    const before = account([win({}), weekly({ exhausted: true }), tools({ exhausted: true })])
    const after = account([win({ exhausted: true }), weekly({}), tools({})])
    eq(transitions([before], [after]), [
        { accountId: "a", windowId: "5h", kind: "reached" },
        { accountId: "a", windowId: "weekly", kind: "reset" },
    ])
    eq(transitions([before], [before]), [], "nothing moved")
    eq(
        transitions([], [after]),
        [{ accountId: "a", windowId: "5h", kind: "reached" }],
        "a first reading",
    )
    // a window that left the reply is a shape change, not a reset
    eq(transitions([before], [account([win({})])]), [])
    eq(transitions([before], []), [])
})

test("aiUsage trackExhausted: first-seen times survive polls, lifted limits drop out", () => {
    const first = trackExhausted(undefined, [weekly({ exhausted: true }), win({})], 1000)
    eq(first, { weekly: 1000 })
    eq(trackExhausted(first, [weekly({ exhausted: true }), win({ exhausted: true })], 2000), {
        weekly: 1000,
        "5h": 2000,
    })
    eq(trackExhausted(first, [weekly({})], 3000), {})
})

test("aiUsage nextResetMs: the earliest future reset", () => {
    eq(
        nextResetMs(
            [
                account([win({ resetsAt: 5000 }), weekly({ resetsAt: 3000 })]),
                account([tools({ resetsAt: 4000 })]),
            ],
            1000,
        ),
        3000,
    )
    eq(
        nextResetMs([account([win({ resetsAt: 5000 })])], 5000),
        null,
        "at the reset time it is no longer future",
    )
    eq(nextResetMs([], 0), null)
})

// -------------------------------------------------------------- format

const local = (y: number, m: number, d: number, h = 10) => tz.atMs(y, m, d, h, 0)
const MINUTE = 60_000
const H = 60 * MINUTE
const D = 24 * H

test("aiUsage formatUntil and formatCountdown", () => {
    eq(formatUntil(0), "now")
    eq(formatUntil(-5000), "now")
    eq(formatUntil(20_000), "<1m")
    eq(formatUntil(22 * 60_000), "22m")
    eq(formatUntil(72 * 60_000), "1h 12m")
    eq(formatUntil(3 * H), "3h")
    eq(formatUntil((2 * 24 + 4) * H + 30 * 60_000), "2d 4h")
    eq(formatUntil(12 * D), "12d")
    eq(formatCountdown(null, 0), "")
    eq(formatCountdown(1000 + 22 * 60_000, 1000), "in 22m")
})

test("aiUsage formatClock: today, this week, beyond, another year", () => {
    // 2026-12-05 is a Saturday
    const sat = local(2026, 12, 5)
    eq(formatClock(sat + 2 * H, sat), "12:00")
    eq(formatClock(sat + 13 * H, sat), "23:00", "still the same day")
    eq(formatClock(sat + 2 * D, sat), "Mon 10:00")
    eq(formatClock(sat + 6 * D, sat), "Fri 10:00")
    eq(formatClock(sat + 8 * D, sat), "13 Dec")
    eq(formatClock(local(2027, 1, 1), sat), "1 Jan 2027")
    eq(formatReset(sat + 2 * H + 37 * 60_000, sat), "in 2h 37m · 12:37")
    eq(formatReset(null, sat), "no reset time")
})

test("aiUsage format: percentages never cross", () => {
    eq(pctRemaining(0.4), "1%", "anything left reads at least 1%")
    eq(pctRemaining(0), "0%")
    eq(pctRemaining(33.2), "34%")
    eq(pctRemaining(100), "100%")
    eq(pctRemaining(null), "–")
    eq(pctUsed(0.9), "0%")
    eq(pctUsed(33.9), "33%")
    eq(pctUsed(null), "–")
})

test("aiUsage format: counts, the usage line, ages", () => {
    eq(group(0), "0")
    eq(group(16149), "16,149")
    eq(group(-1234567), "-1,234,567")
    eq(group(2.6), "3")
    eq(countsLabel(win({ remaining: 12000, total: 20000 })), "12,000 / 20,000 left")
    eq(countsLabel(win({ used: 8000, total: 20000 })), "8,000 / 20,000 used")
    eq(countsLabel(win({ remaining: 7 })), "7 left")
    eq(countsLabel(win({ used: 7 })), "7 used")
    eq(countsLabel(win({})), "")
    eq(usageLine(win({ usedPct: 66.9, remainingPct: 33.1 })), "66% used · 34% left")
    eq(formatUpdated(FETCHED, FETCHED + 20_000), "just now")
    eq(formatUpdated(FETCHED, FETCHED + 2 * 60_000), "2m ago")
    eq(formatUpdated(FETCHED, FETCHED + 3 * H), "3h ago")
    eq(formatUpdated(FETCHED, FETCHED + 2 * D), "2d ago")
    eq(isStale(FETCHED, FETCHED + 9 * 60_000, 5), false)
    eq(isStale(FETCHED, FETCHED + 11 * 60_000 + 1, 5), true, "two intervals and a minute")
})

// ------------------------------------------------------------ snapshot

test("aiUsage snapshot: a round trip through the cache's text", () => {
    const accounts = [
        account([win({}), weekly({ exhausted: true })], {
            id: "zai-coding-plan",
            name: "GLM Coding Plan",
            tag: "G",
            plan: "max",
            fetchedAt: 1234,
            problem: { text: "t", hint: "h", fatal: true },
            exhaustedSince: { weekly: 999 },
        }),
    ]
    eq(parseSnapshot(snapshotText(accounts)), accounts)
})

test("aiUsage snapshot: a broken file is no accounts, a bad window is no window", () => {
    const errors: unknown[] = []
    eq(
        parseSnapshot("", e => errors.push(e)),
        [],
    )
    eq(
        parseSnapshot("null", e => errors.push(e)),
        [],
    )
    eq(
        parseSnapshot("{", e => errors.push(e)),
        [],
    )
    eq(
        parseSnapshot(JSON.stringify({ v: 1 }), e => errors.push(e)),
        [],
    )
    eq(errors.length, 4)

    const text = JSON.stringify({
        v: 1,
        accounts: [
            {
                id: "a",
                name: "A",
                windows: [win({}), { id: "x" }, null, { ...win({}), kind: "daily" }],
                fetchedAt: "t",
            },
            { name: "no id" },
            null,
            "a string",
            {
                id: "b",
                name: "B",
                windows: "not a list",
                exhaustedSince: { w: "x", v: 5 },
                problem: "bad",
            },
        ],
    })
    const parsed = parseSnapshot(text, e => errors.push(e))
    eq(errors.length, 4, "nothing here throws or reports: fields are dropped")
    eq(parsed.length, 2)
    eq(parsed[0].windows.length, 1)
    eq(parsed[0].fetchedAt, 0, "a bad age reads as unknown")
    eq(parsed[0].tag, "A", "the tag falls back to the name's first letter")
    eq(parsed[0].plan, null)
    eq(
        parsed[1],
        account([], { id: "b", name: "B", tag: "B", fetchedAt: 0, exhaustedSince: { v: 5 } }),
    )
})

// ---------------------------------------------------------------- view

test("aiUsage view: the pill segment", () => {
    eq(segment(account([win({ remainingPct: 34 })]), FETCHED, 30, 10), {
        tag: "A",
        text: "34%",
        tone: "ok",
    })
    eq(segment(account([win({ remainingPct: 12 })]), FETCHED, 30, 10).tone, "warn")
    eq(segment(account([win({ remainingPct: 5 })]), FETCHED, 30, 10).tone, "critical")
    eq(segment(account([win({ remainingPct: 0.4 })]), FETCHED, 30, 10).text, "1%")
    // the rule: the weekly limit is reached, so the 5-hour window does
    // not get to say "100% free"
    const reached = account([
        win({ remainingPct: 100 }),
        weekly({ usedPct: 100, remainingPct: 0, exhausted: true }),
    ])
    eq(segment(reached, FETCHED, 30, 10), { tag: "A", text: "0%", tone: "exhausted" })
    eq(segment(account([], { problem: { text: "Key rejected", fatal: true } }), FETCHED, 30, 10), {
        tag: "A",
        text: "!",
        tone: "error",
    })
    // a transient problem keeps the number on the bar
    eq(
        segment(
            account([win({ remainingPct: 34 })], {
                problem: { text: "rate limited", fatal: false },
            }),
            FETCHED,
            30,
            10,
        ).text,
        "34%",
    )
    eq(segment(account([]), FETCHED, 30, 10), { tag: "A", text: "–", tone: "unknown" })
    // reset by the clock: unknown until the next poll, not "still reached"
    eq(segment(account([win({ resetsAt: FETCHED - 1 })]), FETCHED, 30, 10).text, "–")
    eq(toneClass("ok"), [])
    eq(toneClass("unknown"), [])
    eq(toneClass("exhausted"), ["exhausted"])
    eq(toneClass("error"), ["error"])
})

test("aiUsage view: the summary line", () => {
    eq(summary(account([win({ remainingPct: 34 })]), FETCHED, 30, 10), {
        tone: "ok",
        name: "A",
        headline: "34% left",
        detail: "5-hour limit · in 1h",
        fill: 0.34,
    })
    const reached = account([
        win({ remainingPct: 100 }),
        weekly({
            usedPct: 100,
            remainingPct: 0,
            exhausted: true,
            resetsAt: FETCHED + 5 * D,
        }),
    ])
    eq(summary(reached, FETCHED, 30, 10), {
        tone: "exhausted",
        name: "A",
        headline: "Limit reached",
        detail: "Weekly limit · in 5d",
        fill: 0,
    })
    eq(
        summary(
            account([], { problem: { text: "No login found for A", hint: "Run it", fatal: true } }),
            FETCHED,
            30,
            10,
        ),
        {
            tone: "error",
            name: "A",
            headline: "Error",
            detail: "No login found for A — Run it",
            fill: 0,
        },
    )
    // a problem without a known fix: the message alone, no dangling dash
    eq(
        summary(
            account([], { problem: { text: "Key rejected (HTTP 401)", fatal: true } }),
            FETCHED,
            30,
            10,
        ).detail,
        "Key rejected (HTTP 401)",
    )
    eq(summary(account([]), FETCHED, 30, 10), {
        tone: "unknown",
        name: "A",
        headline: "–",
        detail: "No limits reported",
        fill: 0,
    })
    eq(
        summary(
            account([], { problem: { text: "No limits found in the reply", fatal: false } }),
            FETCHED,
            30,
            10,
        ).detail,
        "No limits found in the reply",
    )
    eq(
        summary(account([win({ resetsAt: null })]), FETCHED, 30, 10).detail,
        "5-hour limit · no reset time",
    )
})

test("aiUsage view: the pane's window row", () => {
    const a = account([
        win({ usedPct: 66, remainingPct: 34, used: 8000, total: 20000, remaining: 12000 }),
        weekly({ usedPct: 100, remainingPct: 0, exhausted: true }),
    ])
    const [five, week] = a.windows.map(w => windowView(w, a, FETCHED, 30, 10))
    eq(five, {
        id: "5h",
        label: "5-hour limit",
        tone: "paused",
        fill: 0.34,
        usage: "66% used · 34% left",
        counts: "12,000 / 20,000 left",
        reset: `in 1h · ${formatClock(FETCHED + H, FETCHED)}`,
        note: "paused — weekly limit in effect",
    })
    eq(week.tone, "exhausted")
    eq(week.note, "limit reached")
    eq(week.counts, "")
    eq(windowView(win({}), account([win({})]), FETCHED, 30, 10).tone, "ok")
    // an info pool is never paused by a reached limit
    const toolsRow = tools({ remainingPct: 17, remaining: 10, total: 60 })
    eq(
        windowView(toolsRow, account([toolsRow, weekly({ exhausted: true })]), FETCHED, 30, 10)
            .note,
        "",
    )
})

test("aiUsage view: hover text, every window with clock times", () => {
    const a = account(
        [win({ remainingPct: 58 }), weekly({ usedPct: 100, remainingPct: 0, exhausted: true })],
        {
            name: "GLM Coding Plan",
            plan: "max",
            problem: { text: "rate limited", fatal: false },
        },
    )
    const soon = formatClock(FETCHED + H, FETCHED)
    eq(
        accountTooltip(a, FETCHED),
        [
            "GLM Coding Plan · max",
            `  5-hour limit: 58% left · resets ${soon} · paused — weekly limit in effect`,
            `  Weekly limit: reached · resets ${soon}`,
            "  Note: rate limited",
        ].join("\n"),
    )
    const broken = account([], {
        problem: { text: "This API key has expired.", hint: "Create a new key", fatal: true },
    })
    eq(
        accountTooltip(broken, FETCHED),
        ["A", "  Problem: This API key has expired.", "  Fix: Create a new key"].join("\n"),
    )
    const countOnly = account([
        tools({ remainingPct: null, usedPct: null, remaining: 10, total: 60 }),
    ])
    eq(accountTooltip(countOnly, FETCHED), "A\n  Tools (monthly): 10 / 60 left · resets " + soon)
    eq(tooltip([a, account([], { id: "b", name: "B", tag: "B" })], FETCHED).split("\n\n").length, 2)
})

test("aiUsage view: the pane's account heading", () => {
    eq(detailHead(account([], { name: "GLM Coding Plan", plan: "max" }), FETCHED + 2 * 60_000, 5), {
        name: "GLM Coding Plan",
        plan: "max",
        updated: "Updated 2m ago",
        stale: false,
    })
    eq(
        detailHead(account([]), FETCHED + 3 * H, 5).updated,
        "Updated 3h ago — retrying",
        "past two poll intervals the reading says it is old",
    )
    eq(
        detailHead(account([], { fetchedAt: 0 }), FETCHED, 5).updated,
        "Waiting for the first reading",
    )
})

test("aiUsage view: the quick settings pill — what can still be used", () => {
    // the default popup width gives a pill's subtitle 18 characters
    const fits = (v: { subtitle: string }) =>
        check(v.subtitle.length <= 18, `subtitle too long for the pill: "${v.subtitle}"`)
    const g = account([win({ remainingPct: 71 })], { id: "g", name: "GLM Coding Plan", tag: "G" })
    const k = account(
        [
            win({ remainingPct: 100 }),
            weekly({
                usedPct: 100,
                remainingPct: 0,
                exhausted: true,
                resetsAt: FETCHED + (4 * 24 + 21) * H,
            }),
        ],
        { id: "k", name: "Kimi for Coding", tag: "K" },
    )
    const o = account([], {
        id: "o",
        name: "OpenCode Go",
        tag: "O",
        problem: { text: "This API key has expired.", fatal: true },
    })

    // a usable account outranks a reached limit elsewhere: what is left
    // of the one that can still be used, and the pill is not lit
    const mixed = tile([g, k, o], FETCHED)
    eq(mixed, {
        subtitle: "G 71% · 5-hour",
        active: false,
        tooltip: tooltip([g, k, o], FETCHED),
    })
    fits(mixed)

    // several usable: the one with the least left, the next to run out —
    // whatever order they arrive in; a tie keeps the first
    const o2 = account([win({ remainingPct: 55 })], { id: "o", tag: "O" })
    eq(tile([g, o2], FETCHED).subtitle, "O 55% · 5-hour")
    eq(tile([o2, g], FETCHED).subtitle, "O 55% · 5-hour")
    eq(
        tile([g, account([win({ remainingPct: 71 })], { id: "o", tag: "O" })], FETCHED).subtitle,
        "G 71% · 5-hour",
    )
    // a rejected key is not a usable account, and does not hide one that is
    eq(tile([o, g], FETCHED).subtitle, "G 71% · 5-hour")
    // the window named is the one that binds for that account
    const weeklyLow = account([win({ remainingPct: 61 }), weekly({ remainingPct: 57 })], {
        tag: "G",
    })
    eq(tile([weeklyLow], FETCHED).subtitle, "G 57% · weekly")
    eq(
        tile([account([win({ remainingPct: 100 })], { tag: "G" })], FETCHED).subtitle,
        "G 100% · 5-hour",
    )

    // every account has reached its limit: the one that comes back first,
    // with the time until it does — and the pill is lit
    const gToo = account(
        [
            monthly({
                usedPct: 100,
                remainingPct: 0,
                exhausted: true,
                resetsAt: FETCHED + 9 * 24 * H,
            }),
        ],
        { id: "g", tag: "G" },
    )
    const all = tile([gToo, k, o], FETCHED)
    eq(all, {
        subtitle: "K weekly in 4d 21h",
        active: true,
        tooltip: tooltip([gToo, k, o], FETCHED),
    })
    fits(all)
    // the reached 5-hour window under a reached weekly one is not what
    // "comes back first" means: the weekly one is what blocks the account
    eq(tile([k], FETCHED).subtitle, "K weekly in 4d 21h")
    // no usable account and nothing reading either: only rejected keys
    const second = account([], { id: "p", tag: "P", problem: { text: "x", fatal: true } })
    eq(tile([o, second], FETCHED).subtitle, "O P: login issues")
    eq(tile([o], FETCHED).subtitle, "O · login issue")

    // the countdown is as precise as fits, and coarsens before it truncates
    const reachedAt = (ms: number, kind: (over: Partial<UsageWindow>) => UsageWindow = weekly) =>
        account(
            [kind({ usedPct: 100, remainingPct: 0, exhausted: true, resetsAt: FETCHED + ms })],
            { id: "k", tag: "K" },
        )
    eq(tile([reachedAt(H + 12 * MINUTE)], FETCHED).subtitle, "K weekly in 1h 12m")
    eq(
        tile([reachedAt(23 * H + 59 * MINUTE)], FETCHED).subtitle,
        "K weekly in 23h",
        "under a day: whole hours once the minutes would not fit",
    )
    eq(
        tile([reachedAt(23 * H + 59 * MINUTE, monthly)], FETCHED).subtitle,
        "K monthly in 23h",
        "the longer name leaves the minutes no room either",
    )
    eq(
        tile([reachedAt((29 * 24 + 23) * H, monthly)], FETCHED).subtitle,
        "K monthly in 29d",
        "a day or more: whole days once the hours would not fit",
    )
    eq(tile([reachedAt(30_000)], FETCHED).subtitle, "K weekly in 1m", "never 'now'")
    eq(tile([reachedAt(12 * MINUTE)], FETCHED).subtitle, "K weekly in 12m")
    // an unknown reset time
    eq(
        tile(
            [
                account(
                    [weekly({ usedPct: 100, remainingPct: 0, exhausted: true, resetsAt: null })],
                    { id: "k", tag: "K" },
                ),
            ],
            FETCHED,
        ).subtitle,
        "K weekly reached",
    )
    // the soonest reset wins, unknown last
    const late = reachedAt(6 * 24 * H)
    const soon = reachedAt(22 * MINUTE, win)
    const unknown = account(
        [win({ usedPct: 100, remainingPct: 0, exhausted: true, resetsAt: null })],
        { id: "u", tag: "U" },
    )
    eq(tile([unknown, late, soon], FETCHED).subtitle, "K 5-hour in 22m")

    // a narrower pill, or a longer tag: the time survives, the name goes
    eq(tile([k], FETCHED, 12).subtitle, "K in 4d 21h")
    eq(tile([k], FETCHED, 8).subtitle, "K in 4d")
    eq(
        tile(
            [
                account(
                    [
                        weekly({
                            usedPct: 100,
                            remainingPct: 0,
                            exhausted: true,
                            resetsAt: FETCHED + 23 * H + 59 * MINUTE,
                        }),
                    ],
                    {
                        id: "gw",
                        tag: "GW",
                    },
                ),
            ],
            FETCHED,
        ).subtitle,
        "GW weekly in 23h",
        "a two-letter tag: coarsened to fit",
    )
    for (const max of [10, 12, 18]) check(tile([k], FETCHED, max).subtitle.length <= max, `${max}`)

    // nothing to read at all
    eq(tile([], FETCHED).subtitle, "No limits reported")
    eq(
        tile([account([tools({ remainingPct: null, usedPct: null, remaining: 5 })])], FETCHED)
            .subtitle,
        "No limits reported",
    )
})
