// Manual harness for lib/panelFit's GTK half: does the bar really stay
// on its screen, shed at once, take back only once the room has lasted,
// and sit still while its readouts jitter? Not a gate — it needs a
// compositor, which is what tests/manual/panel-fit.sh gives it (a
// headless one, so nothing shows on the desktop).
//
// The decision itself is unit-tested (tests/panelFit.test.ts). What can
// only be checked here is everything GTK is responsible for: that the
// slots are measured after the layout that produced them, that what the
// fit decides reaches the widgets and comes back as what was decided,
// that the window is never laid out wider than its output, and that the
// dwell really holds on a real frame clock.
//
// Two panels. The first is blocks with widths the script sets — a clock
// that is never set aside, a tray that is never set aside and is how the
// script moves the total, a window title, net totals, and a "stats
// monitor" with four steps of 38px — so the numbers mean what they say.
// The second mounts the REAL stats monitor, stand-in for nothing: the
// first panel's monitor is wired by this file, and a wiring mistake in
// the real one is invisible to it. (One was: its sparklines peeked at
// the step count instead of reading it, froze at zero, and every one of
// them was hidden from the moment the bar was built.)
//
// It drives itself, checks itself, and exits non-zero if anything is
// not as expected.

import app from "ags/gtk4/app"
import { Astal, Gtk, Gdk } from "ags/gtk4"
import GLib from "gi://GLib?version=2.0"
import { createRoot, createState, createComputed, type Accessor } from "gnim"
import { panelSlot, usePanelFit, type PanelSlot } from "../../src/widgets/bar/panelSlots"
import SysStats, { SPARKLINE_PX, sparklineCount } from "../../src/widgets/bar/barModules/sysStats"
import { twoDigitForm, padReadings } from "../../src/lib/sysstats"
import { RESTORE_DWELL_MS } from "../../src/lib/panelFit"

const STEP = 38
const STEPS = 4
/** U+2007, as padReadings puts before a one-digit reading */
const FIGURE = "\u2007"
const STATS_MIN = 100

const [tray, setTray] = createState(100)
const [steps, setSteps] = createState(0)
const [realSteps, setRealSteps] = createState(0)
const statsWidth = createComputed(() => STATS_MIN + (STEPS - steps()) * STEP)

/** everything but the tray, in its full form: what the script's totals are on top of */
const FIXED = 100 + 60 + 96 + STATS_MIN + STEPS * STEP

const sleep = (ms: number) =>
    new Promise<void>(resolve =>
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
            resolve()
            return GLib.SOURCE_REMOVE
        }),
    )

/** own CPU time, in ticks: a relayout loop shows up here as a busy core */
function cpuTicks(): number {
    const [ok, text] = GLib.file_get_contents("/proc/self/stat")
    if (!ok) return 0
    // the comm field can hold spaces: everything after its closing brace
    const fields = new TextDecoder()
        .decode(text)
        .replace(/^.*\) /, "")
        .split(" ")
    return Number(fields[11]) + Number(fields[12])
}

let failed = 0
function check(what: string, ok: boolean, detail = "") {
    if (ok) print(`  ok    ${what}`)
    else {
        failed++
        print(`  FAIL  ${what}${detail ? ` — ${detail}` : ""}`)
    }
}

/** a block exactly `w` px wide */
function Block({ w }: { w: number | Accessor<number> }) {
    return <box widthRequest={w} />
}

interface Mounted {
    win: Astal.Window
    slots: PanelSlot[]
    fit: ReturnType<typeof usePanelFit>
    /** the gnim root the bar was built in: torn down with it */
    root: () => void
}

/**
 * A bar: the never-set-aside clock and tray, the window title, and
 * whatever `end` puts at the end of it.
 */
