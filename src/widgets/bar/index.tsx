import { Astal, Gtk, Gdk } from "ags/gtk4"
import { createState } from "gnim"

import Config, { PanelConfig } from "../../config"
import hyprsunset from "../../lib/hyprsunset"
// counts rendered frames on the first bar's frame clock (metrics only;
// a no-op unless WAM_SHELL_METRICS=1) — the idle frame-clock gate's data
import { installFrameProbe } from "../../lib/metrics"

import OSIcon from "./barModules/osIcon"
import Tray from "../QSettings/tray"
import { isPinned } from "../../lib/trayPinned"
import SwayWs from "./barModules/workspaces-sway"
import HyprlandWs from "./barModules/workspaces-hyprland"
import WorkspacesExample from "./barModules/workspaces-example"
import Clock from "./barModules/clock"
import SwayNC from "./barModules/swayNC"
import KeyboardLayout from "./barModules/keyboardLayout"
import SysStats, { SPARKLINE_PX, sparklineCount } from "./barModules/sysStats"
import NetStats from "./barModules/netStats"
import PrayerTimes from "./barModules/prayerTimes"
import QSettingsLabel from "./barModules/QSettingsLabel"
import Media from "./barModules/media"
import SleepTimer from "./barModules/sleepTimer"
import HarvestTimer from "./barModules/harvest"
import WindowTitle from "./barModules/windowTitle"
import AiUsage from "./barModules/aiUsage"
import { panelSlot, usePanelFit, type PanelSlot } from "./panelSlots"

// on_panel: the whole tray on the bar. Otherwise only pinned apps
// (tray.always_on_panel) show there, the rest stay in quick settings.
// Monitor-independent, unlike the workspace and media widgets — the
// tray is the same on every bar
function trayWidget() {
    if (Config.tray.onPanel) {
        return <Tray singleRow />
    } else if (Config.tray.alwaysOnPanel.length > 0) {
        return <Tray filter={isPinned} singleRow />
    }
    return null
}

function workspaceWidgetFor(gdkMonitor: Gdk.Monitor, authoritative = false) {
    // panel mode is authoritative: a widget in the list always renders
    if (!authoritative && !Config.workspaces.enabled) return null
    if (Config.desktopSession == "sway" || Config.desktopSession == "i3") {
        return <SwayWs monitor={gdkMonitor} />
    } else if (Config.desktopSession == "hyprland") {
        return <HyprlandWs monitor={gdkMonitor} />
    }
    return <WorkspacesExample />
}

/**
 * One module of a panel, ready for its slot (panelSlots.tsx): the
 * widget, and its compact form where it has one. `node: null` is a
 * module that is switched off — no slot at all.
 */
interface Module {
    node: JSX.Element | null
    compact?: PanelSlot["compact"]
}

const plain = (node: JSX.Element | null): Module => ({ node })

// the stats monitor's compact form: its sparklines, one at a time; the
// readouts stay. The fit reads how many there are off the monitor
// itself, because that changes with the number of cards awake
function statsModule(): Module {
    const [compact, setCompact] = createState(0)
    return {
        node: <SysStats compact={compact} />,
        compact: {
            px: () => SPARKLINE_PX,
            steps: () => sparklineCount.peek(),
            get: () => compact.peek(),
            set: setCompact,
            unit: "sparklines",
        },
    }
}

function workspaceModule(gdkMonitor: Gdk.Monitor, authoritative = false): Module {
    return plain(workspaceWidgetFor(gdkMonitor, authoritative))
}

function moduleFor(name: string, gdkMonitor: Gdk.Monitor): Module {
    // panel lists are authoritative: global toggles (stats_on_panel,
    // workspaces.enabled) do not apply here.
    switch (name) {
        case "osicon":
            return plain(<OSIcon />)
        case "workspaces":
            return workspaceModule(gdkMonitor, true)
        case "clock":
            return plain(<Clock />)
        case "stats":
            return statsModule()
        case "netstats":
            // enabled=false means "no tracking at all" and wins even
            // over an authoritative panel entry
            return plain(Config.netstats.enabled ? <NetStats /> : null)
        case "prayertimes":
            // same rule: enabled=false means the module never starts,
            // panel entry or not
            return plain(Config.prayerTimes.enabled ? <PrayerTimes /> : null)
        case "tray":
            return plain(trayWidget())
        case "quicksettings":
            return plain(<QSettingsLabel />)
        case "language":
            return plain(<KeyboardLayout />)
        case "notifications":
            return plain(<SwayNC />)
        case "media":
            return plain(<Media monitor={gdkMonitor} />)
        case "sleeptimer":
            return plain(<SleepTimer />)
        case "harvest":
            return plain(<HarvestTimer monitor={gdkMonitor} authoritative />)
        case "windowtitle":
            return plain(<WindowTitle monitor={gdkMonitor} />)
        case "ai_usage":
            // enabled = false means nothing is polled at all, so there is
            // no reading to show even for an authoritative panel entry
            return plain(Config.aiUsage.enabled ? <AiUsage /> : null)
        default:
            return plain(null)
    }
}

