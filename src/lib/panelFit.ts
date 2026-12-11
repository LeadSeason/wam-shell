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
// the notification bell first, the tray when it is tighter (#392).
//
// So the panel gives things up instead, in this order:
//
//   1. decoration, ONE STEP AT A TIME. A module with a compact form
//      gives up a step of it (the stats monitor drops one sparkline),
//      least important module first, until the panel fits.
//   2. whole modules, least important first — SHED_ORDER.
//
// A module that is not in SHED_ORDER is never set aside: the clock, the
// workspaces, the tray, quick settings, the language flag, the
// notification bell, the sleep timer. If even those are too wide,
// `overflow` says by how much; the bar is then off-screen at the end
// exactly as before, which nothing short of removing a module can fix.
//
// IT SETTLES. A panel at the edge of its output is not a fixed size: a
// widget appears, or a readout outgrows the room it holds (a percentage
// reaching 100). It used to move far more often than that: in a
// proportional face every digit has its own width, and before the bar's
// readouts took tabular digits (bar.scss) the clock's time alone was
// 13px wider at 22:44:44 than at 22:11:11; before they held the width
// of two digits (sysStats.ts), every 8 → 12 moved a sparkline. So the panel sheds AT ONCE
// — it must never be over — and takes back only when the room has
// lasted: into RESTORE_SLACK of spare width, and only once that same
// proposal has stood for RESTORE_DWELL_MS (settle). What tells a
// readout changing from a card going to sleep is not how far the panel
// moves but for how long: a readout's new width is gone again in
// seconds, a sleeping card stays asleep for minutes. The first version had 8px of slack and
// nothing else; on the panel that reported #392 its sparklines were
// handed back 82 times between 17:41 and 23:01 on its first day.
//
// The GTK half — measuring the modules and applying what this decides —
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
 * Spare room, in px, the panel needs before it proposes to take
 * anything back. A percentage reaching 100% is 8px on the bar (9 → 10
 * is nothing: readouts hold the width of two digits). With proportional
 * digits — which the bar's readouts still had when this was 8px — a GPU
 * readout with a two-decimal temperature swung 16px
 * between one second and the next, and 8px was inside that noise. On
 * its own a band this wide would not have stopped the flicker, only
 * delayed it, which is what the dwell is for.
 */
export const RESTORE_SLACK = 16

/**
 * How long, in ms, the panel must have had that room — in every
 * proposal since — before anything set aside comes back.
 *
 * Read from the same journal, as the time from one take-back to the
 * next take: 3, 5, 11 and 25 seconds at a stretch while the readouts
 * moved (the panel came back to the very width it had left), 54
 * seconds once, and 67 seconds and five minutes when something real
 * had closed. That journal predates tabular digits on the bar, when a
 * clock showing 11:11 was narrower than one showing 44:44 for most of
 * a minute at a time. The dwell stays at a minute: a readout that
 * gains a digit drops it again just as quickly, and a minute is still
 * short enough that room which is real is not long missed.
 */
export const RESTORE_DWELL_MS = 60_000

export interface FitSlot {
    /** unique per panel; a result is keyed on it */
    id: string
    /** shedRank of the module */
    keep: number
    /**
     * The module's minimum width, margins included, in its FULL form.
     * A module that has given up compact steps measures short by
     * exactly `steps * compactPx`; the caller adds that back, so that
     * this describes the module and not the state it is in.
     *
     * 0 = the module is hiding itself (no timer running, nothing to
     * show): it asks for no room and is never set aside.
     */
    width: number
    /** what ONE step of the compact form takes off `width`; 0 = there is none */
    compactPx: number
    /** how many steps the compact form has */
    compactSteps: number
}

export interface FitState {
    /** set aside whole, least important first */
    hidden: readonly string[]
    /** compact steps taken, by slot id: 1 .. the slot's compactSteps */
    compact: Readonly<Record<string, number>>
    /** px the panel is STILL too wide with everything above set aside */
    overflow: number
}

export const NOTHING_SET_ASIDE: FitState = { hidden: [], compact: {}, overflow: 0 }

const leastImportantFirst = (a: FitSlot, b: FitSlot) => a.keep - b.keep
const mostImportantFirst = (a: FitSlot, b: FitSlot) => b.keep - a.keep

/**
 * Decide what a panel `width` px wide sets aside.
 *
 * `prev` is what the panel is showing now. Everything in it stays as it
 * is unless there is slack for it, or the panel is too wide for it:
 * the result is a fixed point — feeding it back as `prev` returns the
 * same state — which is what keeps the widget side from relayouting in
 * circles.
 */
