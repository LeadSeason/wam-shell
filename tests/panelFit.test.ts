import { test, eq } from "./framework"
import {
    fitPanel,
    shedRank,
    sameFit,
    SHED_ORDER,
    NOTHING_SET_ASIDE,
    RESTORE_SLACK,
    type FitSlot,
    type FitState,
} from "../src/lib/panelFit"

// The panel these numbers come from is real: a 2048px output carrying
// the panel that shipped this module. Left: workspaces, window title.
// Centre: clock, harvest, prayer pill, usage pill. Right: stats, tray,
// quick settings, language, bell. Margins are folded into each module.

const OUTPUT = 2048

const slot = (id: string, width: number, compactPx = 0): FitSlot => ({
    id,
    keep: shedRank(id),
    width,
    compactPx,
})

/** one sparkline plus the gap in front of it (sysStats.tsx) */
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
        slot("stats", 461 + gpus * GPU_STAT, (2 + gpus) * SPARKLINE),
        slot("tray", 142),
        slot("quicksettings", 185),
        slot("language", 25),
        slot("notifications", 72),
        ...(timer ? [slot("sleeptimer", 85)] : []),
    ]
}

const shape = (s: FitState) => `${s.hidden.join(" ")}|${s.compact.join(" ")}|${s.overflow}`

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

test("fitPanel: the second GPU waking up costs the sparklines, nothing else", () => {
    // 2152px of modules for a 2048px output: the four sparklines go
    // (152px), the numbers stay, and the bell keeps its place on screen
    eq(shape(fitPanel(OUTPUT, bar(2))), "|stats|0")
})

test("fitPanel: a sleep timer on top of that sets the title aside too", () => {
    // 33px short even without the sparklines: the window title, first
    // in SHED_ORDER, goes first — and then, 2px short of that, the
    // whole stats monitor, which outranks it
    eq(shape(fitPanel(OUTPUT, bar(2, true))), "windowtitle stats|stats|0")
})

test("fitPanel: never-set-aside modules are kept and the remainder is reported", () => {
    // a 1000px output cannot hold the clock, the tray and quick
    // settings whatever is set aside: everything optional goes, and
    // `overflow` says how far off-screen the bar still ends
    const state = fitPanel(1000, bar(2, true))
    eq(state.hidden, ["windowtitle", "stats", "prayertimes", "harvest", "ai_usage"])
    eq(state.compact, ["stats"])
    eq(state.overflow, 379 + 204 + 142 + 185 + 25 + 72 + 85 - 1000)
})

test("fitPanel: a module hiding itself asks for no room and is never set aside", () => {
    // net totals with nothing to report is a 0px slot: it must not
    // turn up in the result just because the panel is too wide
    const state = fitPanel(1000, [...bar(2), slot("netstats", 0)])
    eq(state.hidden.includes("netstats"), false)
    eq(state.compact.includes("netstats"), false)
})

// -------------------------------------------------- decoration vs whole

test("fitPanel: decoration is given up across the panel before any whole module", () => {
    // stats outranks the title, so a choice between the two keeps the
    // stats monitor — but its sparklines go before the title does
    const slots = [slot("clock", 100), slot("stats", 300, 120), slot("windowtitle", 60)]
    // 460px: the sparklines more than cover it
    eq(shape(fitPanel(400, slots)), "|stats|0")
    // 340px without the sparklines is 40px too wide for 300: only now
    // does the title go
    eq(shape(fitPanel(300, slots)), "windowtitle|stats|0")
    // and the title is cheaper than the whole stats monitor
    eq(shape(fitPanel(200, slots)), "windowtitle stats|stats|0")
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
    })
    const slots = [slot("clock", 100), title("title#0", 60), title("title#1", 40)]
    // 190: one title has to go and it is the first one listed
    eq(fitPanel(190, slots).hidden, ["title#0"])
    eq(fitPanel(145, slots).hidden, ["title#0"])
    eq(fitPanel(139, slots).hidden, ["title#0", "title#1"])
})

test("fitPanel: only as much is compacted as the shortfall needs", () => {
    // two modules with a compact form: the less important one gives its
    // decoration and that is enough
    const slots = [slot("clock", 100), slot("stats", 100, 50), slot("media", 100, 50)]
    eq(shape(fitPanel(280, slots)), "|media|0")
    eq(shape(fitPanel(240, slots)), "|media stats|0")
})

// ----------------------------------------------------------- hysteresis

test("fitPanel: a compacted module returns only into slack", () => {
    /** a panel `total` px wide whose stats monitor can give up 100px */
    const panel = (total: number) => [
        slot("clock", 100),
        slot("stats", total - 160, 100),
        slot("windowtitle", 60),
    ]
    const compact: FitState = { hidden: [], compact: ["stats"], overflow: 0 }
    // 2040: exactly RESTORE_SLACK to spare — it returns
    eq(fitPanel(OUTPUT, panel(OUTPUT - RESTORE_SLACK), compact).compact, [])
    // 2041: it still fits, but a sparkline that came back here would go
    // again the next time a digit came out a pixel wide
    eq(fitPanel(OUTPUT, panel(OUTPUT - RESTORE_SLACK + 1), compact).compact, ["stats"])
    // the same panel reached from the other side, sparklines shown:
    // nothing is set aside, because nothing needs to be
    eq(fitPanel(OUTPUT, panel(OUTPUT - RESTORE_SLACK + 1)).compact, [])
})

test("fitPanel: the same holds for a module set aside whole", () => {
    const slots = [slot("clock", 100), slot("windowtitle", 60), slot("tray", 40)]
    const hidden: FitState = { hidden: ["windowtitle"], compact: [], overflow: 0 }
    eq(fitPanel(208, slots, hidden).hidden, [])
    eq(fitPanel(207, slots, hidden).hidden, ["windowtitle"])
    eq(fitPanel(207, slots).hidden, [])
})

// -------------------------------------------------------- the fixed point

test("fitPanel: its result is a fixed point — feeding it back changes nothing", () => {
    // this is what keeps the widget side from relayouting in circles
    let seed = 7
    const next = (n: number) => (seed = (seed * 48271) % 2147483647) % n
    const names = [...SHED_ORDER, "clock", "tray", "quicksettings"]
    let checked = 0
    for (let round = 0; round < 400; round++) {
        // ids are unique per panel, as the widget side builds them
        const slots = names
            .filter(() => next(4) !== 0)
            .map((name, i) => ({
                id: `${name}#${i}`,
                keep: shedRank(name),
                width: next(300) + (next(8) === 0 ? 0 : 20),
                compactPx: next(3) === 0 ? next(150) : 0,
            }))
        const width = next(1200)
        const starts = [
            NOTHING_SET_ASIDE,
            fitPanel(width, slots),
            fitPanel(width + next(80), slots),
        ]
        for (const prev of starts) {
            const once = fitPanel(width, slots, prev)
            eq(shape(fitPanel(width, slots, once)), shape(once))
            checked++
        }
    }
    eq(checked, 1200)
})

test("sameFit: what is shown, not how far off-screen it still ends", () => {
    const a: FitState = { hidden: ["windowtitle"], compact: ["stats"], overflow: 12 }
    eq(sameFit(a, { hidden: ["windowtitle"], compact: ["stats"], overflow: 40 }), true)
    eq(sameFit(a, { hidden: ["windowtitle"], compact: [], overflow: 12 }), false)
    eq(sameFit(a, { hidden: [], compact: ["stats"], overflow: 12 }), false)
    eq(sameFit(a, NOTHING_SET_ASIDE), false)
    eq(sameFit(NOTHING_SET_ASIDE, NOTHING_SET_ASIDE), true)
})
