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
// A panel of blocks with widths the script sets — a clock that is never
// set aside, a tray that is never set aside and is how the script moves
// the total, a window title, net totals, and a "stats monitor" with four
// steps of 38px — so the numbers mean what they say. It drives itself,
// checks itself, and exits non-zero if anything is not as expected.

import app from "ags/gtk4/app"
import { Astal, Gtk, Gdk } from "ags/gtk4"
import GLib from "gi://GLib?version=2.0"
import { createState, createComputed, type Accessor } from "gnim"
import { panelSlot, usePanelFit, type PanelSlot } from "../../src/widgets/bar/panelSlots"
import { RESTORE_DWELL_MS } from "../../src/lib/panelFit"

const STEP = 38
const STEPS = 4
const STATS_MIN = 100

const [tray, setTray] = createState(100)
const [steps, setSteps] = createState(0)
const statsWidth = createComputed(() => STATS_MIN + (STEPS - steps()) * STEP)

/** everything but the tray, in its full form: what the script's totals are on top of */
const FIXED = 100 + 60 + 96 + STATS_MIN + STEPS * STEP

const slots: PanelSlot[] = []
let panel: Astal.Window
let content: Gtk.Widget | null = null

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

function Panel() {
    const monitor = Gdk.Display.get_default()!.get_monitors().get_item(0) as Gdk.Monitor
    const slot = (name: string, node: JSX.Element | null, compact?: PanelSlot["compact"]) =>
        panelSlot(name, node, slots, compact)
    const fit = usePanelFit(slots, monitor)
    return (
        <window
            visible
            name="panel-fit-harness"
            $={self => {
                panel = self as Astal.Window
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
                <box $type="end">
                    {slot("netstats", <Block w={96} />)}
                    {slot("stats", <Block w={statsWidth} />, {
                        px: () => STEP,
                        steps: () => STEPS,
                        get: () => steps.peek(),
                        set: setSteps,
                        unit: "sparklines",
                    })}
                </box>
            </centerbox>
        </window>
    ) as Astal.Window
}

const harness = Panel()

async function main() {
    await sleep(500)
    const output = (panel.gdkmonitor as Gdk.Monitor | null)?.get_geometry().width ?? 0
    /** make the panel's full form `total` px wide */
    const need = (total: number) => setTray(total - FIXED)
    /** what is set aside: "-|2" is nothing whole and two steps */
    const shown = () =>
        `${
            slots
                .filter(s => !s.box.get_visible())
                .map(s => s.name)
                .join(",") || "-"
        }|${steps.peek()}`
    const started = Date.now()
    const cpuAt = cpuTicks()

    /** move the total, let it land, and compare: one line per expectation */
    const at = async (total: number, want: string, what: string, settle = 1500) => {
        need(total)
        await sleep(settle)
        check(`${what} — ${want}`, shown() === want, `got ${shown()}`)
        check(
            "        the window is the output, not wider",
            panel.get_allocation().width === output,
        )
    }

    print(`output ${output}px; widgets ${FIXED}px wide in their full form, plus the tray\n`)
    await at(output - 200, "-|0", "200px of room: nothing set aside")
    await at(output + 2, "-|1", "2px over: one sparkline, at once")
    await at(output + 39, "-|2", "39px over: two")
    await at(output + 77, "-|3", "77px over: three")
    await at(output + 115, "-|4", "115px over: all four, and nothing else")
    await at(output + 153, "windowtitle|4", "153px over: the title goes")
    await at(
        output + 230,
        "netstats|4",
        "230px over: the net totals go, and the title is back in their place",
    )
    await at(
        output - 300,
        "-|0",
        "300px of room: everything back, once the room has lasted",
        RESTORE_DWELL_MS + 1500,
    )

    await at(output + 3, "-|1", "3px over: one sparkline")
    const seen = new Set<string>()
    const jitter = [4, -8, 12, -20, 6, -25, 9, -5]
    for (let second = 0; second < 40; second++) {
        need(output + jitter[second % jitter.length])
        for (let i = 0; i < 4; i++) {
            await sleep(250)
            seen.add(shown())
        }
    }
    check(
        "40s of readouts moving the total 37px either way: the panel does not move",
        seen.size === 1 && seen.has("-|1"),
        `saw ${[...seen].join(" ; ")}`,
    )

    need(output - 60)
    await sleep(5000)
    check("room for the sparkline back: not yet, 5s in", shown() === "-|1", `got ${shown()}`)
    await sleep(RESTORE_DWELL_MS)
    check("… and back once the room has lasted", shown() === "-|0", `got ${shown()}`)

    await at(output + 400, "windowtitle,netstats,stats|4", "400px over: the monitor itself goes")
    // 160px over, with the title and the net totals set aside, leaves
    // 232px: room for the monitor at one step (214px), not whole (252px)
    need(output + 160)
    await sleep(5000)
    check(
        "room for the monitor back, compact: not yet, 5s in",
        shown() === "windowtitle,netstats,stats|4",
        `got ${shown()}`,
    )
    await sleep(RESTORE_DWELL_MS)
    check(
        "… and back in the least compact form that fits",
        shown() === "windowtitle,netstats|1",
        `got ${shown()}`,
    )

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
        void main()
        return [harness]
    },
})
