import { test, eq } from "./framework"
import {
    fitPanel,
    settle,
    shedRank,
    sameFit,
    takesBack,
    SHED_ORDER,
    NOTHING_SET_ASIDE,
    RESTORE_DWELL_MS,
    RESTORE_SLACK,
    type FitSlot,
    type FitState,
    type Pending,
} from "../src/lib/panelFit"

// The panel these numbers come from is real: a 2048px output carrying
// the panel that shipped this module. Left: workspaces, window title.
// Centre: clock, harvest, prayer pill, usage pill. Right: stats, tray,
// quick settings, language, bell. Margins are folded into each module.

const OUTPUT = 2048

const slot = (id: string, width: number, compactPx = 0, compactSteps = 0): FitSlot => ({
    id,
    keep: shedRank(id),
    width,
    compactPx,
    compactSteps,
})

/** one sparkline plus the gap in front of it (see sysStats.tsx) */
const SPARKLINE = 38
/** one GPU stat on the panel: readout, sparkline and its gap */
const GPU_STAT = 136

/**
 * The bar as it stood. `gpus` is how many cards are awake — the second
 * one adds a stat of its own, sparkline included; `timer` is a running
 * sleep timer, which is never set aside.
 */
function bar(gpus: number, timer = false): FitSlot[] {
    return [
        slot("workspaces", 379),
        slot("windowtitle", 35),
        slot("clock", 204),
        slot("harvest", 112),
        slot("prayertimes", 97),
        slot("ai_usage", 168),
        slot("stats", 461 + gpus * GPU_STAT, SPARKLINE, 2 + gpus),
        slot("tray", 142),
        slot("quicksettings", 185),
        slot("language", 25),
        slot("notifications", 72),
        ...(timer ? [slot("sleeptimer", 85)] : []),
    ]
}

const steps = (s: FitState) =>
    Object.entries(s.compact)
        .map(([id, n]) => `${id}×${n}`)
        .join(" ")

const shape = (s: FitState) => `${s.hidden.join(" ")}|${steps(s)}|${s.overflow}`

/** a state with nothing left over */
const fit = (hidden: string[], compact: Record<string, number>): FitState => ({
    hidden,
    compact,
    overflow: 0,
})

// ---------------------------------------------------------------- order

test("shedRank: the shed order is pinned, and anything else is never set aside", () => {
    eq(
        [...SHED_ORDER],
        ["windowtitle", "netstats", "media", "stats", "prayertimes", "harvest", "ai_usage"],
    )
    eq(
        SHED_ORDER.map(name => shedRank(name)),
        [0, 1, 2, 3, 4, 5, 6],
    )
    const kept = [
        "osicon",
        "workspaces",
        "clock",
        "tray",
        "quicksettings",
        "language",
        "notifications",
        "sleeptimer",
        "something-new",
    ]
    for (const name of kept) eq(shedRank(name), Number.POSITIVE_INFINITY, name)
})

// ------------------------------------------------------------ the report

test("fitPanel: a panel that fits sets nothing aside", () => {
    // 2016px of modules
    eq(fitPanel(OUTPUT, bar(1)), NOTHING_SET_ASIDE)
})

test("fitPanel: the second GPU waking up costs three sparklines, nothing else", () => {
    // 2152px of modules for a 2048px output: 104px over. Sparklines are
    // 38px each, so three of them go and the fourth stays — along with
    // every number, and the bell in its place on screen
    eq(shape(fitPanel(OUTPUT, bar(2))), "|stats×3|0")
})

test("fitPanel: a couple of pixels over cost one sparkline, not all of them", () => {
    const panel = (statsWidth: number) =>
        [...bar(1), slot("sleeptimer", 0)].map(s =>
            s.id === "stats" ? slot("stats", statsWidth, SPARKLINE, 3) : s,
        )
    // 2016 - 597 + 631 = 2050: 2px over the output
    eq(shape(fitPanel(OUTPUT, panel(631))), "|stats×1|0")
    // one step is exactly enough at 38px over, and not at 39
    eq(shape(fitPanel(OUTPUT, panel(667))), "|stats×1|0")
    eq(shape(fitPanel(OUTPUT, panel(668))), "|stats×2|0")
})

