import { Accessor, For, createComputed, createState, onCleanup } from "gnim"
import Gtk from "gi://Gtk?version=4.0"
import Cairo from "gi://cairo"
import {
    cpu,
    cpuAlertText,
    cpuLevel,
    cpuPressure,
    ram,
    disk,
    diskLevel,
    diskSize,
    gpuHistFor,
    gpuIds,
    gpuLevelFor,
    gpuPanelTag,
    gpuPressures,
    gpus,
    formatPanelGpu,
    netDown,
    netUp,
    formatRate,
    cpuHist,
    ramHist,
    pressurePulse,
    ramLevel,
    ramSize,
    swapIn,
    swapOut,
    swapSize,
    SWAP_NOISE_BPS,
    loadAvg,
    twoDigitForm,
    padReadings,
} from "../../../lib/sysstats"
import type { PressureLevel } from "../../../lib/sysstats"
import CommandRegistry from "../../../lib/requestHandler"
import { connect, disconnect } from "../../../lib/metrics"
import { pressable } from "../../pressable"

const registry = CommandRegistry.get_default()

// Tall enough that the difference between 20% and 60% is a difference
// you can see, short enough to sit INSIDE the row of readouts rather
// than under it. The old graph was bottom-aligned against a 36px bar,
// which parked it a whole text-height below the number it belonged to.
const GRAPH_HEIGHT = 14
// px of plot per sample, plus the margin the "now" dot needs to sit on
// the newest sample without painting half of itself past the edge
const SAMPLE_WIDTH = 2
const HEAD_MARGIN = 2

// Fixed slot for the live rate readout, in characters. The sysStats
// group is left-anchored on the bar, so every change of this label's
// width shoves the modules to its right (tray, QSettings, …) sideways;
// a width that adapts to traffic therefore keeps "moving the bar"
// whenever a burst exceeds the recent maximum. Reserving a constant
// width instead makes the whole right side of the bar static — the
// price is the empty space inside the slot when the rate is low, which
// is why this is sized to the widest PLAUSIBLE string rather than the
// theoretical one: "↓99.9 MB/s" per direction (~800 Mbit/s both ways;
// larger bursts make the label overflow and shift once, they don't
// clip). The arrows count wider than a digit, so the slot carries a
// little slack beyond its string.
const NET_RATE_CHARS = 21

// Alpha the area fill carries at the top of the widget, fading to
// nothing at the floor. A flat wash reads as one grey block at 12px
// tall; the gradient is what lets a peak look like a peak.
const AREA_TOP = 0.45
const AREA_BOTTOM = 0.04
// the same fill on the pulse's ON beat — the throb is a brightness
// change, not an opacity animation, because a DrawingArea paints from
// its draw func and CSS animations don't run in this shell
const BEAT_TOP = 0.9