function mount(end: (slot: ReturnType<typeof slotMaker>) => (JSX.Element | null)[]): Mounted {
    const slots: PanelSlot[] = []
    const slot = slotMaker(slots)
    const monitor = Gdk.Display.get_default()!.get_monitors().get_item(0) as Gdk.Monitor
    let content: Gtk.Widget | null = null
    let win!: Astal.Window
    let fit!: ReturnType<typeof usePanelFit>
    let root!: () => void
    // built in a root scope of its own. This runs after awaits, where
    // gnim has none, and nothing with a For in it — the real monitor has
    // one — will build outside one
    createRoot(dispose => {
        root = dispose
        fit = usePanelFit(slots, monitor)
        win = (
            <window
                visible
                name="panel-fit-harness"
                class="Bar"
                $={self => {
                    // the centerbox's $ ran while the child below was built
                    fit.attach(self as Gtk.Window, content!)
                }}
                namespace="panel-fit-harness"
                gdkmonitor={monitor}
                anchor={Astal.WindowAnchor.TOP | Astal.WindowAnchor.LEFT | Astal.WindowAnchor.RIGHT}
                exclusivity={Astal.Exclusivity.EXCLUSIVE}
                heightRequest={30}
            >
                <centerbox $={self => (content = self as Gtk.Widget)}>
                    <box $type="start">
                        {slot("clock", <Block w={100} />)}
                        {slot("tray", <Block w={tray} />)}
                        {slot("windowtitle", <Block w={60} />)}
                    </box>
                    <box $type="center" />
                    <box $type="end">{end(slot)}</box>
                </centerbox>
            </window>
        ) as Astal.Window
    })
    return { win, slots, fit, root }
}

function slotMaker(slots: PanelSlot[]) {
    return (name: string, node: JSX.Element | null, compact?: PanelSlot["compact"]) =>
        panelSlot(name, node, slots, compact)
}

function descend(widget: Gtk.Widget, visit: (widget: Gtk.Widget) => void) {
    for (let child = widget.get_first_child(); child; child = child.get_next_sibling()) {
        visit(child)
        descend(child, visit)
    }
}

