// Config is an import-time singleton that reads env and config files, so
// each scenario spawns tests/config-dump.ts (pre-bundled by run.sh) in its
// own gjs process with a controlled env and parses its JSON stdout.
import GLib from "gi://GLib?version=2.0"
import Gio from "gi://Gio?version=2.0"
import { test, eq } from "./framework"

const TMP = GLib.getenv("WAM_TEST_TMP")!
const DUMP = GLib.getenv("WAM_TEST_CONFIG_DUMP")!
const SRC_DIR = GLib.getenv("WAM_SHELL_DIR")!

let scenarioCount = 0

function loadConfig(env: Record<string, string | null>, configToml?: string): any {
    const dir = `${TMP}/scenario-${scenarioCount++}`
    GLib.mkdir_with_parents(`${dir}/config/wam-shell`, 0o755)
    GLib.mkdir_with_parents(`${dir}/cache`, 0o755)
    GLib.mkdir_with_parents(`${dir}/home`, 0o755)
    if (configToml !== undefined)
        GLib.file_set_contents(`${dir}/config/wam-shell/config.toml`, configToml)

    const launcher = new Gio.SubprocessLauncher({
        flags: Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE,
    })
    launcher.setenv("XDG_CONFIG_HOME", `${dir}/config`, true)
    launcher.setenv("XDG_CACHE_HOME", `${dir}/cache`, true)
    launcher.setenv("HOME", `${dir}/home`, true)
    launcher.setenv("WAM_SHELL_DIR", SRC_DIR, true)
    for (const [key, value] of Object.entries(env)) {
        if (value === null) (launcher as any).unsetenv(key)
        else launcher.setenv(key, value, true)
    }

    const proc = launcher.spawnv([DUMP])
    const [, stdout, stderr] = proc.communicate_utf8(null, null)
    const status = proc.get_exit_status()
    if (status !== 0) throw new Error(`config-dump exited ${status}: ${stderr}`)
    // config.ts logs to stdout; the dump is the last line
    const dump = JSON.parse(stdout.trim().split("\n").pop()!)
    dump.__dir = dir
    // stderr carries the Gjs-Console-CRITICAL lines: a validation report
    // is a bug in the reader even when the fallback happens to be right
    dump.__stderr = stderr
    return dump
}

// --- desktop session detection: each compositor takes its own path ---

test("config: hyprland session", () => {
    const c = loadConfig({ DESKTOP_SESSION: "hyprland" })
    eq(c.desktopSession, "hyprland")
})

test("config: hyprland without HYPRLAND_INSTANCE_SIGNATURE falls back to empty", () => {
    // the same preflight sway/i3 get: a session that claims hyprland
    // with no socket to talk to would send every hyprctl call and every
    // AstalHyprland lookup nowhere
    const c = loadConfig({ DESKTOP_SESSION: "hyprland", HYPRLAND_INSTANCE_SIGNATURE: null })
    eq(c.desktopSession, "")
})

test("config: hyprland with a stale signature (no sockets) falls back to empty", () => {
    // the env var being set is not enough: it survives the compositor it
    // names, and reaching AstalHyprland.get_default() with a dead socket
    // segfaults inside the library (#225). A runtime dir without the
    // sockets is the stale-signature case.
    const rt = `${TMP}/rt-stale-signature`
    GLib.mkdir_with_parents(rt, 0o700)
    const c = loadConfig({
        DESKTOP_SESSION: "hyprland",
        HYPRLAND_INSTANCE_SIGNATURE: "stale-instance",
        XDG_RUNTIME_DIR: rt,
    })
    eq(c.desktopSession, "")
})

test("config: sway session requires I3SOCK", () => {
    const c = loadConfig({ DESKTOP_SESSION: "sway", I3SOCK: "/tmp/fake.sock" })
    eq(c.desktopSession, "sway")
})

test("config: sway without I3SOCK falls back to empty", () => {
    const c = loadConfig({ DESKTOP_SESSION: "sway", I3SOCK: null })
    eq(c.desktopSession, "")
})

