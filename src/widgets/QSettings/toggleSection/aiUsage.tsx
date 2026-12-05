import Gtk from "gi://Gtk?version=4.0"
import { createComputed, onCleanup } from "gnim"
import Config from "../../../config"
import { account, accountIds, ready } from "../../../lib/aiUsage"
import { tile } from "../../../lib/aiUsage/view"
import { acquireClock, nowSec } from "../../../lib/relTime"
import { DropdownButton, SUBTITLE_MAX_CHARS } from "./ToggleButton"
import { qsVisible } from "../MediaSection"

/**
 * The AI usage pill among the quick settings toggles: every account in
 * one line, answering "what can I still use?", and a chevron into the
 * `ai_usage` pane, which has all of them.
 *
 *     (pie)  AI usage                    ›
 *            G 71% · 5-hour
 *
 * what is left of an account that has not reached its limit — with
 * several, the one with the least left. Once every account has reached
 * a limit it shows which one comes back first ("K weekly in 4d 21h")
 * and is lit, the way a running sleep timer lights its own pill. Hover
 * carries every window of every account.
 *
 * The countdown in "K weekly in 4d 21h" is not a number frozen at the
 * last poll: while the popup is open the pill rides relTime's shared
 * clock (refcounted, held for exactly that long), like the pane does.
 *
 * A navigate-only pill, like Power Mode: nothing to toggle, the whole
 * tile opens its pane.
 *
 * The holder is a FlowBoxChild and `visible` is bound on IT, for the two
 * FlowBox rules (see VpnButton and the NightLightButton note): only
 * visible FlowBoxChildren get a cell, and the wrapper keeps its slot —
 * the pill appears when the first reading lands, in place, rather than
 * being appended at the end of the grid. Built only with
 * [ai_usage] enabled, so a default install adds nothing to the grid.
 */
export function AiUsageButton({ navigate }: { navigate: () => void }) {
    let release: (() => void) | null = null
    const unsub = qsVisible.subscribe(() => {
        if (qsVisible.peek()) release ??= acquireClock()
        else {
            release?.()
            release = null
        }
    })
    onCleanup(() => {
        unsub()
        release?.()
        release = null
    })

    const view = createComputed(() =>
        tile(
            accountIds().map(id => account(id)()),
            nowSec() * 1000,
            SUBTITLE_MAX_CHARS,
        ),
    )
    return (
        <Gtk.FlowBoxChild visible={ready} tooltipText={view.as(v => v.tooltip)}>
            <DropdownButton
                icon={"ai-usage-symbolic"}
                label={"AI usage"}
                subtitle={view.as(v => v.subtitle)}
                isActive={view.as(v => v.active)}
                navigate={navigate}
            />
        </Gtk.FlowBoxChild>
    )
}
