import GLib from "gi://GLib?version=2.0"
import { Accessor, createState } from "gnim"
import { timeoutAddSeconds, sourceRemove } from "./metrics"
import { registerDispose } from "./lifecycle"
import * as tz from "./tz"

// How long ago something happened, for notification rows.
//
// The center used to print wall-clock times (21:58, 17:06, 16:39), which
// is the one thing you never want to know about a notification: you care
// that it arrived four hours ago, not that it arrived at 17:06, and
// working that out is arithmetic the row can do for you.
//
// Deliberately coarse. A notification list is scanned, not read, so the
// value has to be legible at a glance and stable enough not to flicker
// between two renderings of the same row — minutes for the first hour,
// hours for the first day, then days, then a date. Nothing says "1 hour
// ago" in five words when "1h" fits the same slot.

const MINUTE = 60
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

/**
 * A compact age for a unix timestamp.
 *
 * @param time  unix seconds (AstalNotifd.Notification.time and
 *              ProviderItem.time are both in these units)
 * @param nowSec  unix seconds for "now" — injected so the formatting is
 *              pure and can be pinned in tests
 * @returns "now", "5m", "3h", "2d", "6 Aug" past a week — or the future
 *          tense "in 5m" for a timestamp ahead of us
 */
export function relTime(time: number, nowSec: number): string {
    const age = nowSec - time
    // a minute on either side reads as "now" — clock skew, or a provider
    // timestamping slightly ahead of us; "-1m" would just look broken.
    // But the band is MINUTE wide, not open-ended: provider items are
    // dated AHEAD (a task's due time, a meeting's start), and "now" on
    // everything future is the lie that made a deadline 13 hours out
    // look like it was due this second
    if (age > -MINUTE && age < MINUTE) return "now"
    if (age < 0) {
        const until = -age
        if (until < HOUR) return `in ${Math.floor(until / MINUTE)}m`
        if (until < DAY) return `in ${Math.floor(until / HOUR)}h`
        return `in ${Math.floor(until / DAY)}d`
    }
    if (age < HOUR) return `${Math.floor(age / MINUTE)}m`
    if (age < DAY) return `${Math.floor(age / HOUR)}h`
    if (age < 7 * DAY) return `${Math.floor(age / DAY)}d`
    const dt = tz.fromMs(time * 1000)
    return `${dt.get_day_of_month()} ${MONTHS[dt.get_month() - 1].slice(0, 3)}`
}

// Day and month names, in English, spelled out here rather than taken
// from GLib's %A/%B.
//
// Those follow the user's LOCALE, and every other string this shell
// draws is English — so a list read "Today / Yesterday / tisdag /
// måndag", switching language halfway down as soon as it got past the
// two labels that had no strftime equivalent and were therefore
// hardcoded. Picking one language is the only way that list is
// coherent, and English is the one the rest of the UI already speaks.
//
// If the shell ever grows real localisation, these belong in it
// alongside "Needs you", "Feed" and the rest — not reverted to %A,
// which would only restore the half-translated version.
//
// Exported because the same split showed up in the clock popover's
// agenda ("Today / Tomorrow / tis, 05.08.2026"), which reached for %a
// rather than for these. One list, one language.
export const WEEKDAYS = [
    "Monday",
    "Tuesday",
    "Wednesday",
    "Thursday",
    "Friday",
    "Saturday",
    "Sunday",
]
// Exported for the same reason as WEEKDAYS: lib/aiUsage/format.ts prints
// the day a quota resets ("1 Jan") and must not grow a second list.
export const MONTHS = [
    "January",
    "February",
    "March",
    "April",
    "May",
    "June",
    "July",
    "August",
    "September",
    "October",
    "November",
    "December",
]

/**
 * Which part of the notification center's history a timestamp belongs
 * to: the active list (age within `history_retention_days`), the
 * archive (older, but still within `archive_retention_days`), or gone
 * (past both, due for deletion).
 *
 * Both windows are measured from ARRIVAL, not from each other, and a
 * non-positive window disables its step: retention 0 archives nothing,
 * archive 0 deletes nothing. With archiveDays <= retentionDays (a
 * misconfiguration) items are deleted at the cap without ever being
 * archived — the archive is simply always empty.
 *
 * Urgency is deliberately not an input: criticals are exempt at the
 * call sites (they are never evicted), so this stays pure time math.
 */
export type HistoryZone = "active" | "archived" | "gone"