test("config: i3 session with I3SOCK", () => {
    const c = loadConfig({ DESKTOP_SESSION: "i3", I3SOCK: "/tmp/fake.sock" })
    eq(c.desktopSession, "i3")
})

test("config: unknown session passes through", () => {
    const c = loadConfig({ DESKTOP_SESSION: "budgie" })
    eq(c.desktopSession, "budgie")
})

// --- defaults with no config file anywhere ---

test("config: documented defaults without a config file", () => {
    const c = loadConfig({ DESKTOP_SESSION: "hyprland" })
    eq(c.instanceName, "wam-shell", "instanceName")
    eq(c.tray.onPanel, false, "tray.onPanel")
    eq(c.tray.alwaysOnPanel, [], "tray.alwaysOnPanel")
    eq(c.notifications.popupTimeout, 5000, "notifications.popupTimeout")
    eq(c.notifications.historyRetentionDays, 1, "notifications.historyRetentionDays")
    eq(c.notifications.archiveRetentionDays, 7, "notifications.archiveRetentionDays")
    eq(c.notifications.daemon, "auto", "notifications.daemon")
    eq(c.osd.position, "bottom", "osd.position")
    eq(c.panels, [], "panels")
    eq(c.calendar.enabled, true, "calendar.enabled")
    eq(c.calendar.pollMinutes, 15, "calendar.pollMinutes")
    eq(c.calendar.hiddenCalendars, [], "calendar.hiddenCalendars")
    eq(c.github.enabled, true, "github.enabled")
    eq(c.github.pollMinutes, 5, "github.pollMinutes")
    eq(c.youtube.enabled, true, "youtube.enabled")
    eq(c.youtube.pollMinutes, 60, "youtube.pollMinutes")
    eq(c.todoist.enabled, true, "todoist.enabled")
    eq(c.protonmail.enabled, true, "protonmail.enabled")
    eq(c.notifications.popupProviders, [], "notifications.popupProviders")
    eq(c.showOsIcon, true, "showOsIcon default")
})

test("config: show_os_icon false removes the panel OS icon", () => {
    const c = loadConfig(
        { DESKTOP_SESSION: "hyprland" },
        `
show_os_icon = false
`,
    )
    eq(c.showOsIcon, false, "showOsIcon override")
})

test("config: theme fallback with follow_system off", () => {
    const c = loadConfig(
        { DESKTOP_SESSION: "hyprland" },
        `
[appearance]
follow_system = false
`,
    )
    eq(c.theme, "catppuccin-mocha")
})

test("config: screen_share ignore_apps is section-only and lowercased", () => {
    const c = loadConfig(
        { DESKTOP_SESSION: "hyprland" },
        `
[screen_share]
ignore_apps = ["HueNicorn", "OBS"]
`,
    )
    eq(c.screenShare.ignoreApps, ["huenicorn", "obs"])

    // a flat top-level spelling must not leak into the section-only reader
    const flat = loadConfig({ DESKTOP_SESSION: "hyprland" }, `ignore_apps = ["nope"]`)
    eq(flat.screenShare.ignoreApps, [])
})

test("config: a [brightness] table does not trip the osd.brightness bool (#339)", () => {
    // osd.brightness is a bool whose bare name is also a section name.
    // The flat fallback found the section TABLE and failed the bool check
    // — a Gjs-Console-CRITICAL on every startup. The key is section-only
    // now, so the table is simply not looked at
    const c = loadConfig(
        { DESKTOP_SESSION: "hyprland" },
        `
[brightness]
icon = "animated"
`,
    )
    eq(c.osd.brightness, true, "osd.brightness default")
    eq(c.__stderr.includes("osd.brightness"), false, "no validation critical")
})

// --- invalid values are corrected, not trusted ---

