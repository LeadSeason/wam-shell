import { test, eq } from "./framework"
import { dedupePlayers, isProxyPlayer, type DedupablePlayer } from "../src/lib/mprisDedup"

/** a fake player; `pid` is what it publishes as kde:pid, not its own */
function player(busName: string, identity: string, title: string, pid?: number): DedupablePlayer {
    return {
        busName,
        identity,
        title,
        get_meta: key =>
            key === "kde:pid" && pid != null ? { deep_unpack: <T>() => pid as T } : null,
    }
}

const names = (list: DedupablePlayer[]) => list.map(p => p.busName)

const NATIVE = "org.mpris.MediaPlayer2.brave.instance18798"
const PBI = "org.mpris.MediaPlayer2.plasma-browser-integration"
// the extension owns a per-instance name too, suffixed with ITS OWN pid
const PBI_INSTANCE = "org.mpris.MediaPlayer2.plasma-browser-integration-19328"

test("dedupe: both Plasma Browser Integration names collapse into the native player", () => {
    // the shape a playing youtube tab actually puts on the bus: three
    // names, one tab. Titles differ — native carries the window's
    // tab-count and site suffix, the integration's is bare — so
    // identity+title alone never catches them
    const list = [
        player(NATIVE, "Brave", "(1) A Video - YouTube"),
        player(PBI, "Brave", "A Video ", 18798),
        player(PBI_INSTANCE, "Brave", "A Video ", 18798),
    ]
    eq(names(dedupePlayers(list)), [NATIVE])
})

test("dedupe: the integration survives when the native player is not on the bus", () => {
    // no .instance<pid> name to match against: the two integration
    // names are pure twins, so identity+title collapses them to one
    const list = [
        player(PBI, "Firefox", "A Video", 4242),
        player(PBI_INSTANCE, "Firefox", "A Video", 4242),
    ]
    eq(names(dedupePlayers(list)), [PBI])
})

test("dedupe: a player publishing its OWN pid is not its own duplicate", () => {
    const self = player("org.mpris.MediaPlayer2.kdeapp.instance777", "KDE App", "A Track", 777)
    eq(names(dedupePlayers([self])), ["org.mpris.MediaPlayer2.kdeapp.instance777"])
})

test("dedupe: one process, several bridge names, same identity and track", () => {
    const list = [
        player("org.mpris.MediaPlayer2.mpv.instance1234", "mpv", "A Track"),
        player("org.mpris.MediaPlayer2.mpv.instance-abc", "mpv", "A Track"),
        player("org.mpris.MediaPlayer2.mpv", "mpv", "A Track"),
    ]
    eq(names(dedupePlayers(list)), ["org.mpris.MediaPlayer2.mpv.instance1234"])
})

test("dedupe: genuinely different players are all kept", () => {
    const list = [
        player(NATIVE, "Brave", "(1) A Video - YouTube"),
        player(PBI, "Brave", "A Video ", 18798),
        player("org.mpris.MediaPlayer2.spotify", "Spotify", "A Song"),
        player("org.mpris.MediaPlayer2.mpv.instance999", "mpv", "A Clip"),
    ]
    eq(names(dedupePlayers(list)), [
        NATIVE,
        "org.mpris.MediaPlayer2.spotify",
        "org.mpris.MediaPlayer2.mpv.instance999",
    ])
})

test("dedupe: an unrelated kde:pid keeps the player", () => {
    // a KDE-native player on a bus with a browser: its pid matches no
    // .instance<pid> name, so it is nobody's duplicate
    const list = [
        player(NATIVE, "Brave", "(1) A Video - YouTube"),
        player("org.mpris.MediaPlayer2.elisa", "Elisa", "A Song", 5555),
    ]
    eq(names(dedupePlayers(list)), [NATIVE, "org.mpris.MediaPlayer2.elisa"])
})

// the `playerctl` daemon's own MPRIS name: a mirror of whichever player
// it considers active, forwarding every method call to that player
const SHADOW = "org.mpris.MediaPlayer2.playerctld"
// Telegram Desktop owns a name only while something is playing, and it
// shows up already Playing
const TELEGRAM = "org.mpris.MediaPlayer2.TelegramDesktop"

test("dedupe: the playerctld shadow is dropped, whichever player it mirrors", () => {
    // what a Telegram video puts on the bus while the daemon runs: the
    // video's own name and the daemon's mirror of it, both Playing. The
    // identities differ only because astal never updates the mirror's
    // Identity (see below), so identity+title cannot pair them — and two
    // Playing players are exactly what the exclusive-pause hook must
    // never see in one media session
    const video = player(TELEGRAM, "Telegram Desktop", "A Video")
    const mirror = player(SHADOW, "Brave", "A Video")
    eq(names(dedupePlayers([mirror, video])), [TELEGRAM])
    eq(names(dedupePlayers([video, mirror])), [TELEGRAM])
})

test("dedupe: a mirror that matches its player is dropped too", () => {
    // identity+title would collapse this pair on its own, but WHICH of
    // the two survives is list order — and a surviving mirror forwards
    // every command to whatever the daemon considers active, which is
    // not necessarily the player that was looked at
    const video = player(TELEGRAM, "Telegram Desktop", "A Video")
    const mirror = player(SHADOW, "Telegram Desktop", "A Video")
    eq(names(dedupePlayers([mirror, video])), [TELEGRAM])
})

test("dedupe: dropping the shadow leaves the player it was twinning", () => {
    // steady state with one browser on the bus: the mirror is Brave's
    // twin (it mirrored Brave when the shell started). Removing the
    // mirror must leave Brave, not an empty list
    const brave = player(NATIVE, "Brave", "(1) A Video - YouTube")
    const mirror = player(SHADOW, "Brave", "(1) A Video - YouTube")
    eq(names(dedupePlayers([mirror, brave])), [NATIVE])
    eq(names(dedupePlayers([brave, mirror])), [NATIVE])
})

test("dedupe: shadow, integration and native player in one list", () => {
    // each rule gets its own player: the mirror goes by name, the
    // integration by kde:pid, and the native player stays
    const native = player(NATIVE, "Brave", "(1) A Video - YouTube")
    const pbi = player(PBI, "Brave", "A Video ", 18798)
    const mirror = player(SHADOW, "Brave", "(1) A Video - YouTube")
    eq(names(dedupePlayers([mirror, native, pbi])), [NATIVE])
})

test("isProxyPlayer: the daemon's name and any instance suffix, nothing else", () => {
    eq(isProxyPlayer(SHADOW), true)
    eq(isProxyPlayer("org.mpris.MediaPlayer2.playerctld-1234"), true)
    eq(isProxyPlayer(NATIVE), false)
    eq(isProxyPlayer("org.mpris.MediaPlayer2.mpv"), false)
    eq(isProxyPlayer(TELEGRAM), false)
})
