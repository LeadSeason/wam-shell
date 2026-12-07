#!/usr/bin/env python3
"""
Diagnostic for wam-shell#387: does a RUNNING shell command a player that joins
the session bus already Playing while the `playerctl` daemon is running?

A second MPRIS name for one media session makes the exclusive-pause hook in
lib/mpris see "another player started". The playerctl daemon keeps exactly
such a name — org.mpris.MediaPlayer2.playerctld, a mirror of whichever player
it considers active, forwarding every method call to that player — and astal
lists it like any other. A Telegram-shaped player (name owned only while
something plays, appearing already Playing) then gets paused through its own
mirror moments after starting, and again moments after every resume.

This boots nothing. It puts a Telegram-shaped, SILENT player on the LIVE
session bus for a few seconds, resumes it once, and reports every command
that reaches it — sent by the shell directly, or forwarded by the daemon
after the shell "paused another player":

    python3 tests/manual/reproduce-387-shadow-player-self-pause.py [--runs N] [--instance NAME]

The probe answers org.freedesktop.DBus.Properties per interface, the way a
real player does; the daemon copies whatever it is handed into its mirror, so
a probe that answered every interface with everything would change the bug
(it would smuggle Identity into the mirror's player-interface signal).

It refuses to run unless every real MPRIS player is paused (so the shell's
exclusive-pause cannot reach media you are listening to) and the daemon is
running (without it there is no mirror to exercise). The only visible effect
is the media pill showing the probe's title for a few seconds per run.

Exit code 1 with REPRODUCED, 0 with NOT REPRODUCED, 2 when it declined to run.
Against an unfixed shell the default two runs reproduce on both (verified on a
fresh instance and on one that had been up for hours); against a fixed one the
probe plays, pauses and resumes untouched.

Requirements: python-dbus, pygobject, dbus-monitor (the dbus package).
"""

import argparse
import base64
import os
import random
import re
import shutil
import subprocess
import sys
import tempfile

import dbus
import dbus.service
from dbus.mainloop.glib import DBusGMainLoop

import gi

gi.require_version("GdkPixbuf", "2.0")
from gi.repository import GLib, GdkPixbuf  # noqa: E402  (gi.require_version first)

MPRIS_PREFIX = "org.mpris.MediaPlayer2."
DAEMON_NAME = "org.mpris.MediaPlayer2.playerctld"
OBJECT_PATH = "/org/mpris/MediaPlayer2"
IFACE_ROOT = "org.mpris.MediaPlayer2"
IFACE_PLAYER = "org.mpris.MediaPlayer2.Player"
IFACE_PROPS = "org.freedesktop.DBus.Properties"
IFACE_DAEMON = "com.github.altdesktop.playerctld"

COMMANDS = ("Pause", "PlayPause", "Play", "Stop", "Quit", "Next", "Previous", "Raise")
# each run gets its own title (TITLE + tag), the way real videos do
TITLE = "wam-shell diagnostic probe"

# own the name at 0.3s, resume at 2.5s, leave at 6.0s (ms, from run start)
ARM_MS = 300
PAUSE_MS = ARM_MS + 1500
RESUME_MS = ARM_MS + 2500
LEAVE_MS = ARM_MS + 6000

T0 = 0.0


def now() -> float:
    return (GLib.get_monotonic_time() / 1e6) - T0