export function fitPanel(
    width: number,
    slots: readonly FitSlot[],
    prev: FitState = NOTHING_SET_ASIDE,
): FitState {
    // a step that costs nothing is not a step: it would never end a loop.
    // Nor is one a module has no width left to pay for — a compact form
    // cannot be wider than the module
    const stepCap = (s: FitSlot) =>
        s.compactPx > 0 ? Math.min(s.compactSteps, Math.floor(s.width / s.compactPx)) : 0
    const steps: Record<string, number> = {}
    for (const s of slots) {
        const taken = Math.min(prev.compact[s.id] ?? 0, stepCap(s))
        if (taken > 0) steps[s.id] = taken
    }
    // least important first. The sort is stable, so two entries of the
    // same module go in the order the panel lists them
    const optional = slots.filter(s => s.keep !== NEVER && s.width > 0).sort(leastImportantFirst)
    const hidden = new Set(prev.hidden.filter(id => slots.some(s => s.id === id)))

    // what a slot costs on screen, given the steps it has taken — and
    // what it asks of the panel, which is nothing while it is set aside
    const footprint = (s: FitSlot) => s.width - (steps[s.id] ?? 0) * s.compactPx
    const ask = (s: FitSlot) => (hidden.has(s.id) ? 0 : footprint(s))
    let total = slots.reduce((sum, s) => sum + ask(s), 0)

    // ---- take back, the reverse of giving up, and only into slack:
    // whole modules first (they went last), most important first; then
    // decoration, most important first, a step at a time. Each single
    // thing comes back only if the panel would still have RESTORE_SLACK
    // to spare
    const spare = () => width - RESTORE_SLACK - total
    const takeBack = () => {
        for (const s of [...optional].sort(mostImportantFirst)) {
            if (!hidden.has(s.id)) continue
            // back in the least compact form that fits with slack to
            // spare — whole if there is room for it whole, and with as
            // many steps taken as it takes otherwise. A module set aside
            // while a timer ran must not stay gone after the timer ends
            // just because there is now room for it and not for all of
            // its decoration
            const cap = stepCap(s)
            let at = -1
            for (let n = 0; n <= cap; n++) {
                if (s.width - n * s.compactPx <= spare()) {
                    at = n
                    break
                }
            }
            if (at < 0) continue
            steps[s.id] = at
            hidden.delete(s.id)
            total += footprint(s)
        }
        // Decoration comes back only once every whole module is back.
        // It went first, so a module still set aside means the panel is
        // at a rung past it: handing a sparkline back underneath a hidden
        // module would leave the order the panel gives things up in.
        // (A module that stays hidden keeps its steps, and they cost
        // nothing while it is off screen.)
        if (hidden.size > 0) return
        for (const s of [...optional].sort(mostImportantFirst)) {
            while ((steps[s.id] ?? 0) > 0 && s.compactPx <= spare()) {
                steps[s.id]--
                total += s.compactPx
            }
        }
    }
    takeBack()

    // ---- give up, while the panel is too wide
    // 1. decoration, least important first, one step at a time
    for (const s of optional) {
        if (hidden.has(s.id)) continue
        while (total > width && (steps[s.id] ?? 0) < stepCap(s)) {
            steps[s.id] = (steps[s.id] ?? 0) + 1
            total -= s.compactPx
        }
    }
    // 2. whole modules, least important first
    for (const s of optional) {
        if (total > width && !hidden.has(s.id)) {
            hidden.add(s.id)
            total -= footprint(s)
        }
    }

    // ---- and take back once more. Going down the list can set aside a
    // module while a less important one further down is still showing;
    // once that one has gone too there is room for the first again, and
    // it is the more important of the two. Without this pass the result
    // would not be a fixed point: the next call would bring the module
    // back, one blink later
    takeBack()

    const compact: Record<string, number> = {}
    for (const s of optional) if ((steps[s.id] ?? 0) > 0) compact[s.id] = steps[s.id]
    return {
        hidden: optional.filter(s => hidden.has(s.id)).map(s => s.id),
        compact,
        overflow: Math.max(0, total - width),
    }
}

const sameIds = (a: readonly string[], b: readonly string[]) =>
    a.length === b.length && a.every((id, i) => id === b[i])

/** whether two states show the same modules the same way */
export function sameFit(a: FitState, b: FitState): boolean {
    if (!sameIds(a.hidden, b.hidden)) return false
    const ids = Object.keys(a.compact)
    return (
        ids.length === Object.keys(b.compact).length &&
        ids.every(id => a.compact[id] === b.compact[id])
    )
}

/** a take-back that is waiting out its dwell */
export interface Pending {
    state: FitState
    /** monotonic ms at which this exact proposal first stood */
    since: number
}

/**
 * Whether `a` shows strictly more than `b` — everything `b` shows, and
 * something set aside in `b` back again, nothing new set aside.
 */
export function takesBack(a: FitState, b: FitState): boolean {
    // something set aside in `a` that `b` was showing is new, not taken back
    if (a.hidden.some(id => !b.hidden.includes(id))) return false
    if (Object.keys(a.compact).some(id => a.compact[id] > (b.compact[id] ?? 0))) return false
    const fewerHidden = b.hidden.length - a.hidden.length
    const fewerSteps = Object.keys(b.compact).reduce(
        (n, id) => n + b.compact[id] - (a.compact[id] ?? 0),
        0,
    )
    return fewerHidden + fewerSteps > 0
}

/**
 * What the panel should show now, given what `fitPanel` proposes.
 *
 * Shedding is applied at once: the panel must never be over. Taking
 * back waits for the room to have been there, in every proposal since
 * `pending.since`, for RESTORE_DWELL_MS. A proposal that changes, or
 * goes away, starts the dwell over — which is all that keeps a readout
 * crossing the line every second from taking a sparkline back: the
 * proposal to do so never stands still long enough.
 *
 * `apply` is null when there is nothing to do; `pending` is what to
 * pass back in next time.
 */
export function settle(
    shown: FitState,
    proposal: FitState,
    pending: Pending | null,
    now: number,
): { apply: FitState | null; pending: Pending | null } {
    if (sameFit(proposal, shown)) return { apply: null, pending: null }
    if (!takesBack(proposal, shown)) return { apply: proposal, pending: null }
    if (!pending || !sameFit(pending.state, proposal))
        return { apply: null, pending: { state: proposal, since: now } }
    return now - pending.since >= RESTORE_DWELL_MS
        ? { apply: proposal, pending: null }
        : { apply: null, pending }
}