function Graph({
    hist,
    className,
    slots,
    level,
    height = GRAPH_HEIGHT,
    hexpand = true,
    shown,
}: {
    hist: Accessor<{ v: number }[]>
    className: string
    /** false while the panel shows the monitor in its compact form */
    shown?: Accessor<boolean>
    /** samples the plot is sized for, filled from the right */
    slots: number
    /** recolors at warn, and also pulses at critical; omitted for the
     *  stats where being pegged is merely slow, never fatal */
    level?: Accessor<PressureLevel>
    height?: number
    hexpand?: boolean
}) {
    // A single DrawingArea replaces one <box> child per sample (up to 64
    // per stat), each tick rebuilding the lot. The colour comes from the
    // widget's CSS `color` (.statCpu/.statRam/.statGpu, overridden by
    // .warn/.critical), so the whole palette stays in the theme.
    return (
        <Gtk.DrawingArea
            visible={shown ?? ALWAYS}
            cssClasses={
                level
                    ? level.as(l => ["statGraph", className, ...(l !== "" ? [l] : [])])
                    : ["statGraph", className]
            }
            valign={Gtk.Align.CENTER}
            halign={Gtk.Align.END}
            hexpand={hexpand}
            $={self => {
                self.set_content_height(height)
                // fixed, not sized to the samples in hand: a width that
                // grew as history filled shoved every widget to its
                // right sideways once a second for the first 16s of
                // every session
                self.set_content_width(slots * SAMPLE_WIDTH + HEAD_MARGIN)
                self.set_draw_func((_da: Gtk.DrawingArea, cr: any, w: number, h: number) => {
                    const samples = hist.peek()
                    const n = samples.length
                    if (n === 0) return
                    const c = self.get_color()
                    const beat = level?.peek() === "critical" && pressurePulse.peek()

                    // the newest sample owns the right edge and history
                    // runs backwards from it, so a half-full buffer
                    // fills in from the right instead of stretching a
                    // handful of points across the whole plot
                    const right = w - HEAD_MARGIN
                    const step = slots > 1 ? right / (slots - 1) : 0
                    const x = (i: number) => right - (n - 1 - i) * step
                    // half a pixel of headroom at each end: a 1px stroke
                    // centred on the edge paints half of itself outside
                    const top = 1
                    const floor = h - 0.5
                    const y = (v: number) =>
                        floor - (Math.min(100, Math.max(0, v)) / 100) * (floor - top)

                    const trace = () => {
                        cr.moveTo(x(0), y(samples[0].v))
                        for (let i = 1; i < n; i++) cr.lineTo(x(i), y(samples[i].v))
                    }

                    // a floor hairline, so an idle stat still reads as a
                    // graph sitting at zero rather than as empty space
                    cr.setSourceRGBA(c.red, c.green, c.blue, c.alpha * 0.18)
                    cr.rectangle(0, h - 1, w, 1)
                    cr.fill()

                    const grad = new Cairo.LinearGradient(0, top, 0, h)
                    grad.addColorStopRGBA(
                        0,
                        c.red,
                        c.green,
                        c.blue,
                        c.alpha * (beat ? BEAT_TOP : AREA_TOP),
                    )
                    grad.addColorStopRGBA(1, c.red, c.green, c.blue, c.alpha * AREA_BOTTOM)
                    cr.setSource(grad)
                    trace()
                    cr.lineTo(x(n - 1), h)
                    cr.lineTo(x(0), h)
                    cr.closePath()
                    cr.fill()

                    cr.setSourceRGBA(c.red, c.green, c.blue, c.alpha)
                    cr.setLineWidth(beat ? 1.6 : 1)
                    cr.setLineJoin(Cairo.LineJoin.ROUND)
                    cr.setLineCap(Cairo.LineCap.ROUND)
                    trace()
                    cr.stroke()

                    // "now": the one point on a graph of history that is
                    // the number in the label beside it
                    cr.arc(x(n - 1), y(samples[n - 1].v), beat ? 2 : 1.4, 0, 2 * Math.PI)
                    cr.fill()
                })
                const redraw = () => self.queue_draw()
                // the level and the beat are read at DRAW time, so both
                // have to ask for a frame themselves — a css class flip
                // restyles the widget but does not repaint its content
                const unsubs = [hist.subscribe(redraw), pressurePulse.subscribe(redraw)]
                if (level) unsubs.push(level.subscribe(redraw))
                onCleanup(() => unsubs.forEach(u => u()))
                redraw()
            }}
        />
    )
}

// resource utilization monitor on the panel: per-stat percentage plus a
// mini sparkline (last 16 samples); quick settings has the detailed view
const BARS = 16
const short = (hist: Accessor<{ v: number }[]>) => hist.as(h => h.slice(-BARS))

// The gap between a stat's readout and its sparkline
const STAT_GAP = 4

// One sparkline and the gap in front of it: what ONE STEP of the
// panel's compact form takes off. A panel that is wider than its output
// gives these up before anything else — the numbers carry the
// information, a sparkline only the trend of the last sixteen seconds —
// one at a time, so that a panel 2px over loses one and keeps the other
// three. lib/panelFit needs the price of a step without hiding anything
// to measure it.
export const SPARKLINE_PX = BARS * SAMPLE_WIDTH + HEAD_MARGIN + STAT_GAP

/** how many steps the compact form has: CPU, RAM, and one per card */
export const sparklineCount = createComputed(() => 2 + gpuIds().length)

