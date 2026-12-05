import { Gtk } from "ags/gtk4"
import Pango from "gi://Pango?version=1.0"
import { Accessor, createComputed } from "gnim"
import Config from "../../config"
import { accountTooltip, summary, toneClass } from "../../lib/aiUsage/view"
import type { AccountUsage } from "../../lib/aiUsage/types"

/**
 * One account at a glance — the density of the pill's popover and of
 * the quick settings card:
 *
 *     GLM Coding Plan            ▓▓▓▓▓▓▓░░░   34% left
 *     5-hour limit · in 2h 37m
 *
 * The row shows the window that binds RIGHT NOW (lib/aiUsage/binding):
 * when a weekly limit is reached that is the weekly one, and the 5-hour
 * window's "100% free" never gets a line of its own here. A rejected key
 * reads "Error", with the vendor's message and the known fix under it.
 *
 * Bound to the account's own state and to a clock the HOST holds while
 * this is on screen (`now` is relTime's shared one): the countdown moves
 * without the row being rebuilt.
 */
export function SummaryLine({
    usage,
    now,
}: {
    usage: Accessor<AccountUsage>
    now: Accessor<number>
}) {
    const view = createComputed(() =>
        summary(usage(), now() * 1000, Config.aiUsage.warnPercent, Config.aiUsage.criticalPercent),
    )
    // the hover text carries every window, not only the binding one
    const tip = createComputed(() => accountTooltip(usage(), now() * 1000))
    return (
        <box
            orientation={Gtk.Orientation.VERTICAL}
            spacing={2}
            cssClasses={view.as(v => ["aiUsageLine", ...toneClass(v.tone)])}
            tooltipText={tip}
        >
            <box spacing={8}>
                <label
                    cssClasses={["aiUsageName"]}
                    xalign={0}
                    hexpand
                    maxWidthChars={22}
                    ellipsize={Pango.EllipsizeMode.END}
                    label={view.as(v => v.name)}
                />
                <Gtk.LevelBar
                    cssClasses={view.as(v => ["aiUsageMeter", ...toneClass(v.tone)])}
                    // a LevelBar expands by default: left alone, three of
                    // them stretch the popover out past the screen
                    hexpand={false}
                    valign={Gtk.Align.CENTER}
                    widthRequest={64}
                    mode={Gtk.LevelBarMode.CONTINUOUS}
                    minValue={0}
                    maxValue={1}
                    value={view.as(v => v.fill)}
                />
                <label cssClasses={["aiUsageHeadline"]} label={view.as(v => v.headline)} />
            </box>
            {/* a wrapping label still ASKS for its full width, so without a
                cap one long vendor message stretched the popover out past
                the screen; the cap is what makes it wrap at all */}
            <label
                cssClasses={["aiUsageDetail"]}
                xalign={0}
                wrap
                wrapMode={Pango.WrapMode.WORD_CHAR}
                maxWidthChars={44}
                label={view.as(v => v.detail)}
            />
        </box>
    )
}