test("fitPanel: a sleep timer on top of the second GPU sets the title aside too", () => {
    // 2237px: all four sparklines go (152px) and it is still 33px short,
    // so the window title — first in SHED_ORDER — goes; and then, 2px
    // short of that, the whole stats monitor, which outranks it. With
    // the monitor gone there is room for the title again, and it is
    // back in the same decision — never seen to leave
    eq(shape(fitPanel(OUTPUT, bar(2, true))), "stats|stats×4|0")
})

test("fitPanel: never-set-aside modules are kept and the remainder is reported", () => {
    // a 1000px output cannot hold the clock, the tray and quick
    // settings whatever is set aside: everything optional goes, and
    // `overflow` says how far off-screen the bar still ends
    const state = fitPanel(1000, bar(2, true))
    eq(state.hidden, ["windowtitle", "stats", "prayertimes", "harvest", "ai_usage"])
    eq(state.compact, { stats: 4 })
    eq(state.overflow, 379 + 204 + 142 + 185 + 25 + 72 + 85 - 1000)
})

test("fitPanel: a module hiding itself asks for no room and is never set aside", () => {
    // net totals with nothing to report is a 0px slot: it must not turn
    // up in the result just because the panel is too wide
    const state = fitPanel(1000, [...bar(2), slot("netstats", 0)])
    eq(state.hidden.includes("netstats"), false)
    eq("netstats" in state.compact, false)
})

// -------------------------------------------------- decoration vs whole

test("fitPanel: decoration is given up across the panel before any whole module", () => {
    // stats outranks the title, so a choice between the two keeps the
    // stats monitor — but its decoration goes before the title does, a
    // step at a time
    const slots = [slot("clock", 100), slot("stats", 300, 60, 2), slot("windowtitle", 60)]
    eq(shape(fitPanel(400, slots)), "|stats×1|0")
    eq(shape(fitPanel(340, slots)), "|stats×2|0")
    // nothing left to give up: only now does the title go
    eq(shape(fitPanel(300, slots)), "windowtitle|stats×2|0")
    // and the title is cheaper than the whole stats monitor — until the
    // monitor is the thing that goes, whereupon the title fits again
    eq(shape(fitPanel(200, slots)), "stats|stats×2|0")
})

test("fitPanel: the ladder is decoration, then whole modules — never a step back under one", () => {
    // 296px: a 100px clock that is never set aside, a 60px title, 96px
    // of net totals and a 40px monitor with four steps of 10px. The
    // sizes only need the shape
    const slots = [
        slot("clock", 100),
        slot("windowtitle", 60),
        slot("netstats", 96),
        slot("stats", 40, 10, 4),
    ]
    // one px over is one step
    eq(shape(fitPanel(295, slots)), "|stats×1|0")
    eq(shape(fitPanel(265, slots)), "|stats×4|0")
    // past every step the title goes — and NOT one step comes back in
    // the room that frees, though there is room for all four. The
    // sparklines went first: one under a hidden module is off the
    // ladder the panel gives things up in
    eq(shape(fitPanel(255, slots)), "windowtitle|stats×4|0")
    // once the title is back they follow it, a step at a time
    const aside = fit(["windowtitle"], { stats: 4 })
    eq(shape(fitPanel(276, slots, aside)), "|stats×4|0")
    eq(shape(fitPanel(286, slots, aside)), "|stats×3|0")
    // an output too narrow for the clock alone: everything, and the rest
    eq(shape(fitPanel(60, slots)), "windowtitle netstats stats|stats×4|40")
})

test("fitPanel: whole modules go least important first", () => {
    const slots = [
        slot("clock", 100),
        slot("ai_usage", 50),
        slot("prayertimes", 50),
        slot("netstats", 50),
        slot("windowtitle", 50),
    ]
    eq(shape(fitPanel(290, slots)), "windowtitle||0")
    eq(shape(fitPanel(240, slots)), "windowtitle netstats||0")
    eq(shape(fitPanel(190, slots)), "windowtitle netstats prayertimes||0")
    eq(shape(fitPanel(100, slots)), "windowtitle netstats prayertimes ai_usage||0")
    // 90px: nothing optional is left to give, and the clock alone is 10px
    eq(shape(fitPanel(90, slots)), "windowtitle netstats prayertimes ai_usage||10")
})

