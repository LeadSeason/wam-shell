import { Gtk, Gdk } from "ags/gtk4"
import GLib from "gi://GLib?version=2.0"
import { onCleanup } from "gnim"
import { connect, disconnect, idleAdd, sourceRemove, timeoutAdd } from "../../lib/metrics"
import {
    fitPanel,
    settle,
    shedRank,
    sameFit,
    NOTHING_SET_ASIDE,
    RESTORE_DWELL_MS,
    type FitSlot,
    type FitState,
    type Pending,
} from "../../lib/panelFit"

// The GTK half of lib/panelFit: every module of a panel in a slot of
// its own, and a watcher that measures them after each layout and sets
// aside what the fit says. Why that is needed at all — a panel whose
// modules are wider than its output ends off-screen — is the header of
// lib/panelFit.
//
// THE SLOT. A module is wrapped in a plain box so that "set this
// aside" is one property on a widget the panel owns. The modules bind
// their own `visible` (the usage pill until its first reading, the
// sleep timer while none runs, the language flag until the layouts
// arrive), and writing over that from here would be undone by the next
// emission. The slot costs nothing on screen: it carries no style of
// its own, and the gap between panel widgets is the module's margin
// (bar.scss), so a module that hides itself leaves no hole behind.
//
// THE WATCHER. It rides the surface's own "layout" signal, so it runs
// when GTK has just laid the panel out — which is exactly when its
// measurements are current — and never otherwise: nothing here polls.
// What it decides is applied from an idle callback, not from inside
// the layout pass, and the result is a fixed point (lib/panelFit), so
// the relayout that follows confirms it rather than starting another.
//
// It sheds at once and takes back slowly: a take-back only lands once
// the same one has been proposed for RESTORE_DWELL_MS (lib/panelFit's
// settle). The dwell is read off the clock at each layout, and a panel
// where nothing ticks lays out exactly once after the room appears — so
// a waiting take-back also asks for one look when its dwell is over.
// That is the only timer here: it exists only while something is
// waiting to come back.

export interface PanelSlot {
    /** unique per bar: the fit's result is keyed on it */
    id: string
    /** the panel list's name for the module: where it stands in SHED_ORDER */
    name: string
    /** the wrapper; the fit hides it to set the module aside */
    box: Gtk.Box
    /** the module's compact form, for the few that have one: so many steps, each worth the same */
    compact?: {
        /** what one step takes off the module's width, in px */
        px: () => number
        /** how many steps there are, right now: a module's can come and go with its content */
        steps: () => number
        /** how many are given up at the moment */
        get: () => number
        set: (steps: number) => void
        /** what a step is, for the log: "stats without 2 sparklines" */
        unit: string
    }
}

let serial = 0

/**
 * A module in its slot. `null` for no module at all — the same answer
 * a panel list expects from a module that is switched off.
 */
export function panelSlot(
    name: string,
    node: JSX.Element | null,
    slots: PanelSlot[],
    compact?: PanelSlot["compact"],
): JSX.Element | null {
    if (!node) return null
    const box = (<box cssClasses={["panelSlot", `panelSlot-${name}`]}>{node}</box>) as Gtk.Box
    slots.push({ id: `${name}#${serial++}`, name, box, compact })
    return box
}

interface Connectable {
    connect(signal: string, callback: (...args: any[]) => any): number
    disconnect(id: number): void
}

/**
 * What the panel currently shows, reduced to what is worth a log line:
 * which modules are set aside or compact, and whether it is still too
 * wide. The pixel totals are left out on purpose — a label whose
 * digits are not quite tabular moves the total by a pixel now and then,
 * and that is not news.
 */
const reportKey = (s: FitState) =>
    `${s.hidden.join(",")}|${Object.keys(s.compact)
        .sort()
        .map(id => `${id}=${s.compact[id]}`)
        .join(",")}|${s.overflow > 0 ? 1 : 0}`