export function historyZone(
    time: number,
    retentionDays: number,
    archiveDays: number,
    nowSec: number,
): HistoryZone {
    if (retentionDays <= 0) return "active"
    const age = nowSec - time
    if (age <= retentionDays * DAY) return "active"
    if (archiveDays > 0 && age > archiveDays * DAY) return "gone"
    return "archived"
}

/**
 * The day-bucket a timestamp belongs to, for dividers in a list that
 * spans more than one day.
 *
 * Calendar days, not 24-hour windows: something from 23:50 last night is
 * "Yesterday" at 00:10 even though it is twenty minutes old, because
 * that is how people talk about it. Future days read the same way —
 * provider items are dated ahead (a task due tomorrow, a meeting
 * tomorrow morning), and bucketing every one of them as "Today" is
 * exactly how tomorrow's business ended up looking like today's.
 */
export function dayBucket(time: number, nowSec: number): string {
    // both are unix SECONDS (AstalNotifd / provider timestamps); tz speaks ms
    const then = tz.fromMs(time * 1000)
    const now = tz.fromMs(nowSec * 1000)
    const days = dayNumber(now) - dayNumber(then)
    if (days === 0) return "Today"
    if (days === -1) return "Tomorrow"
    if (days === 1) return "Yesterday"
    // GLib numbers weekdays 1 (Monday) through 7 (Sunday)
    if (days < 7 && days > -7) return WEEKDAYS[then.get_day_of_week() - 1]
    return `${then.get_day_of_month()} ${MONTHS[then.get_month() - 1]}`
}

// days since the epoch IN THE CONFIGURED ZONE (lib/tz.ts — "auto" means
// the machine's own) — subtracting two of these compares calendar days
// without any timezone arithmetic of our own
function dayNumber(dt: GLib.DateTime): number {
    // get_utc_offset returns a GLib.TimeSpan (microseconds, gint64).
    // gjs marshals it as a plain number, but the typings keep it a
    // distinct type, so the arithmetic needs saying out loud
    const offsetSeconds = (dt.get_utc_offset() as unknown as number) / 1_000_000
    return Math.floor((dt.to_unix() + offsetSeconds) / DAY)
}

// ------------------------------------------------------- the live clock

// A relative time that never updates is worse than an absolute one: a
// row stuck on "now" an hour later is actively lying, where "17:06" was
// merely unhelpful. So the center drives its rows off this shared clock
// while it is open.
//
// Refcounted, and the timer only exists while someone holds it: a shell
// that spends all day with the center closed must not wake up twice a
// minute to recompute strings nobody is looking at. Banners deliberately
// do NOT hold it — one lives a few seconds, so its "now" is still true
// when it disappears.
const [now, setNow] = createState(Math.floor(GLib.get_real_time() / 1_000_000))
export const nowSec: Accessor<number> = now

// half the smallest unit relTime prints, so a row is never more than
// ~30s stale and "now" -> "1m" lands close to when it actually happened
const TICK_SEC = 30

let holders = 0
let source: number | null = null

/** Start (or join) the shared clock. Call the returned function to
 *  release it; the timer stops when the last holder lets go. */
export function acquireClock(): () => void {
    holders++
    if (source === null) {
        // the value is stale by up to a full tick when the clock has
        // been stopped for a while — refresh before anyone renders
        setNow(Math.floor(GLib.get_real_time() / 1_000_000))
        source = timeoutAddSeconds("relTime:clock", GLib.PRIORITY_DEFAULT, TICK_SEC, () => {
            setNow(Math.floor(GLib.get_real_time() / 1_000_000))
            return GLib.SOURCE_CONTINUE
        })
    }
    let released = false
    return () => {
        // a double release would drop the count below zero and strand
        // the timer running forever
        if (released) return
        released = true
        // clamped: a release landing after dispose() zeroed the count
        // must not drive it negative — the next acquire would then start
        // the timer at a count of 0 and its release would stop it early
        holders = Math.max(0, holders - 1)
        if (holders <= 0 && source !== null) {
            sourceRemove(source)
            source = null
            holders = 0
        }
    }
}

/**
 * Stop the clock regardless of who is still holding it.
 *
 * Shutting down with the notification centre open (or a banner on
 * screen) leaves a holder that will never release, so the refcount alone
 * cannot take this source down — and a 30s timer surviving teardown
 * fires against a module that is already gone. Idempotent, and safe when
 * the clock was never started.
 */
export function dispose() {
    if (source !== null) {
        sourceRemove(source)
        source = null
    }
    holders = 0
}

// tear-down entry point, run from app.tsx on shutdown (lib/lifecycle)
registerDispose("relTime", dispose)
