import { Gtk } from "ags/gtk4"
import { Accessor, createComputed, For, onCleanup } from "gnim"
import Config from "../../../config"
import CommandRegistry from "../../../lib/requestHandler"
import { account, accountIds, lastFetched, ready, refresh } from "../../../lib/aiUsage"
import { formatUpdated } from "../../../lib/aiUsage/format"
import { segment, toneClass, tooltip } from "../../../lib/aiUsage/view"
import { acquireClock, nowSec } from "../../../lib/relTime"
import { connect, disconnect } from "../../../lib/metrics"
import { SummaryLine } from "../../aiUsage/SummaryLine"

const registry = CommandRegistry.get_default()

// AI subscription usage on the panel (lib/aiUsage): one letter and one
// percentage per account —
//
//     G 34%  K 0%  O 55%
//
// the percentage being what is left of the limit that account will hit
// first. When a weekly limit is reached that is the weekly one, so the
// segment reads 0% even while the 5-hour window reports itself free
// (lib/aiUsage/binding). Hover names every window of every account;
// click opens the small popover; all the detail lives in the quick
// settings pane, which the popover's chevron opens.
//
// Deliberately terse, because the bar is read in passing: tags are one
// letter, counts and reset clock times are not here, and there is no
// icon in front — a glyph before three tagged numbers says nothing the
// frame and the hover text do not, and costs the bar its width. The
// wrapper box holds the slot while the first reading arrives (a widget
// that resolves late is re-appended at the END of its parent —
// AGENTS.md).

function Segment({ id }: { id: string }) {
    const view = createComputed(() =>
        segment(
            account(id)(),
            Date.now(),
            Config.aiUsage.warnPercent,
            Config.aiUsage.criticalPercent,
        ),
    )
    return (
        <box spacing={3} cssClasses={view.as(v => ["aiUsageSegment", ...toneClass(v.tone)])}>
            <label cssClasses={["aiUsageTag"]} label={view.as(v => v.tag)} />
            {/* sized for "100%": a number that changed width as it fell
                would shift every neighbour on the bar with it */}
            <label
                widthChars={4}
                xalign={0}
                cssClasses={["aiUsageValue"]}
                label={view.as(v => v.text)}
            />
        </box>
    )
}

function Updated({ now }: { now: Accessor<number> }) {
    const label = createComputed(() => {
        const fetched = lastFetched()
        return fetched > 0 ? `Updated ${formatUpdated(fetched, now() * 1000)}` : ""
    })
    return <label cssClasses={["aiUsageUpdated"]} xalign={0} hexpand label={label} />
}

export default function AiUsage() {
    const now = nowSec
    const tip = createComputed(() =>
        tooltip(
            accountIds().map(id => account(id)()),
            Date.now(),
        ),
    )

    let menu: Gtk.MenuButton
    let popover: Gtk.Popover
    let release: (() => void) | null = null
    // the chevron closes the popover on its way out, or quick settings
    // would open underneath an open popup
    const openPane = () => {
        popover?.popdown()
        registry.execute(["qsPane", "ai_usage"], true)
    }

    const widget = (
        <box visible={ready} tooltipText={tip}>
            <menubutton
                cssClasses={["aiUsage"]}
                $={self => {
                    menu = self
                }}
            >
                <box spacing={8}>
                    {/* one row per account, built once per account: the
                        list only changes when an account appears or
                        disappears, never when a number moves */}
                    <For each={accountIds}>{(id: string) => <Segment id={id} />}</For>
                </box>
                <popover hasArrow={false} $={self => (popover = self)}>
                    <box
                        cssClasses={["aiUsagePopover"]}
                        orientation={Gtk.Orientation.VERTICAL}
                        spacing={8}
                    >
                        {/* the accounts in a box of their own: a For has no
                            insert-at-position, so as a direct sibling its
                            rows would be appended AFTER the footer */}
                        <box orientation={Gtk.Orientation.VERTICAL} spacing={8}>
                            <For each={accountIds}>
                                {(id: string) => <SummaryLine usage={account(id)} now={now} />}
                            </For>
                        </box>{" "}
                        <box cssClasses={["aiUsageFooter"]} spacing={4}>
                            <Updated now={now} />
                            <button onClicked={refresh} tooltipText="Refresh now">
                                <image iconName="view-refresh-symbolic" />
                            </button>
                            <button
                                onClicked={openPane}
                                tooltipText="All details in Quick Settings"
                            >
                                <image iconName="go-next-symbolic" />
                            </button>
                        </box>
                    </box>
                </popover>
            </menubutton>
        </box>
    )

    // while the popover is up the countdowns tick on relTime's shared
    // clock (refcounted: it runs only for as long as it is held), and
    // opening it revalidates — age-gated, like the notification center
    const holdClock = connect(menu, "notify::active", () => {
        if (menu.active) {
            release ??= acquireClock()
            refresh()
        } else {
            release?.()
            release = null
        }
    })
    // the bar dies with its monitor: a popover open at that moment must
    // take its clock hold down with it
    connect(menu, "destroy", () => {
        release?.()
        release = null
    })
    onCleanup(() => {
        disconnect(menu, holdClock)
        release?.()
        release = null
    })

    return widget
}
