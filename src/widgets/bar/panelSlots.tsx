import { Gtk, Gdk } from "ags/gtk4"
import GLib from "gi://GLib?version=2.0"
import { onCleanup } from "gnim"
import { connect, disconnect, idleAdd, sourceRemove } from "../../lib/metrics"
import { fitPanel, shedRank, sameFit, NOTHING_SET_ASIDE, type FitState } from "../../lib/panelFit"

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

export interface PanelSlot {
    /** unique per bar: the fit's result is keyed on it */
    id: string
    /** the panel list's name for the module: where it stands in SHED_ORDER */
    name: string
    /** the wrapper; the fit hides it to set the module aside */
    box: Gtk.Box
    /** the module's compact form, for the few that have one */
    compact?: {
        /** what the compact form takes off the module's width, in px */
        px: () => number
        set: (on: boolean) => void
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
    `${s.hidden.join(",")}|${s.compact.join(",")}|${s.overflow > 0 ? 1 : 0}`

/** one line per change: what the panel set aside, or that it is whole again */
function describe(state: FitState, room: number, need: number, name: (id: string) => string) {
    const parts = [
        ...state.compact
            .filter(id => !state.hidden.includes(id))
            .map(id => `${name(id)} in its compact form`),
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
        // a compacted module measures short by exactly what that took off
        if (s.compact && shown.compact.includes(s.id)) width += s.compact.px()
        return width
    }

    const evaluate = (layoutWidth: number) => {
        if (broken || !panel || layoutWidth <= 0) return
        try {
            measure(layoutWidth)
        } catch (e) {
            // this runs inside GTK's layout phase: an exception here is
            // printed and the pass goes on — every frame, for as long as
            // the bar lives. Say it once and leave the panel as it is
            broken = true
            if (watched) off(watched)
            console.warn("panel: could not measure the panel, leaving it as it is:", e)
        }
    }

    const measure = (layoutWidth: number) => {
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
            return { id: s.id, keep: shedRank(s.name), width, compactPx: s.compact?.px() ?? 0 }
        })
        const next = fitPanel(room, measured, shown)
        const report = describe(next, room, need, id => slots.find(s => s.id === id)?.name ?? id)
        // nothing to apply and nothing new to say. While a job is pending
        // the bar is about to look like THAT, so that is the comparison
        if (
            job
                ? sameFit(job.state, next) && reportKey(job.state) === reportKey(next)
                : sameFit(shown, next) && said === reportKey(next)
        )
            return
        job = { state: next, report }
        if (idle === 0) idle = idleAdd("bar:panelFit", GLib.PRIORITY_HIGH_IDLE, apply)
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
                s.compact?.set(shown.compact.includes(s.id))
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
        if (idle) {
            sourceRemove(idle)
            idle = 0
        }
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