class Probe(dbus.service.Object):
    """A Telegram-shaped player: silent, and it logs who commands it.

    Exported first, the name owned only afterwards — and with everything
    already set, the way Telegram's videoStart() does it."""

    def __init__(self, bus: dbus.Bus, name: str, log: list, title: str) -> None:
        super().__init__(bus, OBJECT_PATH)
        self.bus = bus
        self.name = name
        self.log = log
        self.status = "Playing"
        self.title = title
        self.held = None
        # a fresh thumbnail per run: astal's cover cache is keyed on the art
        # url's hash, so a stable url would skip the decode Telegram always pays
        pix = GdkPixbuf.Pixbuf.new(GdkPixbuf.Colorspace.RGB, False, 8, 64, 64)
        pix.fill(random.getrandbits(32))
        _, jpeg = pix.save_to_bufferv("jpeg", ["quality"], ["40"])
        self.art = "data:image/jpeg;base64," + base64.b64encode(bytes(jpeg)).decode()

    # ---- helpers
    def record(self, member: str, sender) -> None:
        self.log.append({"t": round(now(), 3), "member": member, "sender": str(sender) if sender else ""})

    def changed(self, iface: str, props: dict) -> None:
        self.PropertiesChanged(dbus.String(iface), dbus.Dictionary(props, signature="sv"), dbus.Array(signature="s"))

    def set_status(self, status: str) -> None:
        if status == self.status:
            return
        self.status = status
        self.changed(IFACE_PLAYER, {"PlaybackStatus": dbus.String(status)})

    def metadata(self):
        return dbus.Dictionary(
            {
                "mpris:trackid": dbus.ObjectPath("/org/desktop_app/track/0", variant_level=1),
                "mpris:length": dbus.Int64(600_000_000, variant_level=1),
                "mpris:artUrl": dbus.String(self.art, variant_level=1),
                "xesam:title": dbus.String(self.title, variant_level=1),
                "xesam:artist": dbus.Array(
                    [dbus.String("diagnostic probe")], signature="s", variant_level=1
                ),
            },
            signature="sv",
        )

    # ---- org.mpris.MediaPlayer2
    @dbus.service.method(IFACE_ROOT, sender_keyword="sender")
    def Raise(self, sender=None):
        self.record("Raise", sender)

    @dbus.service.method(IFACE_ROOT, sender_keyword="sender")
    def Quit(self, sender=None):
        self.record("Quit", sender)

    # ---- org.mpris.MediaPlayer2.Player
    @dbus.service.method(IFACE_PLAYER, sender_keyword="sender")
    def Pause(self, sender=None):
        self.record("Pause", sender)
        self.set_status("Paused")

    @dbus.service.method(IFACE_PLAYER, sender_keyword="sender")
    def PlayPause(self, sender=None):
        self.record("PlayPause", sender)
        self.set_status("Paused" if self.status == "Playing" else "Playing")

    @dbus.service.method(IFACE_PLAYER, sender_keyword="sender")
    def Play(self, sender=None):
        self.record("Play", sender)
        self.set_status("Playing")

    @dbus.service.method(IFACE_PLAYER, sender_keyword="sender")
    def Stop(self, sender=None):
        self.record("Stop", sender)

    @dbus.service.method(IFACE_PLAYER, sender_keyword="sender")
    def Next(self, sender=None):
        self.record("Next", sender)

    @dbus.service.method(IFACE_PLAYER, sender_keyword="sender")
    def Previous(self, sender=None):
        self.record("Previous", sender)

    @dbus.service.method(IFACE_PLAYER, in_signature="x", sender_keyword="sender")
    def Seek(self, offset, sender=None):
        self.record("Seek", sender)

    @dbus.service.method(IFACE_PLAYER, in_signature="ox", sender_keyword="sender")
    def SetPosition(self, track_id, position, sender=None):
        self.record("SetPosition", sender)

    @dbus.service.method(IFACE_PLAYER, in_signature="s", sender_keyword="sender")
    def OpenUri(self, uri, sender=None):
        self.record("OpenUri", sender)

    # ---- properties: dbus-python has no property decorator, so the
    # ---- Properties interface is served by hand, PER INTERFACE — a real
    # ---- player answers GetAll with that interface's properties only, and
    # ---- the daemon copies whatever it is given into its mirror
    def props(self, iface: str) -> dict:
        if iface == IFACE_ROOT:
            return {
                "CanQuit": dbus.Boolean(True),
                "CanRaise": dbus.Boolean(True),
                "Identity": dbus.String("Telegram Desktop"),
                "DesktopEntry": dbus.String("org.telegram.desktop"),
                "SupportedUriSchemes": dbus.Array([], signature="s"),
                "SupportedMimeTypes": dbus.Array([], signature="s"),
                "HasTrackList": dbus.Boolean(False),
            }
        if iface == IFACE_PLAYER:
            return {
                "PlaybackStatus": dbus.String(self.status),
                "LoopStatus": dbus.String("None"),
                "Rate": dbus.Double(1.0),
                "Shuffle": dbus.Boolean(False),
                "Volume": dbus.Double(1.0),
                "Metadata": self.metadata(),
                "Position": dbus.Int64(0),
                "MinimumRate": dbus.Double(1.0),
                "MaximumRate": dbus.Double(1.0),
                "CanGoNext": dbus.Boolean(True),
                "CanGoPrevious": dbus.Boolean(True),
                "CanPlay": dbus.Boolean(True),
                "CanPause": dbus.Boolean(True),
                "CanSeek": dbus.Boolean(True),
                "CanControl": dbus.Boolean(True),
            }
        # Telegram implements neither TrackList nor Playlists
        raise dbus.exceptions.DBusException(
            f"org.freedesktop.DBus.Error.UnknownInterface: no such interface {iface}"
        )

    @dbus.service.method(IFACE_PROPS, in_signature="ss", out_signature="v")
    def Get(self, interface_name, property_name):
        props = self.props(str(interface_name))
        if str(property_name) not in props:
            raise dbus.exceptions.DBusException(
                f"org.freedesktop.DBus.Error.UnknownProperty: no such property {property_name}"
            )
        return props[str(property_name)]

    @dbus.service.method(IFACE_PROPS, in_signature="s", out_signature="a{sv}")
    def GetAll(self, interface_name):
        return dbus.Dictionary(self.props(str(interface_name)), signature="sv")

    @dbus.service.method(IFACE_PROPS, in_signature="ssv", sender_keyword="sender")
    def Set(self, interface_name, property_name, value, sender=None):
        self.record(f"Set:{property_name}", sender)

    @dbus.service.signal(IFACE_PROPS, signature="sa{sv}as")
    def PropertiesChanged(self, interface_name, changed_properties, invalidated_properties):
        pass


