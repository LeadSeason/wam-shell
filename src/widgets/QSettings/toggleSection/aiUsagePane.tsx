import { Gtk } from "ags/gtk4"
import { Accessor, createComputed, For, onCleanup } from "gnim"
import Config from "../../../config"
import { account, accountIds, lastFetched } from "../../../lib/aiUsage"
import { formatUpdated } from "../../../lib/aiUsage/format"
import { acquireClock, nowSec } from "../../../lib/relTime"
import { AccountDetails } from "../../aiUsage/AccountDetails"

/** the pane's name in the quick settings stack: `qsPane ai_usage` */
export const AI_USAGE_PANE = "ai_usage"

/**
 * The AI usage pane's body: one block per account with every window,
 * used and left, counts where the vendor reports them, both reset times
 * and whatever is wrong with the account. The pane header (title, back,
 * Refresh) is the popup's own, in QSettings/index.tsx.
 *
 * `pane` is the SETTLED pane name (the popup switches first and starts
 * a pane's work afterwards); while this pane is the one on screen the
 * shared clock is held, so the countdowns move.
 */
export function AiUsagePane({ pane }: { pane: Accessor<string> }) {
    let release: (() => void) | null = null
    const sync = () => {
        if (pane.peek() === AI_USAGE_PANE) release ??= acquireClock()
        else {
            release?.()
            release = null
        }
    }
    const unsub = pane.subscribe(sync)
    sync()
    onCleanup(() => {
        unsub()
        release?.()
        release = null
    })

    const foot = createComputed(() => {
        nowSec()
        const fetched = lastFetched()
        const fresh = fetched > 0 ? ` · updated ${formatUpdated(fetched, Date.now())}` : ""
        return `Refreshes every ${Config.aiUsage.pollMinutes} min${fresh}`
    })

    return (
        <box cssClasses={["aiUsagePane"]} orientation={Gtk.Orientation.VERTICAL} spacing={10}>
            <box orientation={Gtk.Orientation.VERTICAL} spacing={12}>
                {/* last in its own box: a For appends what it builds */}
                <For each={accountIds}>
                    {(id: string) => <AccountDetails usage={account(id)} now={nowSec} />}
                </For>
            </box>
            <label cssClasses={["aiUsagePaneFoot"]} xalign={0} label={foot} />
        </box>
    )
}
