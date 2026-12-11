import { test, eq } from "./framework"
import GLib from "gi://GLib?version=2.0"
import Gio from "gi://Gio?version=2.0"
import GioUnix from "gi://GioUnix?version=2.0"
import {
    parseNotifySocket,
    pingIntervalSeconds,
    planWatchdog,
    startWatchdog,
    stopWatchdog,
    toSocketAddress,
} from "../src/lib/watchdog"

// #398: a frozen main loop never exits, so Restart=always cannot help;
// systemd's WatchdogSec= is the outside agent that can, and these pin
// the environment it hands the shell. The timer half (a ping while the
// loop turns) needs a real main loop and is verified against a live
// transient unit; the gate, the address construction and the send
// marshalling are pinned here against real datagram listeners.

test("watchdog: no notify socket means unsupervised", () => {
    eq(parseNotifySocket(null), null)
    eq(parseNotifySocket(""), null)
    eq(planWatchdog({ WATCHDOG_USEC: "30000000" }, 1), null)
})

test("watchdog: a filesystem notify socket is a path", () => {
    eq(parseNotifySocket("/run/user/1000/systemd/notify"), {
        abstract: false,
        path: "/run/user/1000/systemd/notify",
    })
})

test("watchdog: an abstract notify socket loses the @ and becomes bytes", () => {
    eq(parseNotifySocket("@/run/x"), {
        abstract: true,
        // Gio wants the abstract name as bytes, not the env string
        name: [47, 114, 117, 110, 47, 120],
    })
})

test("watchdog: the ping interval is a third of WatchdogSec", () => {
    eq(pingIntervalSeconds("30000000"), 10, "30s timeout -> a ping every 10s")
    eq(pingIntervalSeconds("1000000"), 1, "never below a second")
    eq(pingIntervalSeconds("2000000"), 1, "2s / 3 rounds down, still clamped")
})

test("watchdog: no usable timeout means unsupervised", () => {
    eq(pingIntervalSeconds(null), null)
    eq(pingIntervalSeconds(""), null)
    eq(pingIntervalSeconds("0"), null)
    eq(pingIntervalSeconds("-5"), null)
    eq(pingIntervalSeconds("not-a-number"), null)
})

test("watchdog: a complete environment plans a ping", () => {
    eq(
        planWatchdog(
            {
                NOTIFY_SOCKET: "/run/user/1000/systemd/notify",
                WATCHDOG_USEC: "30000000",
                WATCHDOG_PID: "4242",
            },
            4242,
        ),
        {
            address: { abstract: false, path: "/run/user/1000/systemd/notify" },
            intervalSeconds: 10,
        },
    )
})

test("watchdog: a timeout for another process is theirs, not ours", () => {
    eq(
        planWatchdog(
            {
                NOTIFY_SOCKET: "/run/user/1000/systemd/notify",
                WATCHDOG_USEC: "30000000",
                WATCHDOG_PID: "111",
            },
            4242,
            4000,
        ),
        null,
        "a wrapper passed its environment down; pinging would hide its death",
    )
    eq(
        planWatchdog(
            {
                NOTIFY_SOCKET: "/run/user/1000/systemd/notify",
                WATCHDOG_USEC: "30000000",
                WATCHDOG_PID: "garbage",
            },
            4242,
            4000,
        ),
        null,
    )
})

test("watchdog: the watcher may be our parent, the unit's MainPID", () => {
    // ags is the MainPID and runs the shell in a gjs child, so the pid
    // systemd names is our parent — pinging it is exactly the job
    const plan = planWatchdog(
        {
            NOTIFY_SOCKET: "/run/user/1000/systemd/notify",
            WATCHDOG_USEC: "30000000",
            WATCHDOG_PID: "4000",
        },
        4242,
        4000,
    )
    eq(plan?.intervalSeconds, 10)
})

test("watchdog: absent WATCHDOG_PID means this process", () => {
    const plan = planWatchdog(
        { NOTIFY_SOCKET: "/run/user/1000/systemd/notify", WATCHDOG_USEC: "30000000" },
        4242,
    )
    eq(plan?.intervalSeconds, 10)
})