# --------------------------------------------------------------- bus watch

HEADER = re.compile(
    r"^(signal|method call|method return|error) time=([0-9.]+) sender=(\S+) "
    r"-> destination=(\(null destination\)|\S+) serial=\d+ path=(\S*); interface=(\S*); member=(\S+)"
)


def parse_monitor(text: str) -> list:
    msgs, cur = [], None
    for line in text.split("\n"):
        m = HEADER.match(line)
        if m:
            cur = {
                "t": float(m.group(2)),
                "type": m.group(1),
                "from": m.group(3),
                "to": m.group(4).replace("(null destination)", ""),
                "iface": m.group(6),
                "member": m.group(7),
                "body": [],
            }
            msgs.append(cur)
        elif cur is not None:
            cur["body"].append(line)
    return msgs


def name_owner(bus: dbus.Bus, name: str):
    try:
        return str(
            bus.call_blocking(
                "org.freedesktop.DBus",
                "/org/freedesktop/DBus",
                "org.freedesktop.DBus",
                "GetNameOwner",
                "s",
                [name],
            )
        )
    except dbus.DBusException:
        return None


def real_players(bus: dbus.Bus) -> list:
    names = bus.call_blocking(
        "org.freedesktop.DBus", "/org/freedesktop/DBus", "org.freedesktop.DBus", "ListNames", "", []
    )
    return [str(n) for n in names if str(n).startswith(MPRIS_PREFIX) and not str(n).startswith(DAEMON_NAME)]


def playback_status(bus: dbus.Bus, name: str) -> str:
    try:
        return str(
            bus.call_blocking(name, OBJECT_PATH, IFACE_PROPS, "Get", "ss", [IFACE_PLAYER, "PlaybackStatus"])
        )
    except dbus.DBusException as e:
        return f"(unreadable: {e.get_name()})"


