import { Gtk } from "ags/gtk4"
import Pango from "gi://Pango?version=1.0"
import { Accessor, createComputed } from "gnim"
import Config from "../../config"
import { dashboard } from "../../lib/aiUsage"
import { openUrl } from "../../lib/providerCore"
import { detailHead, windowView } from "../../lib/aiUsage/view"
import type { AccountUsage } from "../../lib/aiUsage/types"

// The pane's account block: everything the tracker knows about one
// account — the heading (who, on what plan, how fresh), one row per
// window with used, left, counts and both reset times, and whatever is
// wrong with it. This is the "all the details" tier: the pill shows a
// letter and a number, the popover and the card show the window that
// binds; only here does a paused 5-hour window get its own row.

// Fixed slots rather than a For, the prayer-times popover's reasoning: a
// For removes and re-appends every row on each emission, and this list
// re-emits on every poll. Slots keep their widgets and only swap text.
// No shipped account reports more than three windows; the cap is what a
// slot list needs, not a statement about vendors.
const MAX_WINDOWS = 8

type Row = NonNullable<ReturnType<typeof windowView>>

function WindowRow({
    usage,
    now,
    index,
}: {
    usage: Accessor<AccountUsage>
    now: Accessor<number>
    index: number
}) {
    const view = createComputed(() => {
        const a = usage()
        const w = a.windows[index]
        return w
            ? windowView(
                  w,
                  a,
                  now() * 1000,
                  Config.aiUsage.warnPercent,
                  Config.aiUsage.criticalPercent,
              )
            : null
    })
    const text = (pick: (v: Row) => string) => view.as(v => (v ? pick(v) : ""))
    return (
        <box
            visible={view.as(v => v !== null)}
            orientation={Gtk.Orientation.VERTICAL}
            spacing={3}
            hexpand
            cssClasses={view.as(v => ["aiUsageRow", ...(v ? [v.tone] : [])])}
        >
            <box spacing={8}>
                <label
                    cssClasses={["aiUsageWindowLabel"]}
                    xalign={0}
                    hexpand
                    label={text(v => v.label)}
                />
                <label cssClasses={["aiUsageWindowUsage"]} label={text(v => v.usage)} />
            </box>
            {/* what is LEFT, full width: a full bar is good news */}
            <Gtk.LevelBar
                hexpand
                valign={Gtk.Align.CENTER}
                cssClasses={view.as(v => ["aiUsageMeter", ...(v ? [v.tone] : [])])}
                mode={Gtk.LevelBarMode.CONTINUOUS}
                minValue={0}
                maxValue={1}
                value={view.as(v => v?.fill ?? 0)}
            />
            <box spacing={8}>
                <label
                    cssClasses={["aiUsageWindowCounts"]}
                    xalign={0}
                    hexpand
                    label={text(v => v.counts)}
                />
                <label cssClasses={["aiUsageWindowReset"]} label={text(v => v.reset)} />
            </box>
            {/* "limit reached", or "paused — weekly limit in effect" */}
            <label
                visible={view.as(v => v !== null && v.note !== "")}
                cssClasses={["aiUsageWindowNote"]}
                xalign={0}
                label={text(v => v.note)}
            />
        </box>
    )
}

const wrap = (maxWidthChars: number) => ({
    wrap: true,
    wrapMode: Pango.WrapMode.WORD_CHAR,
    maxWidthChars,
})

/**
 * One account. `now` is relTime's shared clock, held by the pane while
 * it is on screen, so the countdowns move without a rebuild.
 */
export function AccountDetails({
    usage,
    now,
}: {
    usage: Accessor<AccountUsage>
    now: Accessor<number>
}) {
    const head = createComputed(() => detailHead(usage(), now() * 1000, Config.aiUsage.pollMinutes))
    const problem = createComputed(() => usage().problem)
    const link = createComputed(() => dashboard(usage().id) ?? "")
    return (
        <box
            orientation={Gtk.Orientation.VERTICAL}
            spacing={6}
            hexpand
            cssClasses={["aiUsageAccount"]}
        >
            <box spacing={8}>
                <box spacing={6} hexpand>
                    <label cssClasses={["aiUsageName"]} xalign={0} label={head.as(h => h.name)} />
                    <label
                        visible={head.as(h => h.plan !== null)}
                        cssClasses={["aiUsagePlan"]}
                        label={head.as(h => h.plan ?? "")}
                    />
                </box>
                <label
                    valign={Gtk.Align.CENTER}
                    cssClasses={head.as(h => ["aiUsageUpdated", ...(h.stale ? ["stale"] : [])])}
                    label={head.as(h => h.updated)}
                />
                <button
                    visible={link.as(l => l !== "")}
                    onClicked={() => {
                        const url = link.peek()
                        if (url) openUrl(url, "AI usage")
                    }}
                    tooltipText="Open the provider's usage page"
                >
                    <image iconName="external-link-symbolic" />
                </button>
            </box>
            <box
                orientation={Gtk.Orientation.VERTICAL}
                spacing={6}
                hexpand
                cssClasses={["aiUsageRows"]}
            >
                {Array.from({ length: MAX_WINDOWS }, (_, i) => (
                    <WindowRow usage={usage} now={now} index={i} />
                ))}
            </box>
            <box
                visible={problem.as(p => p !== null)}
                orientation={Gtk.Orientation.VERTICAL}
                spacing={2}
                cssClasses={problem.as(p => ["aiUsageProblem", ...(p?.fatal ? ["fatal"] : [])])}
            >
                <label xalign={0} {...wrap(56)} label={problem.as(p => p?.text ?? "")} />
                <label
                    visible={problem.as(p => !!p?.hint)}
                    xalign={0}
                    {...wrap(56)}
                    label={problem.as(p => (p?.hint ? `Fix: ${p.hint}` : ""))}
                />
            </box>
        </box>
    )
}
