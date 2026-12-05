import type { ProviderRecipe } from "./types"

// The shipped presets — DATA, not code. Each one describes a vendor's
// usage endpoint in the schema of lib/aiUsage/types.ts, and the engine
// evaluates them exactly as it evaluates a user's own
// [[ai_usage.provider]] block. Adding a provider is adding an object
// here (or a block to config.toml); no widget changes.
//
// Every shape below was checked against the vendor's own
// implementation and then against a live reply, and each is pinned by
// tests/aiUsage.test.ts against a fixture with synthetic numbers. These
// endpoints are contracts the vendors can change without notice — two
// of the three already have — so every window names only the fields the
// vendor actually sends and leaves the rest to the engine's derivation.

const RESET_TIME = ["resetTime", "reset_at", "resetAt", "reset_time"]

export const PRESETS: ProviderRecipe[] = [
    {
        id: "zai-coding-plan",
        name: "GLM Coding Plan",
        tag: "G",
        url: "https://api.z.ai/api/monitor/usage/quota/limit",
        dashboard: "https://z.ai/manage-apikey/subscription",
        // the bare key, no prefix: with "Bearer" this endpoint rejects it
        auth: "raw",
        tokenEnv: "ZAI_API_KEY",
        opencode: "zai-coding-plan",
        plan: "data.level",
        // answered HTTP 200 with `success: false` is a failure too
        okWhen: { success: true },
        errorMessages: {
            401: "Run `opencode auth login` and pick Z.AI Coding Plan, or set ZAI_API_KEY in ai-usage.env",
        },
        // The mainland host (open.bigmodel.cn) speaks the same shape; a
        // block with this id and that url overrides the preset.
        windows: [
            {
                // pools are identified by unit + number (hours × count),
                // never by position. Not by `type` either: the vendor's
                // own documents called this TOKENS_LIMIT and the live
                // reply says CREDIT_LIMIT
                id: "5h",
                label: "5-hour limit",
                kind: "session",
                from: "data.limits",
                where: { unit: 3, number: 5 },
                usedPct: "percentage",
                used: "currentValue",
                total: "usage",
                remaining: "remaining",
                resetsAt: "nextResetTime",
            },
            {
                // weekly pool, unit 6 = weeks. Not returned on every
                // account, so its absence is not a shape change
                id: "weekly",
                label: "Weekly limit",
                kind: "weekly",
                optional: true,
                from: "data.limits",
                where: { unit: 6, number: 1 },
                usedPct: "percentage",
                used: "currentValue",
                total: "usage",
                remaining: "remaining",
                resetsAt: "nextResetTime",
            },
            {
                // the monthly tool/MCP quota: a different resource, so it
                // is shown with its counts and never binds
                id: "tools",
                label: "Tools (monthly)",
                kind: "info",
                optional: true,
                from: "data.limits",
                where: { type: "TIME_LIMIT", unit: 5, number: 1 },
                usedPct: "percentage",
                used: "currentValue",
                total: "usage",
                remaining: "remaining",
                resetsAt: "nextResetTime",
            },
        ],
    },
    {
        id: "kimi-for-coding",
        name: "Kimi for Coding",
        tag: "K",
        url: "https://api.kimi.com/coding/v1/usages",
        dashboard: "https://www.kimi.com/code/console",
        auth: "bearer",
        tokenEnv: "KIMI_API_KEY",
        opencode: "kimi-for-coding",
        plan: "membership.level",
        errorMessages: {
            401: "Run `opencode auth login` and pick Kimi for Coding, or set KIMI_API_KEY in ai-usage.env",
            404: "This key is not on the Kimi for Coding platform — the usage endpoint needs that plan",
        },
        // Two generations of reply exist and one account can carry both:
        // `usage` + `limits[]` (counters as strings) and `usages`
        // (ratios). The counters carry more (used AND remaining), so
        // they are read; `usages.limit_5h` repeats the limits[] entry
        // and is left alone. Every window is optional — which limits an
        // account has varies by plan.
        windows: [
            {
                // `detail` holds the counters; an older reply put them on
                // the item itself
                id: "5h",
                label: "5-hour limit",
                kind: "session",
                optional: true,
                from: ["limits.0.detail", "limits.0"],
                total: "limit",
                remaining: "remaining",
                used: "used",
                resetsAt: RESET_TIME,
            },
            {
                // the weekly allowance
                id: "weekly",
                label: "Weekly limit",
                kind: "weekly",
                optional: true,
                from: "usage",
                total: "limit",
                used: "used",
                remaining: "remaining",
                resetsAt: RESET_TIME,
            },
            {
                id: "monthly",
                label: "Monthly limit",
                kind: "monthly",
                optional: true,
                from: "usages.limit_month_code",
                usedPct: "used_ratio",
                scale: "ratio",
                resetsAt: "reset_time",
            },
        ],
    },
    {
        id: "opencode-go",
        name: "OpenCode Go",
        tag: "O",
        url: "https://opencode.ai/zen/go/v1/usage",
        dashboard: "https://opencode.ai/console/account",
        auth: "bearer",
        tokenEnv: "OPENCODE_API_KEY",
        // the `opencode` entry is the pay-as-you-go Zen key: valid, but
        // without a Go subscription this endpoint answers 403
        opencode: "opencode-go",
        errorMessages: {
            401: "Create a new key in the OpenCode console, then `opencode auth login` and pick OpenCode Go",
            403: "This key has no OpenCode Go subscription — the usage endpoint needs the Go plan",
        },
        // Percentages only, floored to a whole number — so "100" cannot
        // tell "just used up" from "being rejected", and `status` can.
        windows: [
            {
                id: "5h",
                label: "5-hour limit",
                kind: "session",
                from: "usage.rolling",
                usedPct: "percent",
                exhaustedWhen: { status: "rate-limited" },
                resetsAt: "resetsAt",
            },
            {
                id: "weekly",
                label: "Weekly limit",
                kind: "weekly",
                from: "usage.weekly",
                usedPct: "percent",
                exhaustedWhen: { status: "rate-limited" },
                resetsAt: "resetsAt",
            },
            {
                id: "monthly",
                label: "Monthly limit",
                kind: "monthly",
                from: "usage.monthly",
                usedPct: "percent",
                exhaustedWhen: { status: "rate-limited" },
                resetsAt: "resetsAt",
            },
        ],
    },
]

export function presetById(id: string): ProviderRecipe | undefined {
    return PRESETS.find(p => p.id === id)
}