def run_once(bus: dbus.Bus, shell: str, daemon: str, tag: str, resume: bool) -> tuple:
    """One probe lifetime on the session bus. Returns (commanded, lines)."""
    global T0
    name = MPRIS_PREFIX + "wamprobe" + tag
    probe_unique = str(bus.get_unique_name())
    log: list = []
    state = {"probe": None}
    loop = GLib.MainLoop()

    cap = tempfile.NamedTemporaryFile("w", suffix=".txt", prefix="wam-387-", delete=False)
    monitor = subprocess.Popen(
        [
            "dbus-monitor",
            f"type='method_call',interface='{IFACE_PLAYER}'",
            f"type='method_call',interface='{IFACE_ROOT}'",
            f"type='method_call',interface='{IFACE_PROPS}',member='GetAll'",
            "type='signal',interface='org.freedesktop.DBus',member='NameOwnerChanged'",
            f"type='signal',interface='{IFACE_PROPS}',member='PropertiesChanged',path={OBJECT_PATH}",
            f"type='signal',interface='{IFACE_DAEMON}'",
        ],
        stdout=cap,
        stderr=subprocess.DEVNULL,
    )

    def arm():
        probe = Probe(bus, name, log, f"{TITLE} {tag}")
        probe.held = dbus.service.BusName(name, bus)
        state["probe"] = probe
        return GLib.SOURCE_REMOVE

    def pause():
        state["probe"].set_status("Paused")
        return GLib.SOURCE_REMOVE

    def resume_():
        state["probe"].set_status("Playing")
        return GLib.SOURCE_REMOVE

    def leave():
        probe = state["probe"]
        probe.held = None
        try:
            bus.release_name(name)
        except dbus.DBusException:
            pass
        probe.remove_from_connection()
        return GLib.SOURCE_REMOVE

    def finish():
        loop.quit()
        return GLib.SOURCE_REMOVE

    T0 = GLib.get_monotonic_time() / 1e6
    GLib.timeout_add(ARM_MS, arm)
    if resume:
        GLib.timeout_add(PAUSE_MS, pause)
        GLib.timeout_add(RESUME_MS, resume_)
    GLib.timeout_add(LEAVE_MS, leave)
    GLib.timeout_add(LEAVE_MS + 500, finish)
    try:
        loop.run()
    finally:
        monitor.terminate()
        monitor.wait()
    cap.close()
    with open(cap.name, "r", errors="replace") as f:
        msgs = parse_monitor(f.read())
    os.unlink(cap.name)

    # align on the moment the name appeared on the bus
    for m in msgs:
        if m["member"] == "NameOwnerChanged" and name in "\n".join(m["body"]):
            state["wall0"] = m["t"]
            break
    wall0 = state["wall0"]

    def label(sender: str) -> str:
        return {shell: "wam-shell", daemon: "playerctld", probe_unique: "probe"}.get(sender, sender or "")

    def target(dest: str) -> str:
        if dest in (daemon, DAEMON_NAME):
            return "playerctld"
        if dest in (probe_unique, name):
            return "probe"
        return dest

    lines, commanded = [], False
    for m in msgs:
        body = "\n".join(m["body"])
        if wall0 is None or not (wall0 - 0.01 <= m["t"] <= wall0 + (LEAVE_MS - ARM_MS) / 1000 + 0.6):
            continue
        keep, extra, dest = False, "", target(m["to"])
        if m["member"] == "NameOwnerChanged" and name in body:
            keep = True
            # (name, old owner, new owner): an empty new owner is the release
            owners = re.findall(r'string "([^"]*)"', body)
            extra = "appeared" if len(owners) > 2 and owners[2] else "vanished"
        elif m["from"] == daemon and m["member"] in ("ActivePlayerChangeBegin", "ActivePlayerChangeEnd"):
            keep = True
            extra = re.search(r'string "([^"]*)"', body).group(1).replace(MPRIS_PREFIX, "")
        elif m["member"] == "PropertiesChanged" and m["from"] in (daemon, probe_unique):
            st = re.search(r'string "PlaybackStatus"\s+variant\s+string "([^"]*)"', body)
            if st:
                keep = True
                extra = f"PlaybackStatus -> {st.group(1)}"
        elif m["type"] == "method call" and m["member"] == "GetAll" and m["from"] == shell:
            arg = re.search(r'string "([^"]*)"', body)
            if arg and "TrackList" not in arg.group(1):
                keep = True
                extra = f"({arg.group(1).split('.')[-1]})"
        elif m["type"] == "method call" and m["member"] in COMMANDS:
            keep = True
            if m["from"] == shell:
                commanded = True
        if keep:
            lines.append(
                f"  {m['t'] - wall0:+6.3f}s  {m['member']:22s} {label(m['from']):10s} -> {dest:10s} {extra}".rstrip()
            )
    # what the probe itself was told, on its own clock (which starts at run
    # start, ARM_MS before the name appears)
    for c in log:
        lines.append(
            f"  probe received {c['member']} from {label(c['sender']) or 'an unknown sender'}"
            f" (+{c['t'] - ARM_MS / 1000:.3f}s after it appeared)"
        )
    return commanded, lines


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--runs", type=int, default=2, help="probe lifetimes to run (default 2)")
    ap.add_argument("--instance", default="wam-shell", help="wam-shell instance name (default wam-shell)")
    ap.add_argument(
        "--no-resume",
        action="store_true",
        help="never pause/resume the probe mid-run (by default every run after the first does)",
    )
    args = ap.parse_args()
    if args.runs < 1:
        print("error: --runs must be at least 1", file=sys.stderr)
        return 2
    if shutil.which("dbus-monitor") is None:
        print("skip: dbus-monitor not found (the dbus package)", file=sys.stderr)
        return 2

    DBusGMainLoop(set_as_default=True)
    bus = dbus.SessionBus()

    shell = name_owner(bus, "io.Astal." + args.instance)
    if shell is None:
        print(f"skip: no live instance named {args.instance!r} on the session bus", file=sys.stderr)
        return 2
    daemon = name_owner(bus, DAEMON_NAME)
    if daemon is None:
        print("skip: playerctld is not running — there is no mirror to exercise", file=sys.stderr)
        return 2
    for player in real_players(bus):
        status = playback_status(bus, player)
        if status == "Playing":
            print(
                f"refusing to run: {player} is Playing; the shell's exclusive-pause would reach it",
                file=sys.stderr,
            )
            return 2

    print(f"shell ({args.instance}): {shell}   daemon: {daemon}")
    hits = 0
    for i in range(args.runs):
        resume = i > 0 and not args.no_resume
        tag = f"{random.randrange(1000, 9999)}-{i}"
        print(f"\n--- run {i + 1}/{args.runs}  (probe tag {tag}{', with a pause/resume' if resume else ''})")
        commanded, lines = run_once(bus, shell, daemon, tag, resume)
        hits += commanded
        for line in lines:
            print(line)
        print(f"  => {'the shell commanded the probe' if commanded else 'no command from the shell'}")

    print()
    if hits:
        print(f"REPRODUCED: the shell sent a command to the probe in {hits} of {args.runs} run(s)")
        print("           (a Pause sent to the daemon's name is forwarded to the player it mirrors)")
        return 1
    print(f"NOT REPRODUCED: the shell sent no command to the probe in {args.runs} run(s)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