test("watchdog: the abstract notify address is UNPADDED", () => {
    const addr = toSocketAddress({ abstract: true, name: [119, 97, 109] })
    eq(
        addr.get_address_type(),
        Gio.UnixSocketAddressType.ABSTRACT,
        "Gio.UnixSocketAddress.new_abstract() builds ABSTRACT_PADDED instead",
    )
    // Linux compares abstract names by LENGTH: a padded address (native
    // size 108) never matches a name bound at its real length, so every
    // ping would be ECONNREFUSED. offsetof(sun_path) is 2 here.
    eq(addr.get_native_size(), 2 + 1 + 3, "family + leading NUL + name")
})

test("watchdog: a filesystem notify address stays a path", () => {
    const addr = toSocketAddress({ abstract: false, path: "/run/x" })
    eq(addr.get_address_type(), Gio.UnixSocketAddressType.PATH)
})

test("watchdog: a dev run never arms a timer", () => {
    // the suite is not a systemd service, so this is the live check that
    // the env gate really gates — not just the pure function
    if (GLib.getenv("NOTIFY_SOCKET") || GLib.getenv("WATCHDOG_USEC"))
        print("skip: the harness environment looks supervised")
    else eq(startWatchdog(), false)
})

// Arm the real module against a real listener and return the datagram
// it sends. This is the half that was silently broken once: the address
// construction and the send path, with no systemd involved.
function pingThrough(notifySocket: string, bindAt: Gio.UnixSocketAddress): string | null {
    const listener = Gio.Socket.new(
        Gio.SocketFamily.UNIX,
        Gio.SocketType.DATAGRAM,
        Gio.SocketProtocol.DEFAULT,
    )
    listener.bind(bindAt, false)
    listener.set_blocking(false)

    const saved = ["NOTIFY_SOCKET", "WATCHDOG_USEC", "WATCHDOG_PID"].map(
        key => [key, GLib.getenv(key)] as const,
    )
    GLib.setenv("NOTIFY_SOCKET", notifySocket, true)
    GLib.setenv("WATCHDOG_USEC", "3000000", true)
    GLib.unsetenv("WATCHDOG_PID")
    try {
        // startWatchdog unsets the three variables after capturing the
        // address; the finally below restores whatever was there
        if (!startWatchdog()) return null
        // peek at the queue first: a blocking read on a socket that got
        // nothing would hang the whole suite, and this also checks the
        // datagram's size (11 = "WATCHDOG=1\n")
        if (listener.get_available_bytes() !== 11) return null
        const input = GioUnix.InputStream.new(listener.get_fd(), false)
        const bytes = input.read_bytes(11, null)
        const data = bytes.get_data()
        return data ? new TextDecoder().decode(data) : null
    } finally {
        stopWatchdog()
        for (const [key, value] of saved) {
            if (value === null) GLib.unsetenv(key)
            else GLib.setenv(key, value, true)
        }
        listener.close()
    }
}

test("watchdog: a filesystem notify socket receives the ping", () => {
    const path = `${GLib.getenv("WAM_TEST_TMP") ?? GLib.get_tmp_dir()}/watchdog-notify.sock`
    const file = Gio.File.new_for_path(path)
    try {
        file.delete(null)
    } catch {
        // not there: the normal case
    }
    eq(pingThrough(path, Gio.UnixSocketAddress.new(path)), "WATCHDOG=1\n")
    try {
        file.delete(null)
    } catch {
        // listener.close() already released it
    }
})

test("watchdog: an abstract notify socket receives the ping", () => {
    // unique per run so a stale bind (or another test process) cannot
    // make this pass or fail by accident
    const name = `wam-watchdog-test-${Date.now()}`
    const bindAt = Gio.UnixSocketAddress.new_with_type(
        [...new TextEncoder().encode(name)],
        Gio.UnixSocketAddressType.ABSTRACT,
    )
    // reverting to Gio.UnixSocketAddress.new_abstract() (PADDED) here
    // returns null: the kernel never matches the padded name
    eq(pingThrough(`@${name}`, bindAt), "WATCHDOG=1\n")
})