/**
 * The order the compact form gives them up in: the cards first, the
 * last-listed first, then RAM, then CPU. A card that leaves takes its
 * sparkline out of the order without shifting the others: a step count
 * of N always means "the first N of this list".
 */
const dropOrder = createComputed(() => [
    ...gpuIds()
        .map(id => `gpu:${id}`)
        .reverse(),
    "ram",
    "cpu",
])

// the sparklines of a monitor that was given no compact form (a panel
// that always fits): simply always there
const ALWAYS: Accessor<boolean> = createState(true)[0]

/**
 * A readout's slot: its minimum width — the wider of the text it shows
 * and of its two-digit form (twoDigitForm) — measured in its own font,
 * because GTK's own character-count estimate is 10–20px generous on a
 * string like "NV 0% 42.93°C", and this bar has no such room to spare.
 *
 * What it shows is the padded readout (padReadings), already as wide as
 * its two-digit form wherever a figure space is its digit's width; the
 * floor is what holds the width in a face where it is not.
 *
 * Measured on map, not when the label is built: at `$` time it has no
 * parent, and its stylesheet style is not computed before its first
 * layout — a slot measured there would be sized for the default font,
 * not the bar's small one. That costs one relayout after the first
 * frame. Each change of the label's text measures again (a few tens of
 * microseconds; a card's tag going "GPU" → "AMD", or a temperature
 * gaining a decimal, is a different widest text), which is also how a
 * reloaded stylesheet with another font finds the slots. What cannot
 * be used: `css-changed` is a class vfunc in GTK 4, not a signal.
 *
 * `raw` is the readout before its padding: the two-digit form is taken
 * from it, not from the padded text on the label.
 */
function pinReadout(self: Gtk.Label, raw: Accessor<string>) {
    const width = (text: string) => {
        const probe = self.create_pango_layout(text)
        // the label's own layout attributes carry the bar's tabular
        // digits — GTK applies font-variant-numeric to a label's LAYOUT,
        // not to its widget, so a layout made without them is measured
        // in proportional figures, a few pixels narrow
        probe.set_attributes(self.get_layout().get_attributes())
        return probe.get_pixel_size()[0]
    }
    const pin = () => {
        // -1: the height is not this slot's business
        self.set_size_request(
            Math.max(width(self.get_label()), width(twoDigitForm(raw.peek()))),
            -1,
        )
    }
    const handlers = [connect(self, "map", pin), connect(self, "notify::label", pin)]
    onCleanup(() => handlers.forEach(id => disconnect(self, id)))
}

// One stat: its readout and its own sparkline, in a box of their own.
// The panel's 8px rhythm alone left every graph equidistant from the
// label before it and the label after it, so each sparkline read as
// belonging to the NEXT stat — the tighter inner gap is what pairs them.
// `hist` omitted = readout only (storage: a 32-second window of a
// number that moves by the hour draws a flat line that says nothing
// the number itself hasn't), while the level still colours and flashes.
function Stat({
    name,
    label,
    hist,
    level,
    sparklines,
}: {
    name: string
    label: Accessor<string>
    hist?: Accessor<{ v: number }[]>
    level?: Accessor<PressureLevel>
    sparklines?: Accessor<boolean>
}) {
    const classes = level ? level.as(l => [name, ...(l !== "" ? [l] : [])]) : [name]
    // shown in a column two digits wide: a one-digit reading is padded
    // (padReadings) and the label starts at its left edge — a Gtk.Label
    // centres by default, which would slide the whole readout by half a
    // digit instead — so the name, the unit and the sparkline after it
    // each keep their place while the digits change
    const shown = label.as(padReadings)
    // The block behind the whole stat, flipped on the shared heartbeat.
    // It inverts readout AND sparkline together, so what flashes is one
    // object rather than two things blinking near each other.
    //
    // Imperative, not a computed. On gnim 1.8 a computed here went
    // stale: its array-form dep cache keyed on falsy checks, and with
    // both deps starting falsy ("" and false) this stayed on
    // ["statGroup"] forever when the level went critical LATE — the
    // only way it ever goes critical on a real machine. gnim 1.9
    // tracks by call and fixed that class of bug; the imperative form
    // stays because the heartbeat read is explicit here anyway.
    const [group, setGroup] = createState<string[]>(["statGroup"])
    if (level) {
        // tracked as a boolean so a beat that changes nothing does not
        // hand GTK a fresh array to diff twice a second
        let lit = false
        const sync = () => {
            const next = level.peek() === "critical" && pressurePulse.peek()
            if (next === lit) return
            lit = next
            setGroup(next ? ["statGroup", "statAlarm"] : ["statGroup"])
        }
        const unsubs = [level.subscribe(sync), pressurePulse.subscribe(sync)]
        onCleanup(() => unsubs.forEach(u => u()))
        sync()
    }
    return (
        <box cssClasses={group} spacing={STAT_GAP}>
            <label
                cssClasses={classes}
                label={shown}
                xalign={0}
                $={self => pinReadout(self, label)}
            />
            {hist && (
                <Graph
                    hist={short(hist)}
                    className={name}
                    slots={BARS}
                    level={level}
                    height={GRAPH_HEIGHT}
                    hexpand={false}
                    shown={sparklines}
                />
            )}
        </box>
    )
}