test("config: invalid values fall back to documented defaults", () => {
    const c = loadConfig(
        { DESKTOP_SESSION: "hyprland" },
        `
instance_name = "wam-shell-test-x"
desktop_session_override = "hyprland"

[tray]
spacing = -5
position = "middle"
always_on_panel = "notalist"

[notifications]
position = "bottomLeft"
popup_timeout = -1
history_retention_days = -5
archive_retention_days = -5
daemon = "bogus"

[workspaces]
position = "up"

[quicksettings]
avatar = 5

[[panel]]
position = "middle"
left = ["osicon", "bogus-widget", "clock"]
`,
    )
    eq(c.instanceName, "wam-shell-test-x", "instanceName")
    eq(c.desktopSession, "hyprland", "desktopSession override")
    eq(c.tray.spacing, 0, "tray.spacing")
    eq(c.tray.position, "left", "tray.position")
    eq(c.tray.alwaysOnPanel, [], "tray.alwaysOnPanel")
    eq(c.notifications.position, "topRight", "notifications.position")
    eq(c.notifications.popupTimeout, 5000, "notifications.popupTimeout")
    eq(
        c.notifications.historyRetentionDays,
        1,
        "notifications.historyRetentionDays negative falls back",
    )
    eq(
        c.notifications.archiveRetentionDays,
        7,
        "notifications.archiveRetentionDays negative falls back",
    )
    eq(c.notifications.daemon, "auto", "notifications.daemon")
    eq(c.workspaces.position, "left", "workspaces.position")
    eq(c.quicksettings.avatar, "", "quicksettings.avatar non-string falls back")
    eq(c.panels.length, 1, "panels.length")
    eq(c.panels[0].position, "top", "panels[0].position")
    eq(c.panels[0].left, ["osicon", "clock"], "panels[0].left filters unknown widgets")
})

test("config: retention keys 0 disable archiving and deletion", () => {
    const c = loadConfig(
        { DESKTOP_SESSION: "hyprland" },
        `
[notifications]
history_retention_days = 0
archive_retention_days = 0
`,
    )
    eq(c.notifications.historyRetentionDays, 0, "notifications.historyRetentionDays")
    eq(c.notifications.archiveRetentionDays, 0, "notifications.archiveRetentionDays")
})

test("config: harvest hide_when_screen_sharing toggles the streaming-mode mask", () => {
    const on = loadConfig(
        { DESKTOP_SESSION: "hyprland" },
        `
[harvest]
hide_when_screen_sharing = true
`,
    )
    eq(on.harvest.hideWhenScreenSharing, true)

    const off = loadConfig(
        { DESKTOP_SESSION: "hyprland" },
        `
[harvest]
hide_when_screen_sharing = false
`,
    )
    eq(off.harvest.hideWhenScreenSharing, false)
})

test("config: harvest work_days parses numeric ranges", () => {
    const wd = (s: string) =>
        loadConfig(
            { DESKTOP_SESSION: "hyprland" },
            `
[harvest]
work_days = "${s}"
`,
        ).harvest.workDays

    eq(loadConfig({ DESKTOP_SESSION: "hyprland" }).harvest.workDays, [], "default empty")
    eq(wd("1-5"), [1, 2, 3, 4, 5], "Mon-Fri")
    eq(wd("5-1"), [0, 1, 5, 6], "wrapping range Fri-Mon")
    eq(wd("6,0"), [0, 6], "weekend list")
    eq(wd("1, 2, 4-5"), [1, 2, 4, 5], "mixed singles and range")
    eq(wd("3"), [3], "single day")
    eq(wd("mon-fri"), [], "day names rejected, falls back to every day")
    eq(wd("9"), [], "out of range rejected")
    eq(
        loadConfig({ DESKTOP_SESSION: "hyprland" }).harvest.collapseOffDays,
        false,
        "collapse default",
    )
})