export default function Bar({
    gdkMonitor,
    panel,
}: {
    gdkMonitor: Gdk.Monitor
    panel?: PanelConfig
}) {
    const { TOP, BOTTOM, LEFT, RIGHT } = Astal.WindowAnchor

    // Every module goes into a slot of its own. That is what keeps the
    // bar on screen when its modules are wider than the output — the
    // fit sets slots aside, in an order, instead of GTK pushing the end
    // of the bar past the edge (lib/panelFit.ts, panelSlots.tsx) — and,
    // as a side effect, the slot is a real box, so a module that
    // resolves late is appended into it rather than at the end of the
    // panel box (the late-binding rule in AGENTS.md).
    const slots: PanelSlot[] = []
    const slot = (name: string, m: Module) => panelSlot(name, m.node, slots, m.compact)
    const fit = usePanelFit(slots, gdkMonitor)
    let content: Gtk.Widget | null = null

    // NO `application={app}` — deliberately, and it is load-bearing (#223).
    //
    // Setting it is what puts the window into the Gtk.Application, and
    // that is the only reason `gtk_window_destroy` emits `window-removed`,
    // which reaches `gtk_application_impl_wayland_window_forget` and
    // segfaults on GTK 4.22's xdg-session-management (SEGV_MAPERR — the
    // toplevel is already freed). Any monitor going away destroys this
    // window through the per-monitor <For> in app.tsx, so an undock took
    // the whole shell down.
    //
    // Reordering the teardown does not help: `set_application(null)`
    // before `destroy()` emits `window-removed` too and crashes one frame
    // earlier. Staying out of the app is the fix.
    //
    // What it costs: `app.get_window()` / `toggle_window()` cannot reach
    // the bars (they all share name="bar" and are never toggled by name),
    // and they no longer appear in `app.windows` — whose one consumer,
    // popupFocus, asks `is_active`, which a layer surface with no keyboard
    // interactivity is never true for. Windows the user actually focuses
    // are still added explicitly in app.tsx.
    // Geometry: per-panel when the [[panel]] table says so, the
    // top-level keys otherwise. `heightRequest` is a floor and not a
    // cap — GTK allocates at least what the content needs, so a panel
    // full of tray icons measures ~38px whatever small number is asked
    // for here. Documented as such in config.toml.
    //
    // A floating panel's margin is drawn by scss on the centerbox, but
    // the WINDOW has to grow by it — otherwise the margin comes out of
    // the strip's own height and `bar_height` stops meaning what it
    // says. Both sides read `bar_float_margin`: scss gets it through
    // active-tuning.scss (see lib/styleCompile.ts).
    const height = panel?.height ?? Config.barHeight
    const floating = panel?.floating ?? Config.barFloating
    const windowHeight = height + (floating ? 2 * Config.barFloatMargin : 0)

    const win = (anchor: number, children: JSX.Element, extraClass = "") => (
        <window
            visible
            name="bar"
            $={self => {
                installFrameProbe(self as Gtk.Window)
                // `content` is set by the centerbox's own $, which ran
                // when the argument below was built
                if (content) fit.attach(self as Gtk.Window, content)
            }}
            class={hyprsunset.outdoor.as(v =>
                ["Bar", extraClass, floating ? "floating" : "", v ? "outdoor" : ""]
                    .filter(Boolean)
                    .join(" "),
            )}
            namespace="bar"
            gdkmonitor={gdkMonitor}
            exclusivity={Astal.Exclusivity.EXCLUSIVE}
            anchor={anchor}
            heightRequest={windowHeight}
        >
            {children}
        </window>
    )

    // config-driven panel: layout comes from the [[panel]] table
    if (panel) {
        return win(
            (panel.position === "bottom" ? BOTTOM : TOP) | LEFT | RIGHT,
            <centerbox cssName="centerbox" $={self => (content = self as Gtk.Widget)}>
                <box $type="start">{panel.left.map(n => slot(n, moduleFor(n, gdkMonitor)))}</box>
                <box $type="center">{panel.center.map(n => slot(n, moduleFor(n, gdkMonitor)))}</box>
                <box $type="end">{panel.right.map(n => slot(n, moduleFor(n, gdkMonitor)))}</box>
            </centerbox>,
            panel.class,
        )
    }

    // legacy layout (no [[panel]] config): the historical arrangement
    return win(
        TOP | LEFT | RIGHT,
        <centerbox cssName="centerbox" $={self => (content = self as Gtk.Widget)}>
            <box $type="start">
                {slot("osicon", plain(<OSIcon />))}
                {Config.workspaces.position == "left" &&
                    slot("workspaces", workspaceModule(gdkMonitor))}
            </box>
            <box $type="center">
                {slot("clock", plain(<Clock />))}
                {Config.harvest.enabled &&
                    slot("harvest", plain(<HarvestTimer monitor={gdkMonitor} />))}
            </box>
            <box $type="end">
                {slot("sleeptimer", plain(<SleepTimer />))}
                {Config.quicksettings.statsOnPanel && slot("stats", statsModule())}
                {Config.netstats.enabled &&
                    Config.netstats.onPanel &&
                    slot("netstats", plain(<NetStats />))}
                {Config.prayerTimes.enabled &&
                    Config.prayerTimes.onPanel &&
                    slot("prayertimes", plain(<PrayerTimes />))}
                {Config.media.enabled && slot("media", plain(<Media monitor={gdkMonitor} />))}
                {Config.aiUsage.enabled &&
                    Config.aiUsage.onPanel &&
                    slot("ai_usage", plain(<AiUsage />))}
                {Config.tray.position == "left" && slot("tray", plain(trayWidget()))}
                {slot("quicksettings", plain(<QSettingsLabel />))}
                {Config.tray.position == "right" && slot("tray", plain(trayWidget()))}
                {slot("language", plain(<KeyboardLayout />))}
                {slot("notifications", plain(<SwayNC />))}
                {Config.workspaces.position == "right" &&
                    slot("workspaces", workspaceModule(gdkMonitor))}
            </box>
        </centerbox>,
    )
}
