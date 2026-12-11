// Liveness watchdog for the systemd service (#398).
//
// The shell can freeze with the process alive and its main loop BLOCKED
// rather than exited: a pointer event on an open popover's own surface
// over a widget with a tooltip makes GTK map a tooltip popup and wait,
// without a timeout, for the compositor to confirm the nested
// xdg_popup (gdkpopup-wayland.c, stack in #398). Every timer, D-Bus
// call and keybind starves behind that one wait, the process sits at 0%
// CPU, and Restart=always never fires because nothing exited. No frame
// of this shell is in the stack — it is GTK and the compositor — so the
// cure has to come from outside the process.
//
// systemd already has that cure. The unit (scripts/wam) sets
// WatchdogSec= and expects WATCHDOG=1 on NOTIFY_SOCKET; the pings come
// from a GLib timer HERE, so they can only be sent while the main loop
// is running — which is exactly the liveness being measured. A frozen
// loop misses them, systemd aborts the process (SIGABRT is its default
// WatchdogSignal, and unlike SIGTERM it needs no main loop to act on),
// and Restart=always brings the shell back in about two seconds. The
// core that abort leaves still records where the loop was stuck.
//
// The pinger is not the unit's MainPID: `ags` is a launcher that runs
// the JS in a gjs child, so the unit needs NotifyAccess=all (the
// implicit default, main, would accept only the launcher) and
// WATCHDOG_PID legitimately names our PARENT.
//
// Inert without the unit: NOTIFY_SOCKET and WATCHDOG_USEC only exist in
// a service's environment, so a dev shell and every test instance never
// arm it.

import GLib from "gi://GLib?version=2.0"
import Gio from "gi://Gio?version=2.0"
import { registerDispose } from "./lifecycle"
import { timeoutAddSeconds, sourceRemove } from "./metrics"

/** systemd's notify address. An abstract socket loses its leading `@`
 *  in the environment and must reach Gio as a byte name, not a path. */
export type NotifyAddress = { abstract: false; path: string } | { abstract: true; name: number[] }

export function parseNotifySocket(value: string | null | undefined): NotifyAddress | null {
    if (!value) return null
    if (!value.startsWith("@")) return { abstract: false, path: value }
    // the abstract namespace takes bytes; names are UTF-8 in practice,
    // and TextEncoder is what GJS gives us to turn the env string into
    // them (charCodeAt would mangle anything above ASCII)
    return { abstract: true, name: [...new TextEncoder().encode(value.slice(1))] }
}

/**
 * How often to ping for a WATCHDOG_USEC reading (systemd's timeout in
 * microseconds), or null when nothing is watching this process.
 *
 * A THIRD of the timeout, clamped to at least a second: two pings may be
 * late before the abort, so a healthy shell that blocks for a slow frame
 * is not killed, while a frozen loop is still caught inside the
 * configured window.
 */
export function pingIntervalSeconds(usec: string | null | undefined): number | null {
    if (!usec) return null
    const us = Number(usec)
    if (!Number.isFinite(us) || us <= 0) return null
    return Math.max(1, Math.floor(us / 1_000_000 / 3))
}

export interface WatchdogPlan {
    address: NotifyAddress
    intervalSeconds: number
}

/**
 * Decide whether (and where) to ping from the environment systemd hands
 * a service. Pure, so the truth table is pinned without a bus.
 *
 * `parentPid` matters because `ags` is the unit's MainPID and runs this
 * code in a gjs CHILD, so the process the watcher names is legitimately
 * our parent rather than us.
 */
export function planWatchdog(
    env: {
        NOTIFY_SOCKET?: string | null
        WATCHDOG_USEC?: string | null
        WATCHDOG_PID?: string | null
    },
    pid: number,
    parentPid = -1,
): WatchdogPlan | null {
    const address = parseNotifySocket(env.NOTIFY_SOCKET)
    const intervalSeconds = pingIntervalSeconds(env.WATCHDOG_USEC)
    if (!address || intervalSeconds === null) return null
    // WATCHDOG_PID names the process systemd watches; absent means this
    // one. A pid that is neither ours nor our parent means the timeout
    // belongs to something further up (a wrapper that passed its
    // environment down), and pinging on its behalf would hide its death.
    if (env.WATCHDOG_PID) {
        const wanted = Number(env.WATCHDOG_PID)
        const ours = Number.isFinite(wanted) && (wanted === pid || wanted === parentPid)
        if (!ours) return null
    }
    return { address, intervalSeconds }
}