/**
 * `compact` is the panel's pressure valve: how many sparklines it has
 * given up, while the readouts stay (lib/panelFit decides how many).
 * Omitted everywhere else.
 */
export default function SysStats({ compact }: { compact?: Accessor<number> }) {
    // this sparkline is on until the compact form reaches it: the first
    // `compact` of dropOrder are the ones given up. The count is READ,
    // not peeked — a computed only follows what it calls — and the test
    // is "has it NOT been reached", which is easy to get upside down:
    // the manual harness mounts this very widget to check both
    const sparkline = (key: string): Accessor<boolean> =>
        compact ? createComputed(() => dropOrder().indexOf(key) >= compact()) : ALWAYS
    // republished only when a card appears, vanishes or is renamed, so
    // the For does not tear the stats down and rebuild them once a
    // second the way the old <With value={gpu}> did
    const gpuTags = gpuIds.as(l =>
        l.map((g, i) => ({
            id: g.id,
            tag: gpuPanelTag(
                l.map(x => x.id),
                i,
            ),
        })),
    )

    const tip = () => {
        const [rUsed, rTotal] = ramSize.peek()
        const [dUsed, dTotal] = diskSize.peek()
        const lines = [
            `CPU ${cpu.peek()}%   load ${loadAvg.peek().toFixed(2)}`,
            `RAM ${ram.peek()}%   ${rUsed}/${rTotal} GB`,
        ]
        // swap activity, a line that exists only for the duration of
        // the churn: the fill percentage rides along since this is the
        // one moment it is interesting — at rest the pane's RAM tile
        // carries it. Gated on the noise floor, not > 0, so a single
        // stray page cannot flash a line into the tooltip for a tick
        if (swapIn.peek() + swapOut.peek() > SWAP_NOISE_BPS) {
            const [sw, swTotal] = swapSize.peek()
            const fill = swTotal > 0 ? `${Math.round((sw / swTotal) * 100)}%   ` : ""
            lines.push(
                `SWAP ${fill}in ${formatRate(swapIn.peek())} · out ${formatRate(swapOut.peek())}`,
            )
        }
        lines.push(`DISK ${disk.peek()}%   ${dUsed}/${dTotal} GB`)
        const cards = gpus.peek()
        const ids = cards.map(g => g.id)
        for (const [i, g] of cards.entries())
            lines.push(
                `${formatPanelGpu(gpuPanelTag(ids, i), g.busy, g.temp)}` +
                    `   ${g.vram[0]}/${g.vram[1]} MiB`,
            )
        lines.push(`↓ ${formatRate(netDown.peek())}   ↑ ${formatRate(netUp.peek())}`)
        // what the recolored sparkline is trying to say, spelled out —
        // a colour alone cannot say WHICH pool is nearly gone
        const alerts: string[] = []
        // CPU is the one stat lit by two different things — a deep run
        // queue, or simply no headroom left — and the readout beside it
        // can only speak to the second. The line says WHICH, since
        // "stalled 3% of the last minute" under a pegged machine reads
        // as the panel contradicting itself
        if (cpuLevel.peek() !== "") alerts.push(cpuAlertText(cpuLevel.peek(), cpuPressure.peek()))
        if (ramLevel.peek() !== "")
            alerts.push(
                ramLevel.peek() === "critical" ? "Severe memory pressure" : "High memory pressure",
            )
        if (diskLevel.peek() !== "")
            alerts.push(
                diskLevel.peek() === "critical" ? "Storage nearly full" : "Storage running low",
            )
        // one alert per saturated card, NAMED once there is a second
        // card to confuse it with — the panel used to flash a single
        // block and then quote the other card's healthy figures at you
        for (const pg of gpuPressures.peek())
            alerts.push(
                `${pg.level === "critical" ? "Severe" : "High"} GPU memory pressure` +
                    (ids.length > 1 ? ` — ${pg.name}` : ""),
            )
        if (alerts.length > 0) lines.push("", ...alerts.map(a => `⚠ ${a}`))
        lines.push("", "Click for Power Mode")
        return lines.join("\n")
    }

    return (
        <box
            cssClasses={["sysStats"]}
            spacing={8}
            // ramSize ticks with the poll, so the tooltip is rebuilt on
            // the same beat as everything it quotes; the levels are
            // folded in there rather than into a second binding
            tooltipText={ramSize.as(tip)}
        >
            {/* the sparklines say something is wrong; the pane says what
            to do about it. One click, straight there — the warnings, the
            per-card pages and the profile switch all live in it */}
            <Gtk.GestureClick
                button={1}
                {...pressable(() => {
                    registry.execute(["qsPane", "powerprofiles"], true)
                })}
            />
            <Stat
                name="statCpu"
                label={cpu.as(v => `CPU ${v}%`)}
                hist={cpuHist}
                level={cpuLevel}
                sparklines={sparkline("cpu")}
            />
            <Stat
                name="statRam"
                label={ram.as(v => `RAM ${v}%`)}
                hist={ramHist}
                level={ramLevel}
                sparklines={sparkline("ram")}
            />
            {/* root-fs fill, beside RAM on purpose: it is the tank swap
            grows into, and a full one is memory pressure's emergency
            arriving by another door. No sparkline — see Stat */}
            <Stat name="statDisk" label={disk.as(v => `DISK ${v}%`)} level={diskLevel} />
            {/* ONE STAT PER CARD. A single slot following the discrete
            card meant a saturated iGPU flashed its red block over the
            dGPU's healthy numbers, and the iGPU had no readout at all.
            The wrapper box holds the slot in place — the cards arrive a
            moment after the bar is built, and a child added late lands
            at the END of the parent (AGENTS.md), i.e. to the RIGHT of
            the network readout — and hides itself so the 8px gap does
            not open up on a machine with no GPU to report */}
            <box spacing={8} visible={gpuIds.as(l => l.length > 0)}>
                <For each={gpuTags}>
                    {({ id, tag }) => (
                        <Stat
                            name="statGpu"
                            label={gpus.as(l => {
                                const g = l.find(c => c.id === id)
                                return g ? formatPanelGpu(tag, g.busy, g.temp) : tag
                            })}
                            hist={gpuHistFor(id)}
                            level={gpuLevelFor(id)}
                            sparklines={sparkline(`gpu:${id}`)}
                        />
                    )}
                </For>
            </box>
            {/* no sparkline: the three above plot against a fixed
            0-100 axis, and a rate has no such ceiling — it would need
            an autoscale, and an autoscaled graph of an idle link draws
            the same shape as a saturated one. The rate reads fine as a
            number, pinned to a fixed widthChars slot so its swings
            can't shove the modules to the right (see NET_RATE_CHARS) */}
            <label
                cssClasses={["statNet"]}
                widthChars={NET_RATE_CHARS}
                xalign={1}
                label={createComputed(() => {
                    const d = netDown()
                    const u = netUp()
                    return `↓${formatRate(d)} ↑${formatRate(u)}`
                })}
            />
        </box>
    )
}