test("fitPanel: two entries of one module go in the order the panel lists them", () => {
    const title = (id: string, width: number): FitSlot => ({
        id,
        keep: shedRank("windowtitle"),
        width,
        compactPx: 0,
        compactSteps: 0,
    })
    const slots = [slot("clock", 100), title("title#0", 60), title("title#1", 40)]
    // 190: one title has to go and it is the first one listed
    eq(fitPanel(190, slots).hidden, ["title#0"])
    eq(fitPanel(145, slots).hidden, ["title#0"])
    eq(fitPanel(139, slots).hidden, ["title#0", "title#1"])
})

test("fitPanel: only as much is compacted as the shortfall needs, least important first", () => {
    // two modules with a compact form: the less important one gives its
    // decoration, a whole step of the more important one only if that
    // was not enough
    const slots = [slot("clock", 100), slot("stats", 100, 50, 1), slot("media", 100, 50, 1)]
    eq(shape(fitPanel(300, slots)), "||0")
    eq(shape(fitPanel(299, slots)), "|media×1|0")
    // one step of it (50px) is exactly enough at 250, and not at 249
    eq(shape(fitPanel(250, slots)), "|media×1|0")
    eq(shape(fitPanel(249, slots)), "|media×1 stats×1|0")
})

// ------------------------------------------------------------ it settles

/** the panel as the watcher drives it: propose, settle, apply — one step per second */
function run(width: number, slotsOf: (need: number) => FitSlot[], needs: number[]) {
    let shown = NOTHING_SET_ASIDE
    let pending: Pending | null = null
    const changes: string[] = []
    needs.forEach((need, second) => {
        const { apply, pending: next } = settle(
            shown,
            fitPanel(width, slotsOf(need), shown),
            pending,
            second * 1000,
        )
        pending = next
        if (apply) {
            shown = apply
            changes.push(shape(shown))
        }
    })
    return changes
}

test("settle: the readouts moving the panel a few px either way does not flap it", () => {
    // The journal of the panel that reported #392, the day the first
    // version shipped: 2049..2056px of widgets one second, under the
    // line the next — 82 take-backs between 17:41 and 23:01, with 8px
    // of slack and no dwell. A 22px swing — the bar had no tabular
    // digits yet, so the clock's alone made most of it — and the low
    // seconds DO have room for the sparkline back
    const panel = (need: number) =>
        bar(2).map(s => (s.id === "clock" ? slot("clock", 204 + need - 2152) : s))
    const swing = [2036, 2050, 2030, 2051, 2032, 2049, 2028, 2056, 2040, 2048, 2031, 2052]
    // over, once: one sparkline, at once. Never handed back: the
    // proposal to do so is gone again a second later, every time
    eq(
        run(
            OUTPUT,
            panel,
            Array.from({ length: 240 }, (_, i) => swing[i % swing.length]),
        ),
        ["|stats×1|0"],
    )
})

test("settle: room that lasts is another matter", () => {
    const panel = (need: number) =>
        bar(2).map(s => (s.id === "clock" ? slot("clock", 204 + need - 2152) : s))
    const swing = [2050, 2036, 2051, 2035, 2049, 2037, 2056, 2040]
    // eight seconds of jitter, then the card sleeps for well over the dwell
    const needs = [...swing, ...Array.from({ length: 75 }, () => 2152 - GPU_STAT)]
    // taken at the first second, given back once the room has lasted
    const changes = run(OUTPUT, panel, needs)
    eq(changes, ["|stats×1|0", "||0"])
    // and taken again the moment the card wakes
    eq(run(OUTPUT, panel, [...needs, 2152]), ["|stats×1|0", "||0", "|stats×3|0"])
})

test("settle: sheds at once, takes back only once the same proposal has stood", () => {
    const shown: FitState = { hidden: [], compact: { stats: 1 }, overflow: 0 }
    const whole: FitState = { hidden: [], compact: {}, overflow: 0 }
    const worse: FitState = { hidden: [], compact: { stats: 2 }, overflow: 0 }
    // shedding is never delayed
    eq(settle(shown, worse, null, 0), { apply: worse, pending: null })
    // a take-back starts a dwell
    eq(settle(shown, whole, null, 1000), { apply: null, pending: { state: whole, since: 1000 } })
    // and waits the whole of it
    const waited = { state: whole, since: 1000 }
    eq(settle(shown, whole, waited, 1000 + RESTORE_DWELL_MS - 1), { apply: null, pending: waited })
    eq(settle(shown, whole, waited, 1000 + RESTORE_DWELL_MS), { apply: whole, pending: null })
    // nothing to propose at all: nothing pending
    eq(settle(shown, shown, waited, 9000), { apply: null, pending: null })
    eq(RESTORE_DWELL_MS, 60_000)
})