/** The Gio address for a NOTIFY_SOCKET reading.
 *
 *  NOT `Gio.UnixSocketAddress.new_abstract()`: that (deprecated)
 *  constructor builds an ABSTRACT_PADDED address, whose native size is
 *  the whole 108-byte sun_path. The kernel compares abstract names by
 *  length, and systemd binds the exact name, so a padded client is
 *  refused with ECONNREFUSED and every ping is lost. The non-padded
 *  ABSTRACT type is what sd_notify itself uses. */
export function toSocketAddress(address: NotifyAddress): Gio.UnixSocketAddress {
    if (!address.abstract) return Gio.UnixSocketAddress.new(address.path)
    return Gio.UnixSocketAddress.new_with_type(address.name, Gio.UnixSocketAddressType.ABSTRACT)
}

// a dead notify socket would otherwise write a warning (with a GJS
// stack) on every interval, forever; one per broken spell is the
// diagnostic, and a successful send starts a new spell
let sendFailed = false

function sendPing(address: NotifyAddress, message: string): void {
    let socket: Gio.Socket | null = null
    try {
        socket = Gio.Socket.new(
            Gio.SocketFamily.UNIX,
            Gio.SocketType.DATAGRAM,
            Gio.SocketProtocol.DEFAULT,
        )
        socket.connect(toSocketAddress(address), null)
        socket.send(message, null)
        sendFailed = false
    } catch (e) {
        if (!sendFailed) {
            sendFailed = true
            console.warn("watchdog: could not send WATCHDOG=1 to systemd:", e)
        }
    } finally {
        try {
            socket?.close()
        } catch {
            // already closed/unconnected: nothing left to release
        }
    }
}

let source = 0

/** this process's pid and its parent's, for the WATCHDOG_PID check.
 *  `-1` (no /proc) can only match an environment that names no pid,
 *  which is the common case anyway. */
function processPids(): { pid: number; parentPid: number } {
    try {
        const [, bytes] = GLib.file_get_contents("/proc/self/stat")
        const stat = new TextDecoder().decode(bytes)
        const pid = Number(stat.slice(0, stat.indexOf(" ")))
        // comm is parenthesised and may contain anything, so split AFTER
        // the last ')': state is field 3, ppid field 4
        const rest = stat.slice(stat.lastIndexOf(")") + 2).split(" ")
        return { pid, parentPid: Number(rest[1]) }
    } catch {
        return { pid: -1, parentPid: -1 }
    }
}

/**
 * Arm the watchdog if systemd asked for one. Returns whether it armed,
 * so a caller (and a test) can tell "unsupervised" from "broken".
 */
export function startWatchdog(): boolean {
    const { pid, parentPid } = processPids()
    const env = {
        NOTIFY_SOCKET: GLib.getenv("NOTIFY_SOCKET"),
        WATCHDOG_USEC: GLib.getenv("WATCHDOG_USEC"),
        WATCHDOG_PID: GLib.getenv("WATCHDOG_PID"),
    }
    const plan = planWatchdog(env, pid, parentPid)
    if (!plan) {
        // a service whose watchdog is armed but never pinged is killed
        // and restarted every WatchdogSec, forever — say why rather than
        // leaving only the absence of the log line below as a clue
        if (env.NOTIFY_SOCKET && env.WATCHDOG_USEC)
            console.warn(
                "watchdog: systemd requested supervision, but WATCHDOG_PID=" +
                    `${env.WATCHDOG_PID ?? "(unset)"} names neither this process ` +
                    `(${pid}) nor its parent (${parentPid}); not pinging`,
            )
        return false
    }
    stopWatchdog()
    // every process the shell spawns would inherit NOTIFY_SOCKET, and
    // under NotifyAccess=all any of them could send WATCHDOG=1 or
    // MAINPID= on our behalf. The address is captured above; take the
    // three variables out of the environment so only this module can
    // talk to systemd.
    GLib.unsetenv("NOTIFY_SOCKET")
    GLib.unsetenv("WATCHDOG_USEC")
    GLib.unsetenv("WATCHDOG_PID")
    sendFailed = false
    // ping once now: systemd started the clock when it spawned the main
    // process, and startup before the loop runs (the module graph, a
    // cold style compile) has already spent part of it
    sendPing(plan.address, "WATCHDOG=1\n")
    source = timeoutAddSeconds("watchdog", GLib.PRIORITY_DEFAULT, plan.intervalSeconds, () => {
        sendPing(plan.address, "WATCHDOG=1\n")
        return GLib.SOURCE_CONTINUE
    })
    console.log(`Liveness watchdog: pinging systemd every ${plan.intervalSeconds}s`)
    return true
}

export function stopWatchdog(): void {
    if (!source) return
    sourceRemove(source)
    source = 0
}

registerDispose("watchdog", stopWatchdog)