async function main() {
    const started = Date.now()
    const cpuAt = cpuTicks()

    /** let a change land, then compare: the state, and that the window is the output */
    const look = async (
        mounted: Mounted,
        stepCount: Accessor<number>,
        output: number,
        total: number,
        fixed: number,
        what: string,
        want: string,
        settle = 1500,
    ) => {
        setTray(total - fixed)
        await sleep(settle)
        const got = `${
            mounted.slots
                .filter(s => !s.box.get_visible())
                .map(s => s.name)
                .join(",") || "-"
        }|${stepCount.peek()}`
        check(`${what} — ${want}`, got === want, `got ${got}`)
        check(
            "        the window is the output, not wider",
            mounted.win.get_allocation().width === output,
        )
    }

    // ---------------- the ladder, on blocks
    const blocks = mount(slot => [
        slot("netstats", <Block w={96} />),
        slot("stats", <Block w={statsWidth} />, {
            px: () => STEP,
            steps: () => STEPS,
            get: () => steps.peek(),
            set: setSteps,
            unit: "sparklines",
        }),
    ])
    await sleep(500)
    const output = (blocks.win.gdkmonitor as Gdk.Monitor).get_geometry().width
    print(`output ${output}px; widgets ${FIXED}px wide in their full form, plus the tray\n`)
    await look(
        blocks,
        steps,
        output,
        output - 200,
        FIXED,
        "200px of room: nothing set aside",
        "-|0",
    )
    await look(blocks, steps, output, output + 2, FIXED, "2px over: one sparkline, at once", "-|1")
    await look(blocks, steps, output, output + 39, FIXED, "39px over: two", "-|2")
    await look(blocks, steps, output, output + 77, FIXED, "77px over: three", "-|3")
    await look(
        blocks,
        steps,
        output,
        output + 115,
        FIXED,
        "115px over: all four, and nothing else",
        "-|4",
    )
    await look(
        blocks,
        steps,
        output,
        output + 153,
        FIXED,
        "153px over: the title goes",
        "windowtitle|4",
    )
    await look(
        blocks,
        steps,
        output,
        output + 230,
        FIXED,
        "230px over: the net totals go, and the title is back in their place",
        "netstats|4",
    )
    await look(
        blocks,
        steps,
        output,
        output - 300,
        FIXED,
        "300px of room: everything back, once the room has lasted",
        "-|0",
        RESTORE_DWELL_MS + 1500,
    )

    await look(blocks, steps, output, output + 3, FIXED, "3px over: one sparkline", "-|1")
    const seen = new Set<string>()
    const jitter = [4, -8, 12, -20, 6, -25, 9, -5]
    for (let second = 0; second < 40; second++) {
        setTray(output + jitter[second % jitter.length] - FIXED)
        for (let i = 0; i < 4; i++) {
            await sleep(250)
            seen.add(
                `${
                    blocks.slots
                        .filter(s => !s.box.get_visible())
                        .map(s => s.name)
                        .join(",") || "-"
                }|${steps.peek()}`,
            )
        }
    }
    check(
        "40s of readouts moving the total 37px either way: the panel does not move",
        seen.size === 1 && seen.has("-|1"),
        `saw ${[...seen].join(" ; ")}`,
    )

    setTray(output - 60 - FIXED)
    await sleep(5000)
    check(
        "room for the sparkline back: not yet, 5s in",
        steps.peek() === 1,
        `got ${steps.peek()} steps`,
    )
    await sleep(RESTORE_DWELL_MS)
    check("… and back once the room has lasted", steps.peek() === 0, `got ${steps.peek()} steps`)

    await look(
        blocks,
        steps,
        output,
        output + 400,
        FIXED,
        "400px over: the monitor itself goes",
        "windowtitle,netstats,stats|4",
    )
    // 160px over, with the title and the net totals set aside, leaves
    // 232px: room for the monitor at one step (214px), not whole (252px)
    setTray(output + 160 - FIXED)
    await sleep(5000)
    check(
        "room for the monitor back, compact: not yet, 5s in",
        steps.peek() === 4 &&
            blocks.slots.every(
                s => s.name === "clock" || s.name === "tray" || !s.box.get_visible(),
            ),
    )
    await sleep(RESTORE_DWELL_MS)
    check(
        "… and back in the least compact form that fits",
        steps.peek() === 1 && blocks.slots.find(s => s.name === "stats")!.box.get_visible(),
        `got ${steps.peek()} steps`,
    )
    blocks.fit.dispose()
    blocks.win.destroy()
    blocks.root()
    await sleep(300)

    // ---------------- the real stats monitor: does the step count reach its sparklines?
    print("\nthe real stats monitor, as the bar builds it\n")
    setTray(100)
    // The two bar rules the slots depend on, as the bar gets them
    // (bar.scss): the monitor's small type, and tabular digits. With no
    // stylesheet at all a label's first layout and its styled one are
    // the same font, and a slot measured before its label was styled
    // would look correct here and be wrong on the bar
    const type = new Gtk.CssProvider()
    type.load_from_string(
        "window.Bar .sysStats label { font-size: 0.85em; font-variant-numeric: tabular-nums; }",
    )
    const display = Gdk.Display.get_default()!
    Gtk.StyleContext.add_provider_for_display(
        display,
        type,
        Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION,
    )
    const count = sparklineCount.peek()
    const real = mount(slot => [
        slot("stats", <SysStats compact={realSteps} />, {
            px: () => SPARKLINE_PX,
            steps: () => sparklineCount.peek(),
            get: () => realSteps.peek(),
            set: setRealSteps,
            unit: "sparklines",
        }),
    ])
    await sleep(1500)
    /** the sparklines on show: the monitor's own widgets, not a stand-in's */
    const onShow = () => {
        let visible = 0
        descend(real.slots.find(s => s.name === "stats")!.box, widget => {
            if (
                widget instanceof Gtk.DrawingArea &&
                widget.has_css_class("statGraph") &&
                widget.get_visible()
            )
                visible++
        })
        return visible
    }
    /** the real monitor's full width, measured from its own widgets */
    const realFixed = () => {
        const box = real.slots.find(s => s.name === "stats")!.box
        const width = box.get_first_child()?.measure(Gtk.Orientation.HORIZONTAL, -1)[0] ?? 0
        return 160 + width + realSteps.peek() * SPARKLINE_PX
    }
    check(
        `${count} sparklines, and every one of them on show to begin with`,
        onShow() === count,
        `got ${onShow()}`,
    )

    const monitor = real.slots.find(s => s.name === "stats")!.box
    const readouts: Gtk.Label[] = []
    const readoutClasses = ["statCpu", "statRam", "statDisk", "statGpu"]
    descend(monitor, widget => {
        if (widget instanceof Gtk.Label && readoutClasses.some(c => widget.has_css_class(c)))
            readouts.push(widget)
    })
    /** the width of `text` in a label's own font: its layout's attributes carry it */
    const inFontOf = (label: Gtk.Label, text: string) => {
        const probe = label.create_pango_layout(text)
        probe.set_attributes(label.get_layout().get_attributes())
        return probe.get_pixel_size()[0]
    }
    const slot = (label: Gtk.Label) => label.measure(Gtk.Orientation.HORIZONTAL, -1)[0]
    /** what a readout says before its padding */
    const raw = (label: Gtk.Label) => label.get_label()!.replaceAll(FIGURE, "")
    const cpuLabel = readouts.find(l => l.has_css_class("statCpu"))!
    check(
        "digits are tabular in a readout's own font: 'CPU 1%' is as wide as 'CPU 8%'",
        inFontOf(cpuLabel, "CPU 1%") === inFontOf(cpuLabel, "CPU 8%"),
        `${inFontOf(cpuLabel, "CPU 1%")}px vs ${inFontOf(cpuLabel, "CPU 8%")}px`,
    )
    // THE COLUMN. A one-digit reading is shown with a figure space
    // before it (padReadings), and in this face that is a digit's width:
    // the name, the unit and the sparkline after it keep their places
    // while the digits change. A face where it is not would say so here
    const column = readouts.filter(
        l => inFontOf(l, padReadings("CPU 3%")) !== inFontOf(l, "CPU 33%"),
    )
    check(
        "a one-digit reading is as wide as a two-digit one: 'CPU ␣3%' = 'CPU 33%'",
        readouts.length >= 3 && column.length === 0,
        `${inFontOf(cpuLabel, padReadings("CPU 3%"))}px vs ${inFontOf(cpuLabel, "CPU 33%")}px`,
    )
    // the slot equals the two-digit width in the label's STYLED font —
    // one measured before the first layout would be the default font's
    // — and is no wider: the padding already fills it
    const wrong = readouts.filter(l => slot(l) !== inFontOf(l, twoDigitForm(raw(l))))
    check(
        `${readouts.length} readouts, each exactly as wide as its two-digit form and no wider`,
        readouts.length >= 3 && wrong.length === 0,
        wrong.map(l => `"${raw(l)}": ${slot(l)}px`).join("; "),
    )
    // the monitor starts on single digits ("CPU 0%"), and those fill
    // their column from its left edge — centred, the readout would slide
    // by half a digit all the same
    const single = readouts.filter(l => l.get_label()!.includes(FIGURE))
    check(
        `${single.length} readouts showing one digit, each filling its column from the left`,
        single.length > 0 &&
            single.every(l => inFontOf(l, l.get_label()!) === slot(l) && l.get_xalign() === 0),
        single.map(l => `"${raw(l)}": ${slot(l)}px, xalign ${l.get_xalign()}`).join("; "),
    )
    const realLook = async (total: number, want: number, what: string, settle = 1500) => {
        setTray(total - realFixed())
        await sleep(settle)
        const got = realSteps.peek()
        check(`${what} — ${want} given up`, got === want, `got ${got}`)
        check(
            "        … and that many gone from the screen",
            onShow() === count - want,
            `${onShow()} on show, wanted ${count - want}`,
        )
        check(
            "        the window is the output, not wider",
            real.win.get_allocation().width === output,
        )
    }
    await realLook(output + 2, 1, "2px over: one sparkline")
    await realLook(output + 39, 2, "39px over: two")
    await realLook(
        output - 300,
        0,
        "300px of room: all back, once the room has lasted",
        RESTORE_DWELL_MS + 1500,
    )

    real.fit.dispose()
    real.win.destroy()
    real.root()
    Gtk.StyleContext.remove_provider_for_display(display, type)

    const elapsed = Date.now() - started
    const cpu = (cpuTicks() - cpuAt) * 10
    check(`no relayout loop: ${cpu}ms of CPU over ${elapsed}ms`, cpu < elapsed / 5)

    print(failed === 0 ? "\nPASS" : `\nFAIL: ${failed} check(s)`)
    app.quit(failed === 0 ? 0 : 1)
}

app.start({
    instanceName: "wam-panel-fit-harness",
    requestHandler: (_argv, res) => res("harness"),
    main: () => {
        // a harness that dies quietly just idles to the runner's timeout
        // and says nothing. Say what went wrong, and fail
        main().catch(e => {
            print(`\nHARNESS ERROR: ${e}\n${e.stack ?? ""}`)
            app.quit(2)
        })
        return []
    },
})