test("config: instance cache dir follows XDG_CACHE_HOME and instance name", () => {
    const c = loadConfig(
        { DESKTOP_SESSION: "hyprland" },
        `
instance_name = "wam-shell-test-x"
`,
    )
    eq(c.instanceCacheDir, `${c.__dir}/cache/wam-shell-test-x`)
})

test("config: sleep_timer.alarm_volume parses as a 1..100 percentage", () => {
    eq(loadConfig({ DESKTOP_SESSION: "hyprland" }).sleepTimer.alarmVolume, 0.8, "default 80%")
    eq(
        loadConfig(
            { DESKTOP_SESSION: "hyprland" },
            `
[sleep_timer]
alarm_volume = 50
`,
        ).sleepTimer.alarmVolume,
        0.5,
        "50% becomes the 0.5 fraction",
    )
    eq(
        loadConfig(
            { DESKTOP_SESSION: "hyprland" },
            `
[sleep_timer]
alarm_volume = 0
`,
        ).sleepTimer.alarmVolume,
        0.8,
        "out-of-range falls back to the default",
    )
})

// --- timezone: a top-level string, so it must not be swallowed by any section ---

test("config: timezone defaults to auto", () => {
    eq(loadConfig({ DESKTOP_SESSION: "hyprland" }).timezone, "auto")
})

test("config: timezone reads an IANA id from the top level", () => {
    eq(
        loadConfig({ DESKTOP_SESSION: "hyprland" }, `timezone = "Asia/Tokyo"`).timezone,
        "Asia/Tokyo",
    )
})

test("config: timezone is section-only — a section's key of the same name is not it", () => {
    // TOML has no "close section": after `[notifications]` every key
    // belongs to it, so the top-level spelling has to come FIRST. The
    // section's same-named key must not shadow it (TOML would reject a
    // duplicate at the same level, which is exactly why they are in
    // different ones).
    const c = loadConfig(
        { DESKTOP_SESSION: "hyprland" },
        `
timezone = "Europe/Oslo"

[notifications]
timezone = "Not/Real"
`,
    )
    eq(c.timezone, "Europe/Oslo", "top-level wins; the section key is not read")
})

test("config: timezone is not claimed by any section's reader", () => {
    // the reverse leak: the top-level key must not be readable as a
    // field of a section object
    const c = loadConfig({ DESKTOP_SESSION: "hyprland" }, `timezone = "Europe/Oslo"`)
    eq(c.notifications.timezone, undefined, "not on notifications")
    eq(c.harvest.timezone, undefined, "not on harvest")
    eq(c.calendar.timezone, undefined, "not on calendar")
})

// --- AI subscription usage (lib/aiUsage) ---

test("config: ai_usage is opt-in, with the documented defaults", () => {
    const c = loadConfig({})
    eq(c.aiUsage, {
        enabled: false,
        providers: [],
        pollMinutes: 5,
        warnPercent: 30,
        criticalPercent: 10,
        notify: "off",
        onPanel: true,
    })
    eq(c.aiUsageProviders, [])
    eq(c.__stderr.includes("ai_usage"), false, "nothing to report")
})

test("config: ai_usage is section-only — bare top-level keys must not switch it on", () => {
    // `enabled`, `on_panel` and `notify` are names other sections claim;
    // above the first [table] header they are top-level, and a bare
    // `enabled = true` must stay unread here
    const c = loadConfig({}, 'enabled = true\non_panel = false\nnotify = "reached"\n')
    eq(c.aiUsage, {
        enabled: false,
        providers: [],
        pollMinutes: 5,
        warnPercent: 30,
        criticalPercent: 10,
        notify: "off",
        onPanel: true,
    })
})

test("config: ai_usage values, a rate floor and a list that drops bad entries", () => {
    const c = loadConfig(
        {},
        `[ai_usage]
enabled = true
providers = ["kimi-for-coding", 5, "", "zai-coding-plan"]
poll_minutes = 0.5
warn_percent = 50
critical_percent = 20
notify = "reached_and_reset"
on_panel = false
`,
    )
    eq(c.aiUsage, {
        enabled: true,
        providers: ["kimi-for-coding", "zai-coding-plan"],
        pollMinutes: 1,
        warnPercent: 50,
        criticalPercent: 20,
        notify: "reached_and_reset",
        onPanel: false,
    })
    eq(c.__stderr.includes("ai_usage"), false, "nothing to report")
})

