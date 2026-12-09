// PURE: what a panel that is wider than its output gives up, and in
// what order — decided here, before GTK gets involved.
//
// A bar is a GtkCenterBox whose three boxes hold modules that, with one
// exception, cannot shrink: a label or an icon is exactly as wide as it
// is. The window title is the exception — it ellipsizes — and until
// this module existed it was the only pressure valve. Once the boxes'
// minimums add up to more than the output is wide, nothing is left to
// give, and GTK does the only thing it can: GDK grows the surface's
// layout size to the content's minimum (gdk_wayland_toplevel_compute_size)
// while the layer shell keeps the surface at the output's width. The bar
// is then laid out wider than the screen, pinned at its left edge, and
// whatever sits at the END is beyond the edge: the language flag and
// the notification bell first, the tray when it is tighter.
//
// "The right side of the panel occasionally disappeared" was exactly
// that, on a 2048px output: 2016px of modules, a usage pill of 168px
// added to the rigid centre, and a second GPU waking up (its stat is
// 136px) was enough — and it came back when the card slept.
//
// So the panel gives things up instead, in this order:
//
//   1. decoration. A module with a compact form takes it (the stats
//      monitor drops its sparklines and keeps its numbers), least
//      important module first.
//   2. whole modules, least important first — SHED_ORDER.
//
// and takes everything back when there is room again. A module that is
// not in SHED_ORDER is never set aside: the clock, the workspaces, the
// tray, quick settings, the language flag, the notification bell, the
// sleep timer. If even those are too wide, `overflow` says by how much
// and the caller can say so in the log; the bar is then off-screen at
// the end exactly as before, which nothing short of removing a module
// can fix.
//
// The GTK half — measuring the modules and hiding what this decides —
// is widgets/bar/panelSlots.tsx.

/**
 * Whole modules a crowded panel sets aside, first to go first. Not
 * listed = never set aside.
 *
 * The order is information that is least urgent, and that lives
 * somewhere else too: the title of the focused window (a glance at the
 * window says the same), the network totals (the power pane), the media
 * controls (the media popup), the stats monitor (the power pane as
 * well), the prayer pill (its popover), the harvest pill (its popup),
 * the usage pill (its quick settings pane). Each of those is a
 * convenience copy on the bar of something the shell offers elsewhere.
 */
export const SHED_ORDER = [
    "windowtitle",
    "netstats",
    "media",
    "stats",
    "prayertimes",
    "harvest",
    "ai_usage",
] as const

const NEVER = Number.POSITIVE_INFINITY

/** where a module stands in SHED_ORDER: lower is set aside first, Infinity never */
export function shedRank(name: string): number {
    const i = (SHED_ORDER as readonly string[]).indexOf(name)
    return i < 0 ? NEVER : i
}

/**
 * Spare room, in px, a set-aside module needs before it comes back.
 *
 * Without it a module whose width jitters by a pixel (a label that is
 * not quite tabular, a badge going 9 → 10) would flap in and out on
 * every relayout when the panel sits exactly on the line. Both sides
 * of the line are stable states: dropping needs the panel to be too
 * wide, returning needs it to be too narrow to need the drop again.
 */
export const RESTORE_SLACK = 8

export interface FitSlot {
    /** unique per panel; a result is keyed on it */
    id: string
    /** shedRank of the module */
    keep: number
    /**
     * The module's minimum width, margins included, in its FULL form.
     * A module that is currently compact measures short by exactly
     * `compactPx`; the caller adds that back, so that this describes
     * the module and not the state it is in.
     *
     * 0 = the module is hiding itself (no timer running, nothing to
     * show): it asks for no room and is never set aside.
     */
    width: number
    /** what the compact form takes off `width`; 0 = there is none */
    compactPx: number
}

export interface FitState {
    /** set aside whole, least important first */
    hidden: readonly string[]
    /** kept, in their compact form */
    compact: readonly string[]
    /** px the panel is STILL too wide with everything above set aside */
    overflow: number
}

export const NOTHING_SET_ASIDE: FitState = { hidden: [], compact: [], overflow: 0 }

/**
 * Decide what a panel `width` px wide sets aside.
 *
 * `prev` is what the panel is showing now; it only matters inside the
 * RESTORE_SLACK band, where a module that is already set aside stays
 * set aside until there is slack for it. The result is a fixed point:
 * feeding it back as `prev` returns the same state, which is what keeps
 * the widget side from relayouting in circles.
 */
export function fitPanel(
    width: number,
    slots: readonly FitSlot[],
    prev: FitState = NOTHING_SET_ASIDE,
): FitState {
    const hidden: string[] = []
    const compact: string[] = []
    // least important first; the sort is stable, so two entries of the
    // same module go in the order the panel lists them
    const optional = slots
        .filter(s => s.keep !== NEVER && s.width > 0)
        .sort((a, b) => a.keep - b.keep)
    let total = slots.reduce((sum, s) => sum + s.width, 0)
    // a module that is already set aside only returns into slack
    const room = (wasSetAside: boolean) => (wasSetAside ? width - RESTORE_SLACK : width)

    // 1. decoration goes, across every module that has some to give,
    //    before any module is set aside whole
    for (const s of optional) {
        if (s.compactPx <= 0) continue
        if (total > room(prev.compact.includes(s.id))) {
            compact.push(s.id)
            total -= s.compactPx
        }
    }
    // 2. then whole modules
    for (const s of optional) {
        if (total > room(prev.hidden.includes(s.id))) {
            hidden.push(s.id)
            total -= s.width - (compact.includes(s.id) ? s.compactPx : 0)
        }
    }
    return { hidden, compact, overflow: Math.max(0, total - width) }
}

const sameIds = (a: readonly string[], b: readonly string[]) =>
    a.length === b.length && a.every((id, i) => id === b[i])

/**
 * Whether two states show the same modules the same way. `overflow` is
 * left out on purpose: it changes nothing on screen, only what the log
 * says.
 */
export function sameFit(a: FitState, b: FitState): boolean {
    return sameIds(a.hidden, b.hidden) && sameIds(a.compact, b.compact)
}