/** one line per change: what the panel set aside, or that it is whole again */
function describe(
    state: FitState,
    room: number,
    need: number,
    slot: (id: string) => PanelSlot | undefined,
) {
    const name = (id: string) => slot(id)?.name ?? id
    const parts = [
        ...Object.entries(state.compact)
            .filter(([id]) => !state.hidden.includes(id))
            .map(([id, n]) => {
                const unit = slot(id)?.compact?.unit ?? "steps"
                const all = slot(id)?.compact?.steps() ?? n
                return n >= all
                    ? `${name(id)} without its ${unit}`
                    : `${name(id)} without ${n} of its ${all} ${unit}`
            }),
        ...state.hidden.map(id => `${name(id)} set aside`),
    ]
    if (parts.length === 0) return "panel: everything fits again"
    let line = `panel: ${need}px of widgets for ${room}px — ${parts.join(", ")}`
    if (state.overflow > 0)
        line += `; still ${state.overflow}px too wide, so the end of the bar is off-screen`
    return line
}

/**
 * Watch one bar and keep its modules within the output's width.
 *
 * `attach` once the window exists; `dispose` with the bar (monitor
 * hotplug). Safe to dispose unattached.
 */
export function watchPanelFit(slots: readonly PanelSlot[], monitor: Gdk.Monitor) {
    /** what the panel is showing */
    let shown: FitState = NOTHING_SET_ASIDE
    /** what was last said about it, as a reportKey */
    let said = reportKey(shown)
    /** a take-back, waiting for the room to have lasted */
    let pending: Pending | null = null
    /** the look that will be taken when its dwell is over, and for which wait */
    let dwell = 0
    let armedFor: Pending | null = null
    /** the last measurements: what that look is taken against */
    let last: { room: number; need: number; measured: FitSlot[] } | null = null
    /** decided, not yet applied */
    let job: { state: FitState; report: string } | null = null
    let idle = 0
    let panel: Gtk.Widget | null = null
    let win: Gtk.Window | null = null
    let watched: Gdk.Surface | null = null
    let handlers: Array<{ obj: Connectable; id: number }> = []
    /** set by a measurement that threw: the watcher stops rather than fail every frame */
    let broken = false

    const on = (obj: Connectable, signal: string, callback: (...args: any[]) => any) => {
        handlers.push({ obj, id: connect(obj, signal, callback) })
    }
    const off = (obj: Connectable) => {
        handlers = handlers.filter(h => {
            if (h.obj !== obj) return true
            disconnect(obj, h.id)
            return false
        })
    }

    /**
     * What one slot asks of the panel: the least its content needs,
     * margins included, in its full form. A slot the fit has set aside
     * is not laid out, but measuring its content is what tells whether
     * there is room to bring it back.
     */
    const widthOf = (s: PanelSlot, height: number) => {
        let width = 0
        for (let child = s.box.get_first_child(); child; child = child.get_next_sibling()) {
            if (child.get_visible()) width += child.measure(Gtk.Orientation.HORIZONTAL, height)[0]
        }
        // a module that gave up compact steps measures short by exactly
        // what they took off it
        if (s.compact) width += s.compact.get() * s.compact.px()
        return width
    }

    /** say an error once and stop: this runs inside GTK's layout phase */
    const guard = (look: () => void) => {
        if (broken || !panel) return
        try {
            look()
        } catch (e) {
            // an exception here is printed and the pass goes on — every
            // frame, for as long as the bar lives. Say it once and leave
            // the panel as it is
            broken = true
            if (watched) off(watched)
            if (dwell) {
                sourceRemove(dwell)
                dwell = 0
            }
            console.warn("panel: could not measure the panel, leaving it as it is:", e)
        }
    }

    /** one look: measure what was laid out, decide, and apply what may land now */
    const decide = () => {
        if (!last) return
        const { room, need, measured } = last
        // what fitPanel proposes is not always what may land now: a
        // take-back waits for its dwell, and until then nothing happens
        const now = GLib.get_monotonic_time() / 1000
        const { apply: decided, pending: waiting } = settle(
            shown,
            fitPanel(room, measured, shown),
            pending,
            now,
        )
        pending = waiting
        // a new wait, or none: re-arm the look that ends it, for exactly
        // as long as it has left
        if (pending !== armedFor) {
            if (dwell) sourceRemove(dwell)
            dwell = 0
            armedFor = pending
            if (pending)
                dwell = timeoutAdd(
                    "bar:panelFit",
                    GLib.PRIORITY_DEFAULT,
                    RESTORE_DWELL_MS - (now - pending.since) + 50,
                    () => {
                        dwell = 0
                        guard(decide)
                        return GLib.SOURCE_REMOVE
                    },
                )
        }
        if (!decided || (job && sameFit(job.state, decided))) return
        job = {
            state: decided,
            report: describe(decided, room, need, id => slots.find(s => s.id === id)),
        }
        if (idle === 0) idle = idleAdd("bar:panelFit", GLib.PRIORITY_HIGH_IDLE, apply)
    }

    const evaluate = (layoutWidth: number) => {
        if (layoutWidth <= 0) return
        guard(() => {
            if (!panel) return
            const allocation = panel.get_allocation()
            // what the surface has and the panel doesn't is the panel's own margin (a floating bar)
            const margin = Math.max(0, layoutWidth - allocation.width)
            // GDK grows the surface's layout size to the content's minimum, so
            // the output — not the surface — is what the panel actually has
            const room = Math.min(layoutWidth, monitor.get_geometry().width) - margin
            const height = allocation.height > 0 ? allocation.height : -1
            let need = 0
            const measured = slots.map(s => {
                const width = widthOf(s, height)
                need += width
                return {
                    id: s.id,
                    keep: shedRank(s.name),
                    width,
                    compactPx: s.compact?.px() ?? 0,
                    compactSteps: s.compact?.steps() ?? 0,
                }
            })
            last = { room, need, measured }
            decide()
        })
    }

    const apply = () => {
        idle = 0
        const current = job
        job = null
        if (!current || !panel) return GLib.SOURCE_REMOVE
        if (!sameFit(current.state, shown)) {
            shown = current.state
            for (const s of slots) {
                const visible = !shown.hidden.includes(s.id)
                if (s.box.get_visible() !== visible) s.box.set_visible(visible)
                s.compact?.set(shown.compact[s.id] ?? 0)
            }
            // no relayout to ask for: showing or hiding a slot queues its
            // parent's resize, and that reaches the window from here
        }
        if (reportKey(shown) !== said) {
            said = reportKey(shown)
            if (shown.overflow > 0) console.warn(current.report)
            else console.log(current.report)
        }
        return GLib.SOURCE_REMOVE
    }

    const watchSurface = () => {
        if (!win) return
        const surface = win.get_surface()
        if (!surface || surface === watched) return
        if (watched) off(watched)
        watched = surface
        // connected after GTK's own handler, which is what lays the panel
        // out: this one reads what that one left
        on(surface, "layout", (_s: Gdk.Surface, width: number) => evaluate(width))
    }

    const attach = (window: Gtk.Window, content: Gtk.Widget) => {
        win = window
        panel = content
        // A bar is already mapped, realized and sporting a surface by the
        // time its `$` runs — ags presents windows as they are built — so
        // the first frame's layout is still ahead. The other branch is
        // for a window that is not: nothing to measure until it is shown.
        if (window.get_mapped()) watchSurface()
        else on(window, "map", watchSurface)
    }

    // idempotent, and nothing to do when the bar was never mapped
    const dispose = () => {
        for (const source of [idle, dwell]) if (source) sourceRemove(source)
        idle = 0
        dwell = 0
        armedFor = null
        job = null
        const pending = handlers
        handlers = []
        for (const { obj, id } of pending) {
            try {
                disconnect(obj, id)
            } catch {
                // a surface does not outlive its window; nothing left to cut
            }
        }
        watched = null
    }

    return { attach, dispose }
}

/** `watchPanelFit` for a component: disposed with the scope that renders it */
export function usePanelFit(slots: readonly PanelSlot[], monitor: Gdk.Monitor) {
    const fit = watchPanelFit(slots, monitor)
    onCleanup(fit.dispose)
    return fit
}