test("config: ai_usage critical at or above warn is reported and both fall back", () => {
    const c = loadConfig(
        {},
        `[ai_usage]
warn_percent = 10
critical_percent = 10
`,
    )
    eq(c.aiUsage.warnPercent, 30)
    eq(c.aiUsage.criticalPercent, 10)
    eq(
        c.__stderr.includes('"ai_usage.critical_percent" must be below "warn_percent"'),
        true,
        c.__stderr,
    )
})

test("config: ai_usage bad values are reported and replaced by their defaults", () => {
    const c = loadConfig(
        {},
        `[ai_usage]
enabled = "yes"
poll_minutes = "soon"
warn_percent = 150
notify = "always"
`,
    )
    eq(c.aiUsage, {
        enabled: false,
        providers: [],
        pollMinutes: 5,
        warnPercent: 30,
        criticalPercent: 10,
        notify: "off",
        onPanel: true,
    })
    for (const key of ["enabled", "poll_minutes", "warn_percent", "notify"])
        eq(c.__stderr.includes(`"ai_usage.${key}"`), true, key)
})

test("config: a [[ai_usage.provider]] block becomes a recipe; a broken one is named and dropped", () => {
    const c = loadConfig(
        {},
        `[ai_usage]
enabled = true

[[ai_usage.provider]]
id = "bigmodel-coding-plan"
name = "GLM Coding Plan (CN)"
url = "https://open.bigmodel.cn/api/monitor/usage/quota/limit"
opencode = "bigmodel-coding-plan"
auth = "raw"
plan = "data.level"
# TOML cannot nest a [[table]] inside an array element, so a provider's
# windows are an array of inline tables — one line each
windows = [
    { id = "5h", label = "5-hour limit", kind = "session", from = "data.limits", where = { type = "CREDIT_LIMIT", unit = 3, number = 5 }, used_pct = "percentage", resets_at = "nextResetTime" },
    { id = "weekly", label = "Weekly limit", kind = "weekly", optional = true, from = "data.limits", where = { unit = 6, number = 1 }, used_pct = "percentage", resets_at = "nextResetTime" },
]

[[ai_usage.provider]]
id = "broken"
url = "nope"
windows = []

[[ai_usage.provider]]
id = "broken-window"
url = "https://x.example"
windows = [{ label = "A", kind = "weekly" }]
`,
    )
    eq(c.aiUsage.enabled, true)
    eq(c.aiUsageProviders.length, 1)
    eq(c.aiUsageProviders[0], {
        id: "bigmodel-coding-plan",
        name: "GLM Coding Plan (CN)",
        url: "https://open.bigmodel.cn/api/monitor/usage/quota/limit",
        opencode: "bigmodel-coding-plan",
        auth: "raw",
        plan: "data.level",
        windows: [
            {
                id: "5h",
                label: "5-hour limit",
                kind: "session",
                from: "data.limits",
                where: { type: "CREDIT_LIMIT", unit: 3, number: 5 },
                usedPct: "percentage",
                resetsAt: "nextResetTime",
            },
            {
                id: "weekly",
                label: "Weekly limit",
                kind: "weekly",
                optional: true,
                from: "data.limits",
                where: { unit: 6, number: 1 },
                usedPct: "percentage",
                resetsAt: "nextResetTime",
            },
        ],
    })
    eq(
        c.__stderr.includes(
            'Config "ai_usage.provider[1]" url must start with http:// or https://',
        ),
        true,
        c.__stderr,
    )
    eq(c.__stderr.includes('Config "ai_usage.provider[2]" windows[0] id must be'), true, c.__stderr)
})