test("settle: a proposal that changes starts the dwell over", () => {
    const shown: FitState = { hidden: ["netstats"], compact: { stats: 2 }, overflow: 0 }
    const oneStep: FitState = { hidden: ["netstats"], compact: { stats: 1 }, overflow: 0 }
    const both: FitState = { hidden: ["netstats"], compact: {}, overflow: 0 }
    const back: FitState = { hidden: [], compact: { stats: 2 }, overflow: 0 }
    // room for one sparkline, then for the other: the clock restarts
    // with the new proposal — it is THAT room that has to last
    const first = settle(shown, oneStep, null, 0).pending
    eq(first?.since, 0)
    eq(settle(shown, both, first, 15_000), { apply: null, pending: { state: both, since: 15_000 } })
    eq(
        settle(shown, both, { state: both, since: 15_000 }, 15_000 + RESTORE_DWELL_MS - 1).apply,
        null,
    )
    eq(settle(shown, both, { state: both, since: 15_000 }, 15_000 + RESTORE_DWELL_MS).apply, both)
    // a different take-back is a different proposal too
    eq(settle(shown, back, first, 19_000).pending, { state: back, since: 19_000 })
})

test("settle: a proposal that sheds one thing and takes back another is applied at once", () => {
    const shown = fit(["netstats"], { stats: 4 })
    // a sparkline comes back AND the media controls are newly set aside:
    // content moved, and that is not a dwell's business — the panel may
    // even be over
    const mixed = fit(["netstats", "media"], { stats: 3 })
    eq(takesBack(mixed, shown), false)
    eq(settle(shown, mixed, null, 0), { apply: mixed, pending: null })
    // each of these only shows more, and each is a proposal that waits
    eq(takesBack(fit(["netstats"], { stats: 3 }), shown), true)
    eq(takesBack(fit([], { stats: 4 }), shown), true)
    eq(takesBack(fit([], { stats: 2 }), shown), true)
    eq(takesBack(shown, shown), false)
})

test("fitPanel: a step is handed back only into slack", () => {
    /** a panel `total` px wide in its full form, whose stats monitor has four steps of 38px */
    const panel = (total: number) => [
        slot("clock", 100),
        slot("windowtitle", 60),
        slot("stats", total - 160, SPARKLINE, 4),
    ]
    const oneStep: FitState = { hidden: [], compact: { stats: 1 }, overflow: 0 }
    // RESTORE_SLACK to spare: there is room to propose the step back
    // (whether it comes back is settle's decision, not this one's)
    eq(fitPanel(OUTPUT, panel(OUTPUT - RESTORE_SLACK), oneStep).compact, {})
    // one px less: it fits, but not with slack to spare
    eq(fitPanel(OUTPUT, panel(OUTPUT - RESTORE_SLACK + 1), oneStep).compact, { stats: 1 })
    // reached from the other side, sparklines shown: nothing is set
    // aside, because nothing needs to be
    eq(fitPanel(OUTPUT, panel(OUTPUT - RESTORE_SLACK + 1)).compact, {})
    eq(RESTORE_SLACK, 16)
})

test("fitPanel: the same holds for a module set aside whole", () => {
    const slots = [slot("clock", 100), slot("windowtitle", 60), slot("tray", 40)]
    const hidden: FitState = { hidden: ["windowtitle"], compact: {}, overflow: 0 }
    eq(fitPanel(216, slots, hidden).hidden, [])
    eq(fitPanel(215, slots, hidden).hidden, ["windowtitle"])
    eq(fitPanel(215, slots).hidden, [])
})

// -------------------------------------------------------- the way back

test("fitPanel: what went last comes back first — whole modules before decoration", () => {
    const slots = [slot("clock", 100), slot("netstats", 96), slot("stats", 200, 50, 2)]
    // both given up: the monitor's two steps, then the net totals
    const prev: FitState = { hidden: ["netstats"], compact: { stats: 2 }, overflow: 0 }
    // room for one of them: the whole module returns, and keeps its
    // decoration exactly where it was
    eq(shape(fitPanel(320, slots, prev)), "|stats×2|0")
    // room for neither whole: nothing comes back. The sparklines went
    // first, so no sparkline returns underneath a module still set aside
    eq(shape(fitPanel(300, slots, prev)), "netstats|stats×2|0")
    // the module back, and only then, with room left, a sparkline after it
    eq(shape(fitPanel(380, slots, prev)), "|stats×1|0")
})

test("fitPanel: a module set aside keeps its steps, and is not charged for them meanwhile", () => {
    const slots = [slot("clock", 100), slot("stats", 200, 50, 2)]
    const prev: FitState = { hidden: ["stats"], compact: { stats: 2 }, overflow: 0 }
    // it returns as compact as it left; the steps come back only with room
    eq(shape(fitPanel(240, slots, prev)), "|stats×2|0")
    eq(shape(fitPanel(280, slots, prev)), "|stats×1|0")
    eq(shape(fitPanel(400, slots, prev)), "||0")
    // still aside on an output too narrow for it: its steps cost nothing
    // and are not counted twice
    eq(shape(fitPanel(80, slots, prev)), "stats|stats×2|20")
})

test("fitPanel: a module set aside whole comes back in the least compact form that fits", () => {
    // the monitor at 200, 150 or 100px
    const slots = [slot("clock", 100), slot("stats", 200, 50, 2)]
    const aside: FitState = { hidden: ["stats"], compact: {}, overflow: 0 }
    // room for it whole, with slack to spare
    eq(shape(fitPanel(316, slots, aside)), "||0")
    // a step's worth less room: back with one sparkline still given up
    eq(shape(fitPanel(266, slots, aside)), "|stats×1|0")
    eq(shape(fitPanel(216, slots, aside)), "|stats×2|0")
    // and none at all
    eq(shape(fitPanel(215, slots, aside)), "stats||0")
})

test("fitPanel: steps a module no longer has are not kept for it", () => {
    // four sparklines set aside, and the card that owned the fourth goes
    // to sleep: three is all the monitor has. An output with no room to
    // spare for any of them, so that returning them is not what is
    // being decided here
    const prev: FitState = { hidden: [], compact: { stats: 4 }, overflow: 0 }
    eq(fitPanel(1912, bar(1), prev).compact, { stats: 3 })
    // where the card is still awake, the fourth is still its to give
    eq(fitPanel(2000, bar(2), prev).compact, { stats: 4 })
})

// -------------------------------------------------------- the fixed point

test("fitPanel: its result is a fixed point — feeding it back changes nothing", () => {
    // this is what keeps the widget side from relayouting in circles
    let seed = 7
    const next = (n: number) => (seed = (seed * 48271) % 2147483647) % n
    const names = [...SHED_ORDER, "clock", "tray", "quicksettings"]
    let checked = 0
    for (let round = 0; round < 500; round++) {
        // ids are unique per panel, as the widget side builds them
        const slots = names
            .filter(() => next(4) !== 0)
            .map((name, i) => ({
                id: `${name}#${i}`,
                keep: shedRank(name),
                width: next(300) + (next(8) === 0 ? 0 : 20),
                compactPx: next(3) === 0 ? next(150) : 0,
                compactSteps: next(5),
            }))
        const width = next(1200)
        const starts = [
            NOTHING_SET_ASIDE,
            fitPanel(width, slots),
            fitPanel(width + next(200), slots),
            fitPanel(Math.max(1, width - next(200)), slots),
        ]
        for (const prev of starts) {
            const once = fitPanel(width, slots, prev)
            eq(shape(fitPanel(width, slots, once)), shape(once))
            checked++
        }
    }
    eq(checked, 2000)
})

test("sameFit: what is shown, not how far off-screen it still ends", () => {
    const a: FitState = { hidden: ["windowtitle"], compact: { stats: 2 }, overflow: 12 }
    eq(sameFit(a, { hidden: ["windowtitle"], compact: { stats: 2 }, overflow: 40 }), true)
    eq(sameFit(a, { hidden: ["windowtitle"], compact: { stats: 1 }, overflow: 12 }), false)
    eq(sameFit(a, { hidden: ["windowtitle"], compact: {}, overflow: 12 }), false)
    eq(sameFit(a, { hidden: [], compact: { stats: 2 }, overflow: 12 }), false)
    eq(sameFit(a, NOTHING_SET_ASIDE), false)
    eq(sameFit(NOTHING_SET_ASIDE, NOTHING_SET_ASIDE), true)
})
