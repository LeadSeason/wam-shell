import AstalMpris from "gi://AstalMpris?version=0.1"
import AstalApps from "gi://AstalApps"
import GioUnix from "gi://GioUnix?version=2.0"
import GLib from "gi://GLib?version=2.0"
import { Gtk } from "ags/gtk4"
import { Accessor, createBinding, createComputed, createState, onCleanup } from "gnim"
import { connect, disconnect, execAsync, idleAdd, timeoutAdd, sourceRemove } from "./metrics"
import Config from "../config"
import { hyprDispatch } from "./hyprDispatch"
import { cachedCover, downloadCover, isSmallCover } from "./coverArt"
import { upgradeSmallCover } from "./embeddedArt"
import { isBrowserThumb, recoverBrowserArt } from "./browserArt"
import { isFile } from "./utils"
import { registerDispose } from "./lifecycle"
import { createScrollCycler } from "./scrollCycle"
import { dedupePlayers } from "./mprisDedup"
import { createRecentStore, isExcludedPlayer, isScrubbedTitle } from "./mprisRecent"

// Shared MPRIS state + helpers, used by the QS media section and the
// panel media widget/popup.

const mpris = AstalMpris.get_default()

// perf harness (tests/perf/run.sh sets WAM_SHELL_NO_MPRIS=1): hide the
// live session's players so media counters (seek-scale connections,
// position timers) measure the code, not whatever happens to be
// playing on the developer's session (#58)
const hidePlayers = GLib.getenv("WAM_SHELL_NO_MPRIS") === "1"

const rawPlayers = createBinding(mpris, "players")

// one media session can own several MPRIS names — several bridges for
// the same mpv process, or a browser tab exposed by both the browser's
// native bridge and KDE's Plasma Browser Integration. Collapsing them
// is not cosmetic: an undeduped twin looks like "another player
// started" to the exclusive-pause hook further down, which then pauses
// the tab out from under itself. A name that is no player at all is
// dropped there too: the `playerctl` daemon's mirror of its active
// player, which forwards every command to that player — including the
// Pause this shell sends it when "another player" has started.
// Rules and rationale: lib/mprisDedup
export const players = rawPlayers.as(list => (hidePlayers ? [] : dedupePlayers(list)))

/** browsers scrub private-session metadata instead of hiding it: the
 *  track title arrives as an anonymized "<X> is playing media"
 *  placeholder — chromium sends "A site is playing media", firefox
 *  "Firefox is playing media" (english locale strings). treat it as
 *  no track at all — private windows must not surface in the UI */
const isEligible = (p: AstalMpris.Player) =>
    (p.title !== "" || p.playbackStatus !== AstalMpris.PlaybackStatus.STOPPED) &&
    !(Config.media.hidePrivateSessions && p.title.endsWith(" is playing media"))

/** eligible players for display (segment strip, switcher, tooltips).
 *  eligibility also changes with per-player title/status, which the
 *  manager's players list does not notify — the hooks below bump this
 *  version so dependents refresh.
 *  NOTE: imperative readers (pick, cycle) should read the source
 *  directly — players.peek().filter(isEligible) — not this accessor. */
// bumped with an explicit value, never bumpElig(): a no-arg call sets
// the state to undefined, and gnim skips the notification when the value
// has not changed — so the FIRST bump fired and every one after it was
// silently dropped, leaving eligiblePlayers stuck on a stale list
const [eligVersion, bumpElig] = createState(0)
export const eligiblePlayers = createComputed(() => {
    const list = players()
    eligVersion() // eligibility bumps re-run this without touching `players`
    return list.filter(isEligible)
})

// switcher order (popup PlayerSwitcher, QS segment strip): players that
// have played this session first, most recently played first —
// currently ineligible ones INCLUDED, which is the point (a browser tab
// paused long enough for chromium to clear its metadata fails
// isEligible and would drop out of the switchers while still one play
// away on the bus) — then eligible never-played players in bus order.
// With remember_players off this is exactly the eligible list.
// Private/scrubbed sessions never enter the memory (startedPlaying
// below), so they can only ever surface here by being eligible today.
const recentStore = createRecentStore<AstalMpris.Player>()
export const rememberedPlayers = createComputed(() => {
    const list = players()
    eligVersion() // eligibility flips re-run this (isEligible reads live title/status)
    if (!Config.media.rememberPlayers) return list.filter(isEligible)
    const notExcluded = (p: AstalMpris.Player) =>
        !isExcludedPlayer(p, Config.media.rememberExcluded)
    return recentStore.ordered(list, notExcluded, p => isEligible(p) && notExcluded(p))
})

// forget sources armed from click handlers. The update tears the
// clicked row down under the pointer, so it must not run mid-dispatch —
// the same crossing-event hazard that got the banner removals deferred
// one idle turn (lib/notifd). Tracked and cleared in dispose, like
// every deferred source.
const forgetSources = new Set<number>()

/** drop a player from the media UI outright (middle-click on the card
 *  or a switcher row): strip, popup and the card itself stop listing
 *  or showing it, and it is PAUSED — a removed player must not keep
 *  playing with no card left to stop it. The next PLAYING transition
 *  (in the app itself) un-hides and re-remembers it. The pause is a
 *  dbus call, not a widget mutation, so it happens right here in the
 *  click handler; the UI teardown is deferred one idle turn below —
 *  the same crossing-event hazard that got the banner removals
 *  deferred applies to it. */
export function forgetRecentPlayer(p: AstalMpris.Player) {
    // remember_players off: the media UI is eligibility-only and the
    // tooltips do not offer removal — and it must not be available
    // anyway, because the un-hide path is startedPlaying's bump, which
    // is gated on the same flag: a hide here would outlive the session
    // with no way back
    if (!Config.media.rememberPlayers) return
    p.pause()
    const src = idleAdd("mpris:recentForget", GLib.PRIORITY_DEFAULT_IDLE, () => {
        forgetSources.delete(src)
        recentStore.forget(p)
        // pick() must re-run now that the player is hidden: if it owned
        // the card, the card moves to the next player — or disappears
        // when none is left. Removal is from the card as much as from
        // the switchers
        pick()
        bumpElig(eligVersion.peek() + 1)
        return GLib.SOURCE_REMOVE
    })
    if (src) forgetSources.add(src)
}

// the player shown everywhere: sticky — stays on the current player
// until it goes away or another player starts playing (the most recent
// one wins). A manual pick via the popup switcher or scroll cycling
// overrides until that player goes
const [activePlayer, setActivePlayer] = createState<AstalMpris.Player | null>(null)
const [overridePlayer, setOverride] = createState<AstalMpris.Player | null>(null)

export { activePlayer }

/** pin a specific player (popup switcher); null returns to auto-pick */
export function overrideActivePlayer(player: AstalMpris.Player | null) {
    setOverride(player)
    pick()
}

/** cycle the active player through the eligible ones (scroll on the
 *  panel pill); a no-op with fewer than two. Forgotten players
 *  (recentStore) are not cycled to — removal is removal */
export function cycleActivePlayer(direction: 1 | -1) {
    const eligible = players.peek().filter(p => isEligible(p) && !recentStore.isHidden(p))
    if (eligible.length < 2) return
    const current = activePlayer.peek()
    const i = current ? eligible.indexOf(current) : -1
    const next = eligible[(i + direction + eligible.length) % eligible.length]
    overrideActivePlayer(next)
}

/** cycle on scroll: switches once per accumulated wheel notch, and at
 *  most once per 300ms so a touchpad flick cannot chain-switch. The
 *  accumulator itself lives in lib/scrollCycle — the GPU switcher in
 *  the power pane runs the same gesture */
export const scrollActivePlayer = createScrollCycler(cycleActivePlayer)

/** play/pause from shell buttons: pauses all other players
 *  synchronously first — the playback-status hook does the same
 *  reactively, but only after a bus round-trip, so a beat of double
 *  output would slip through */
export function playPauseExclusive(player: AstalMpris.Player) {
    if (player.playbackStatus !== AstalMpris.PlaybackStatus.PLAYING) {
        for (const p of players.peek()) {
            if (p !== player && p.playbackStatus === AstalMpris.PlaybackStatus.PLAYING) {
                p.pause()
            }
        }
    }
    player.play_pause()
}

// ---------------------------------------------------------------- loop
//
// The loop control is a THREE-state cycle drawn on one button, which is
// only usable if the button says which of the three it is in. It used to
// draw media-playlist-repeat for all of them, with an "active" tint that
// was identical for Track and Playlist — so the two modes that actually
// differ were the two you could not tell apart, and the only way to find
// out was to click through and listen.
//
// One definition here rather than one per surface: the cycle was already
// written out twice, identically, in mediaPopup and MediaSection, which
// is the shape that lets two views of one control drift apart.

/** the icon for a loop mode — Track gets the glyph with the "1" on it */
export function loopIcon(loop: AstalMpris.Loop): string {
    return loop === AstalMpris.Loop.TRACK
        ? "media-playlist-repeat-song-symbolic"
        : "media-playlist-repeat-symbolic"
}

/** what the mode is called, for the tooltip: the glyphs differ by a
 *  single small numeral, which is not much to go on at 16px */
export function loopLabel(loop: AstalMpris.Loop): string {
    switch (loop) {
        case AstalMpris.Loop.TRACK:
            return "Repeat: this track"
        case AstalMpris.Loop.PLAYLIST:
            return "Repeat: playlist"
        default:
            return "Repeat: off"
    }
}

/** is looping engaged at all — the accent cue both surfaces paint */
export function loopActive(loop: AstalMpris.Loop): boolean {
    return loop === AstalMpris.Loop.TRACK || loop === AstalMpris.Loop.PLAYLIST
}

/** advance the cycle: none → track → playlist → none */
export function cycleLoop(player: AstalMpris.Player) {
    switch (player.loopStatus) {
        case AstalMpris.Loop.NONE:
            player.loopStatus = AstalMpris.Loop.TRACK
            break
        case AstalMpris.Loop.TRACK:
            player.loopStatus = AstalMpris.Loop.PLAYLIST
            break
        default:
            player.loopStatus = AstalMpris.Loop.NONE
    }
}

// app database for the fuzzy name match, built on first use
let appDb: AstalApps.Apps | null = null

/** resolve a player to its window's wm class via the desktop entry
 *  database ("Brave" -> "brave-browser", "VLC media player" -> "vlc") */
function resolveWmClass(player: AstalMpris.Player): string | null {
    const names = [player.entry, player.identity]
        .filter((n): n is string => !!n)
        .map(n => n.replace(/\.desktop$/, "").toLowerCase())

    // desktop entry by id, like the icon resolver does; the -browser
    // suffix catches identities like "Brave". a shadowing user entry
    // (~/.local/share/applications/mpv.desktop) may lack
    // StartupWMClass — then the entry id itself is the best class guess
    for (const n of names) {
        const app =
            GioUnix.DesktopAppInfo.new(`${n}.desktop`) ??
            GioUnix.DesktopAppInfo.new(`${n}-browser.desktop`)
        if (app) return app.get_startup_wm_class() ?? n
    }

    // fuzzy fallback: app name match in the app database
    if (!appDb) appDb = new AstalApps.Apps()
    for (const app of appDb.get_list()) {
        const wm = app.get_wm_class()
        if (!wm) continue
        const appName = app.get_name()?.toLowerCase()
        for (const n of names) {
            if (appName === n) return wm
        }
    }
    return null
}

/** raise/focus the player's window. MPRIS Raise only works when the
 *  player reports CanRaise (firefox) — brave and mpv report false and
 *  no-op (vlc lies yet complies). when CanRaise is false, focus the
 *  window through the compositor instead */
export function raisePlayer(player: AstalMpris.Player) {
    if (player.canRaise) return player.raise()
    // no shell anywhere below (argv exec), but the class is still
    // interpolated into hyprctl lua / swaymsg criteria syntax — the
    // sanitize guards THOSE parsers (quotes, ';', brackets would
    // otherwise break out of the match string into new commands)
    const wmClass = resolveWmClass(player)?.replace(/[^a-zA-Z0-9._-]/g, "")
    if (!wmClass) {
        console.warn(`raisePlayer: no wm class resolved for "${player.identity}"`)
        return player.raise() // a no-op for these, but costs nothing
    }
    if (Config.desktopSession === "hyprland") {
        // both grammars, because which one works depends on the
        // Hyprland version — see lib/hyprDispatch
        hyprDispatch(`hl.dsp.focus({ window = "class:^(?i)${wmClass}$" })`, [
            "focuswindow",
            `class:^(?i)${wmClass}$`,
        ]).catch(e => console.warn("raisePlayer:", e))
    } else if (Config.desktopSession === "sway" || Config.desktopSession === "i3") {
        const msg = Config.desktopSession === "sway" ? "swaymsg" : "i3-msg"
        // app_id covers wayland-native, class covers X11/XWayland
        execAsync([msg, `[app_id="${wmClass}"] focus; [class="${wmClass}"] focus`]).catch(e =>
            console.warn("raisePlayer:", e),
        )
    } else {
        player.raise()
    }
}

// Shared player-hook registry: every consumer registers one hook
// instead of running its own add/release loop over the player list
// (active-player tracking below and the osd media trigger both need
// it). The release fn a hook returns runs when the player quits —
// subscriptions keep dead players alive (browsers spawn one per tab).
type PlayerHook = (p: AstalMpris.Player) => (() => void) | void
const playerHooks = new Set<PlayerHook>()
// releases are tagged with their hook so a single hook can unregister
// (and dispose can run all of them)
const hookedPlayers = new Map<AstalMpris.Player, { hook: PlayerHook; release: () => void }[]>()

function syncPlayers() {
    const list = players.peek()
    for (const [p, entries] of hookedPlayers) {
        if (!list.includes(p)) {
            for (const e of entries) e.release()
            hookedPlayers.delete(p)
        }
    }
    for (const p of list) {
        if (hookedPlayers.has(p)) continue
        const entries: { hook: PlayerHook; release: () => void }[] = []
        for (const hook of playerHooks) {
            const release = hook(p)
            if (release) entries.push({ hook, release })
        }
        hookedPlayers.set(p, entries)
    }
    bumpElig(eligVersion.peek() + 1)
}
const unsubSyncPlayers = players.subscribe(syncPlayers)
// gnim subscribe does not fire on subscription: hook the players that
// already exist at shell start, or their status/title changes never
// reach pick() and the exclusive-playback hook
syncPlayers()

/** run `hook` for every current and future player; the fn it returns
 *  runs when that player quits. returns an unregister fn: drops the
 *  hook and releases it from every currently hooked player */
export function hookPlayers(hook: PlayerHook): () => void {
    playerHooks.add(hook)
    // backfill players already hooked by earlier registrations
    for (const [p, entries] of hookedPlayers) {
        const release = hook(p)
        if (release) entries.push({ hook, release })
    }
    return () => {
        playerHooks.delete(hook)
        for (const entries of hookedPlayers.values()) {
            for (let i = entries.length - 1; i >= 0; i--) {
                if (entries[i].hook !== hook) continue
                entries[i].release()
                entries.splice(i, 1)
            }
        }
    }
}

// -------------------------------------------------- playing workspaces
//
// The workspace widgets mark the workspace holding a playing player's
// window. MPRIS knows nothing of workspaces, so the bridge is the wm
// class PLUS the window title: resolveWmClass's desktop-entry match
// narrows it to the app ("Brave" -> "brave-browser"), but a browser has
// a window on every other workspace and only one of them is making
// noise — the playing window is the one whose title carries the track
// (youtube tabs are titled after the video, spotify after the song).
export interface PlayingPlayer {
    /** wm class, lowercased — compositors and desktop entries disagree
     *  on casing often enough (org.foo.Bar vs bar) */
    wmClass: string
    /** track title, "" when the player does not report one */
    title: string
}

const [playingPlayers, setPlayingPlayers] = createState<PlayingPlayer[]>([])
export { playingPlayers }

// pulse for the workspace playing highlight: a CSS transition rounds
// each flip of the `beat` class into a fade, so the tint breathes at
// the user tempo (`playing_pulse_ms`) — shared so N bars (one per
// monitor) do not run N timers. BOUNDED, and this is not an
// optimization nicety: a heartbeat that toggles for as long as any
// player reports Playing is a never-settling frame clock. The fade
// back-to-back with the next flip animates background-color every
// single frame, on an always-mapped bar, indefinitely — measured at
// ~7% kernel CPU (GL submit ioctls, zero user time) on a two-minute
// old shell with a background tab playing, plus the compositor
// recompositing both bars at full refresh (issue #338); it GROWS with
// uptime because every frame walks a heap whose cold pages collect
// refaults. So the beat runs only when attention is needed — playback
// started, moved tracks, or switched players — then rests: the steady
// .playing tint alone says "sound comes from there".
const PULSE_MS = 2000 // how long the change-pulse beats before resting

const [playingPulse, setPlayingPulse] = createState(false)
export { playingPulse }
let pulseTimer = 0
let pulseTicks = 0

function stopPulse() {
    if (pulseTimer) {
        sourceRemove(pulseTimer)
        pulseTimer = 0
    }
    setPlayingPulse(false)
}

// changed = the playing set actually changed (playback started or
// resumed, track change, player switch). Re-fires with the same set
// must not extend the beat — a timer that re-arms itself on every
// status event is the leak this replace exists to stop.
const syncPulse = (changed: boolean) => {
    if (playingPlayers.peek().length === 0) {
        stopPulse()
        return
    }
    if (!changed) return
    pulseTicks = Math.max(2, Math.round(PULSE_MS / Config.workspaces.playingPulseMs))
    if (pulseTimer) return // mid-beat: extending the ticks is enough
    setPlayingPulse(true)
    pulseTicks -= 1
    pulseTimer = timeoutAdd(
        "mpris:playingPulse",
        GLib.PRIORITY_DEFAULT,
        Config.workspaces.playingPulseMs,
        () => {
            if (--pulseTicks <= 0) {
                pulseTimer = 0
                setPlayingPulse(false)
                return GLib.SOURCE_REMOVE
            }
            setPlayingPulse(!playingPulse.peek())
            return GLib.SOURCE_CONTINUE
        },
    )
}

// resolved once per player: a player's class does not change, and the
// desktop-entry lookup is not worth repeating on every play/pause
const wmClassCache = new Map<AstalMpris.Player, string | null>()

const refreshPlayingPlayers = () => {
    const out: PlayingPlayer[] = []
    for (const p of players.peek()) {
        // ineligible players (private sessions) must not surface in the
        // UI — a marker on their workspace is still surfacing them
        if (!isEligible(p) || p.playbackStatus !== AstalMpris.PlaybackStatus.PLAYING) continue
        if (!wmClassCache.has(p)) wmClassCache.set(p, resolveWmClass(p))
        const wm = wmClassCache.get(p)
        if (wm) out.push({ wmClass: wm.toLowerCase(), title: p.title ?? "" })
    }
    const prev = playingPlayers.peek()
    const changed =
        out.length !== prev.length ||
        out.some((p, i) => p.wmClass !== prev[i].wmClass || p.title !== prev[i].title)
    if (changed) setPlayingPlayers(out)
    syncPulse(changed)
}

// window/tab titles decorate the track title ("Video - YouTube",
// "(3) Video"), and chromium truncates long ones with an ellipsis —
// compare on a normalized core, either direction
const normTitle = (s: string) =>
    s
        .toLowerCase()
        .replace(/…|\.{3,}/g, " ")
        .replace(/\s+/g, " ")
        .trim()

/** track title vs window title, normalized, containment either way */
export function titlesMatch(trackTitle: string, windowTitle: string): boolean {
    const track = normTitle(trackTitle)
    const win = normTitle(windowTitle)
    return !!track && !!win && (win.includes(track) || track.includes(win))
}

/** does this window belong to a playing player? The class must match,
 *  and the window title must carry the track title — a bare class
 *  match lights every window of the browser, which is all of them.
 *  When the title gives no answer (the player reports none, or the
 *  media title is not the window title — streaming sites name the
 *  EPISODE while the tab says the series, and a background tab shows
 *  in no window title at all), the only compositor-level guess is the
 *  most recently focused window of that class. The guess is valid
 *  only while the title TRULY has no answer: when another window of
 *  the class did match the track, callers must pass
 *  mostRecentOfClass=false, or the window that held focus lights up
 *  next to the real one (a silent workspace move leaves focus — and
 *  the fallback — on the workspace the playing window just left). */
export function matchesPlayingWindow(
    list: PlayingPlayer[],
    wmClass: string,
    windowTitle: string,
    mostRecentOfClass: boolean,
): boolean {
    const cls = wmClass.toLowerCase()
    return list.some(p => {
        if (p.wmClass !== cls) return false
        if (titlesMatch(p.title, windowTitle)) return true
        return mostRecentOfClass
    })
}

hookPlayers(p => {
    // title too: eligibility turns on it (private-session scrubbing),
    // and the window match needs the current track title
    const off = createBinding(p, "playbackStatus").subscribe(refreshPlayingPlayers)
    const offTitle = createBinding(p, "title").subscribe(refreshPlayingPlayers)
    return () => {
        off()
        offTitle()
        wmClassCache.delete(p)
        // a player that quits while playing must drop out of the list
        refreshPlayingPlayers()
    }
})
// players load async, so the initial refresh usually sees an empty
// list; re-run when it fills (and when the dedup filter reshapes it)
const unsubPlayingList = players.subscribe(refreshPlayingPlayers)
refreshPlayingPlayers()

function pick() {
    const override = overridePlayer.peek()
    // forgotten players (middle-click removal) are not picked either:
    // removal is from the card as much as from the switchers — a
    // removed player that stays eligible would otherwise keep owning
    // the card. It returns via startedPlaying (bump clears the hidden
    // set) the next time it actually plays
    const eligible = players.peek().filter(p => isEligible(p) && !recentStore.isHidden(p))
    // release pins on players that went away instead of retaining them
    if (override && !eligible.includes(override)) setOverride(null)
    if (lastPlaying && !eligible.includes(lastPlaying)) lastPlaying = null
    // the most recently started player wins over one that has been
    // playing all along ("a video was playing in firefox, then one was
    // started in brave" -> brave takes over)
    const playing =
        lastPlaying &&
        eligible.includes(lastPlaying) &&
        lastPlaying.playbackStatus === AstalMpris.PlaybackStatus.PLAYING
            ? lastPlaying
            : eligible.find(p => p.playbackStatus === AstalMpris.PlaybackStatus.PLAYING)
    const current = activePlayer.peek()
    setActivePlayer(
        override && eligible.includes(override)
            ? override
            : // stick with the current player: only switch away when it
              // went away or ANOTHER player started playing (pausing
              // must not flip to the next eligible player)
              current && eligible.includes(current) && (!playing || playing === current)
              ? current
              : (playing ?? eligible[0] ?? null),
    )
}

// the player that most recently entered PLAYING state
let lastPlaying: AstalMpris.Player | null = null

/** `p` just started playing: it takes over as the active player, and
 *  exclusive playback pauses everything else. Callers gate on
 *  isEligible — browsers keep an MPRIS player alive for muted/background
 *  tabs (and for scrubbed private sessions) that flip in and out of
 *  PLAYING with no user intent, and letting one of those in here meant
 *  real playback (Spotify, mpv) got paused out from under the user by a
 *  phantom tab */
function startedPlaying(p: AstalMpris.Player) {
    lastPlaying = p
    // remember for the switchers (lib/mprisRecent). Callers gate on
    // isEligible; the scrub check here is the one exclusion eligibility
    // does NOT imply — with hide_private_sessions off a private session
    // is eligible, and it must still never enter the memory. The bump
    // re-sorts rememberedPlayers: the recency map is not tracked, so
    // nothing else would re-run that computed.
    if (Config.media.rememberPlayers && !isScrubbedTitle(p.title)) {
        recentStore.bump(p)
        bumpElig(eligVersion.peek() + 1)
    }
    // a newly playing player always takes over, even from a
    // scroll-pinned one
    if (overridePlayer.peek() !== p) setOverride(null)
    // exclusive playback wherever playback starts from — shell
    // buttons, the player's own UI or playerctl: pause the rest
    for (const other of players.peek()) {
        if (other !== p && other.playbackStatus === AstalMpris.PlaybackStatus.PLAYING) {
            other.pause()
        }
    }
}

// A player appearing on the bus ALREADY playing counts as having started
// to play — the status subscription below cannot see it. astal appends a
// player to the manager's list on notify::available, i.e. only once its
// proxy has synced its properties, so one that was playing by then never
// emits a playbackStatus transition and the subscription has nothing to
// fire on. Exclusive playback missed that case entirely: launching mpv
// while a browser tab was playing left both of them sounding.
//
// Except during startup, when astal enumerates everything that was
// ALREADY running before the shell existed (its init() lists the bus and
// adds every org.mpris.MediaPlayer2.* name it finds). Those must be
// adopted silently — treating them as "just started" would mean the
// shell pauses whatever the user had going every time it starts, and a
// restart is not a request to stop the music. The window covers that
// enumeration burst; the cost is that playback started within it is
// adopted rather than made exclusive.
//
// Read off the clock rather than armed as a timer: nothing has to HAPPEN
// when the window closes, so a source that exists only to flip a bool is
// one more thing to own, dispose and leak. (It also showed up in the
// perf harness's startup sample as a live timer the base leg had not.)
const ADOPT_GRACE_MS = 2500
const startedAt = GLib.get_monotonic_time() / 1000
const adopting = () => GLib.get_monotonic_time() / 1000 - startedAt < ADOPT_GRACE_MS

const unsubPick = players.subscribe(pick)
hookPlayers(p => {
    const status = createBinding(p, "playbackStatus").subscribe(() => {
        bumpElig(eligVersion.peek() + 1)
        if (p.playbackStatus === AstalMpris.PlaybackStatus.PLAYING && isEligible(p)) {
            startedPlaying(p)
        }
        pick()
    })
    const title = createBinding(p, "title").subscribe(() => {
        bumpElig(eligVersion.peek() + 1)
        pick()
    })
    if (!adopting() && p.playbackStatus === AstalMpris.PlaybackStatus.PLAYING && isEligible(p)) {
        startedPlaying(p)
        pick()
    }
    return () => {
        status()
        title()
    }
})
pick()

// convention for lib modules with long-lived sources, even though the
// shell never calls it today: one place that tears everything down
export function dispose() {
    unsubSyncPlayers()
    unsubPick()
    unsubPlayingList()
    stopPulse()
    recentStore.clear()
    for (const src of forgetSources) sourceRemove(src)
    forgetSources.clear()
    for (const [p, entries] of hookedPlayers) {
        for (const e of entries) e.release()
        hookedPlayers.delete(p)
    }
    playerHooks.clear()
}

// GTK css can only load local files; remote (http) cover art is
// downloaded once into the cache dir and the local copy is used
// (downloadCover handles dedup, timeouts and partial files)

/** cover art url as a state, re-resolving when the track changes.
 *  The binding subscription is tied to the calling component's scope. */
export function coverState(player: AstalMpris.Player): Accessor<string> {
    const art = createBinding(player, "artUrl")
    const cover = createBinding(player, "coverArt")
    const title = createBinding(player, "title")
    const [local, setLocal] = createState("")

    // astal's coverArt is only its OWN cache of artUrl, fetched at
    // whatever size the player happened to publish — which is 320px far
    // more often than not. Reading it was quietly making artCandidates
    // dead code: every url arrived already resolved to a local path, so
    // nothing ever asked a cdn for the size the backdrop actually
    // needs, and the backdrop blurred (isSmallCover) on art that had a
    // bigger version one request away. Resolve artUrl ourselves, and
    // keep coverArt as the fallback for the schemes it handles and we
    // do not (data:image, and players that only expose a local file).
    // For a deliberately capped thumbnail whose track file we can still
    // name (xesam:url), maybeUpgradeFromFile digs the embedded art out
    // of the file itself.
    const fallback = () => {
        const url = cover.peek()
        if (!url) return ""
        // astal gives bare paths (no file:// scheme) for local art, and
        // does not re-check the file is still there. Chromium deletes
        // its temp thumbnails on track change, so a dead path would
        // render as a blank card that is not even styled as one:
        // isSmallCover reads false for a missing file, so it loses the
        // blur AND the noArt gradient
        if (url.startsWith("/")) return isFile(url) ? `file://${url}` : ""
        return url
    }

    // the title the recovery has already upgraded the art for, AND the
    // art url it was upgraded from. Chromium re-emits its thumbnail path
    // on its own schedule, and update() would otherwise put the 150px
    // copy back over the recovered full-size one — the same track
    // blurring and unblurring on every notify. But the guard must only
    // hold while the art on the bus IS the one the upgrade was derived
    // from: when a site's artwork is a video frame it does not exist
    // until the video decodes, so the new title arrives while mpris
    // still reports the PREVIOUS track's thumb — match that stale thumb
    // and the old art pins itself to the new title. A changed art url
    // means new pixels: the old upgrade no longer applies.
    let upgradedFor: string | null = null
    let upgradedFrom: string | null = null

    // players that cap their published art (Telegram encodes its 320px
    // thumbnail as a data: url, so neither the cdn rewrites above nor the
    // browser-art recovery can help) sometimes still name the source file
    // in xesam:url — pull the embedded cover at full size and swap it in
    // when what we have renders small. gated on isSmallCover so the tag
    // parse only runs when it can actually matter; the swap no-ops when
    // the embedded art is missing or no bigger than the published one
    let embeddedSwap: { from: string; to: string } | null = null
    const maybeUpgradeFromFile = (local: string) => {
        if (!local || !isSmallCover(local)) return
        const trackUrl = player.get_meta("xesam:url")?.deep_unpack<string>() ?? ""
        if (!trackUrl) return
        // the pair we resolved for must still be on screen when the
        // parse comes back
        const artAt = art.peek()
        const titleAt = title.peek()
        upgradeSmallCover(local, trackUrl)
            .then(path => {
                if (!path) return
                if (art.peek() !== artAt || title.peek() !== titleAt) return
                embeddedSwap = { from: local, to: `file://${path}` }
                setLocal(embeddedSwap.to)
            })
            .catch(e => console.warn("embedded art extraction failed:", e))
    }

    const update = () => {
        if (upgradedFor !== null && upgradedFor === title.peek() && cover.peek() === upgradedFrom)
            return
        // past the guard we are about to render whatever the player
        // currently reports, so the recovered art is no longer what is
        // on screen: leaving the title set would short-circuit the
        // update that switches BACK to it later and keep the other
        // track's cover
        upgradedFor = null
        upgradedFrom = null
        const url = art.peek() || ""
        if (!url.startsWith("http")) {
            let local = fallback()
            // a metadata re-emission (some players re-send it on seek)
            // would otherwise drop back to the small art for a frame
            // before the cached swap re-applies
            if (embeddedSwap && embeddedSwap.from === local && isFile(embeddedSwap.to.slice(7)))
                local = embeddedSwap.to
            setLocal(local)
            maybeUpgradeFromFile(local)
            return
        }

        const cached = cachedCover(url)
        if (cached) return setLocal(cached)
        // astal's copy is already downloaded far more often than not:
        // show it rather than the noArt gradient while the bigger one
        // is on its way
        setLocal(fallback())
        downloadCover(url)
            .then(path => {
                // a track change during the download must not let the
                // older cover overwrite the newer one
                if (art.peek() === url) setLocal(`file://${path}`)
            })
            .catch(e => console.warn("cover download failed:", e))
    }

    // chromium hands over art it already downscaled to 150px, so there
    // is no bigger version to ask a cdn for — but its history db knows
    // which page is playing: a youtube one names the full-size
    // thumbnail directly, a server-rendered one gives up its og:image.
    // The small copy is already on screen by now (update above ran
    // first): this only ever swaps in something better, and a miss
    // leaves what is there.
    //
    // A missed lookup is retried on a ramp that backs off but never
    // ends while the same track is playing. Retrying on the notify
    // storm would be useless: the whole storm lands within milliseconds
    // of the track starting, which is exactly when chrome has not
    // committed the history row yet — and it can stay uncommitted for
    // a LONG time (the db is read immutable=1, which skips the journal;
    // observed: a 5-hour video's visit row committed over an hour in).
    // So the ramp settles into a steady one lookup per few minutes — a
    // read-only sqlite query, gated by browserArt's per-title cooldown
    // so the concurrent coverState instances do not multiply it — until
    // the row shows up or the track changes.
    const RETRY_DELAYS_MS = [1500, 4000, 15000, 60000]
    const RETRY_STEADY_MS = 5 * 60 * 1000
    let attemptedTitle: string | null = null
    let retries = 0
    let retryTimer = 0

    const recover = () => {
        const artUrl = cover.peek()
        if (!artUrl || !isBrowserThumb(artUrl)) return
        const forTitle = title.peek()
        // a new track gets its own retry budget
        if (forTitle !== attemptedTitle) {
            attemptedTitle = forTitle
            retries = 0
        }
        // the pair we resolved for must still be the pair on screen when
        // the lookup and the download come back
        const stale = () => cover.peek() !== artUrl || title.peek() !== forTitle
        // chromium's own 150px copy, for the thumbnail tier of the
        // recovery (isBrowserThumb above guarantees a local path)
        const thumbPath = artUrl.startsWith("file://") ? artUrl.slice(7) : artUrl
        recoverBrowserArt(forTitle, thumbPath)
            .then(found => {
                if (stale()) return
                if (!found) return scheduleRetry()
                return downloadCover(found).then(path => {
                    if (stale()) return
                    upgradedFor = forTitle
                    upgradedFrom = artUrl
                    setLocal(`file://${path}`)
                })
            })
            .catch(e => console.warn("browser art recovery failed:", e))
    }

    const scheduleRetry = () => {
        if (retryTimer) return
        const delay = retries < RETRY_DELAYS_MS.length ? RETRY_DELAYS_MS[retries] : RETRY_STEADY_MS
        retries++
        retryTimer = timeoutAdd("mpris:artRetry", GLib.PRIORITY_DEFAULT_IDLE, delay, () => {
            retryTimer = 0
            recover()
            return GLib.SOURCE_REMOVE
        })
    }

    // one mpris metadata update arrives as a separate notify per
    // property, in no guaranteed order — chromium bundles them with
    // mpris:artUrl BEFORE xesam:title (within one dict — the art can
    // still lag the title by a beat when the artwork is a video frame
    // that only exists once the video decodes; the upgradedFrom half of
    // the guard covers that), and astal notifies as it applies.
    // update() reads the live title (the upgradedFor guard), so off the
    // art notify it applied the NEW art against the OUTGOING title: a
    // track change whose guard still matched was swallowed outright and
    // never re-ran (update was not subscribed to the title), leaving the
    // previous track's recovered art up until some later emission
    // happened to clear the guard and drop back to the 150px thumb.
    // Which of the two any emission did was pure dict order — the same
    // track showing blurred one moment and sharp the next. Both update
    // and recover therefore run coalesced onto one idle pass each, once
    // the whole dict has landed (recovering off the first notify would
    // also look the NEW art up under the OUTGOING title and briefly
    // show the previous track's cover).
    let pendingUpdate = 0
    const scheduleUpdate = () => {
        if (pendingUpdate) return
        pendingUpdate = idleAdd("mpris:artUpdate", GLib.PRIORITY_DEFAULT_IDLE, () => {
            pendingUpdate = 0
            update()
            return GLib.SOURCE_REMOVE
        })
    }
    let pending = 0
    const scheduleRecover = () => {
        if (pending) return
        pending = idleAdd("mpris:artRecover", GLib.PRIORITY_DEFAULT_IDLE, () => {
            pending = 0
            recover()
            return GLib.SOURCE_REMOVE
        })
    }

    onCleanup(art.subscribe(scheduleUpdate))
    onCleanup(cover.subscribe(scheduleUpdate))
    // a title-only change still invalidates the upgradedFor guard, so
    // update must hear it even when browser-art recovery is opted out
    onCleanup(title.subscribe(scheduleUpdate))
    onCleanup(() => {
        if (pendingUpdate) sourceRemove(pendingUpdate)
    })
    update()

    // opted out: no history lookups, retry timers or recover idles at
    // all, not just a lookup that returns early
    if (Config.media.recoverBrowserArt) {
        onCleanup(cover.subscribe(scheduleRecover))
        onCleanup(title.subscribe(scheduleRecover))
        onCleanup(() => {
            if (pending) sourceRemove(pending)
            if (retryTimer) sourceRemove(retryTimer)
        })
        scheduleRecover()
    }
    return local
}

export function formatTime(seconds: number): string {
    if (seconds < 0) seconds = 0
    const h = Math.floor(seconds / 3600)
    const m = Math.floor((seconds % 3600) / 60)
    const s = Math.floor(seconds % 60)
    return h > 0
        ? `${h}:${m.toString().padStart(2, "0")}:${s.toString().padStart(2, "0")}`
        : `${m}:${s.toString().padStart(2, "0")}`
}

export interface SmoothedPosition {
    accessor: Accessor<number>
    /** false while the true position is unknowable: firefox sometimes
     *  never reports Position, and for media that was already playing
     *  when the shell started there is no data source at all. becomes
     *  true on the first real position change, track change or user
     *  seek — the UI shows --:-- until then */
    known: Accessor<boolean>
    /** re-anchor the clock at a user-requested seek target */
    seekTo(value: number): void
}

/** playback position with a client-side clock. some players do not
 *  track Position at all (firefox reports it as 0 while playing), and
 *  online players apply SetPosition asynchronously, so the raw property
 *  is only trusted when it CHANGES: between changes the clock
 *  extrapolates from the last anchor at playback rate. the clock only
 *  runs while playing AND `active` (when given) holds — a hidden
 *  consumer must not wake the shell every second */
export function positionState(
    player: AstalMpris.Player,
    active?: Accessor<boolean>,
): SmoothedPosition {
    const raw = createBinding(player, "position")
    const [smooth, setSmooth] = createState(raw.peek())
    // a positive position at creation must have come from the player;
    // 0 tells nothing (true track start or a silent player)
    const [known, setKnown] = createState(raw.peek() > 0)

    let anchor = raw.peek()
    let anchorAt = GLib.get_monotonic_time() / 1e6
    const reanchor = (value: number) => {
        anchor = value
        anchorAt = GLib.get_monotonic_time() / 1e6
        setSmooth(value)
    }

    // 1s clock, only while playing and active: idle costs nothing
    let timer: number | null = null
    const startClock = () => {
        if (timer !== null) return
        timer = timeoutAdd("mpris:position", GLib.PRIORITY_DEFAULT, 1000, () => {
            setSmooth(anchor + (GLib.get_monotonic_time() / 1e6 - anchorAt))
            return GLib.SOURCE_CONTINUE
        })
    }
    const stopClock = () => {
        if (timer === null) return
        sourceRemove(timer)
        timer = null
    }

    const isOn = () =>
        player.playbackStatus === AstalMpris.PlaybackStatus.PLAYING &&
        (active ? active.peek() : true)
    const syncClock = () => {
        if (isOn()) {
            // resume from the frozen position, not from when the clock
            // last ticked — that would count the paused/hidden time
            anchor = smooth.peek()
            anchorAt = GLib.get_monotonic_time() / 1e6
            startClock()
        } else {
            stopClock()
        }
    }

    const unsubs = [
        // the raw property is only believed when it changes: a real
        // seek or a track transition (notify does not fire for an
        // unchanged value, and firefox keeps it at 0 forever)
        raw.subscribe(() => {
            setKnown(true)
            reanchor(raw.peek())
        }),
        // firefox never moves Position even across tracks; a new title
        // is the only track-change signal it gives. a fresh track
        // genuinely starts at the raw position (usually 0)
        createBinding(player, "title").subscribe(() => {
            setKnown(true)
            reanchor(raw.peek())
        }),
        createBinding(player, "playbackStatus").subscribe(syncClock),
    ]
    if (active) unsubs.push(active.subscribe(syncClock))
    syncClock()

    onCleanup(() => {
        unsubs.forEach(u => u())
        stopClock()
    })

    return {
        accessor: smooth,
        known,
        seekTo(value: number) {
            setKnown(true)
            reanchor(value)
        },
    }
}

/** last known positive track length. browser players can drop
 *  mpris:length from a mid-track metadata update (e.g. right after a
 *  seek) — or never send it at all (firefox) — which would flash the
 *  end time to 0:00 and collapse the seek range. resets on track
 *  change so a stale length never leaks into the next track */
export function lengthState(player: AstalMpris.Player): Accessor<number> {
    const length = createBinding(player, "length")
    const title = createBinding(player, "title")
    const [effective, setEffective] = createState(length.peek())
    let lastTitle = title.peek()
    const unsubs = [
        title.subscribe(() => {
            if (title.peek() !== lastTitle) {
                lastTitle = title.peek()
                setEffective(length.peek())
            }
        }),
        length.subscribe(() => {
            const l = length.peek()
            if (l > 0) setEffective(l)
        }),
    ]
    onCleanup(() => unsubs.forEach(u => u()))
    return effective
}

/** wire a Gtk.Scale as a seek bar for `player`: range follows the track
 *  length, the fill follows the position, drags seek. `onSeek` runs on
 *  every user-initiated change, before the position is set. */
export function bindSeekScale(
    self: Gtk.Scale,
    player: AstalMpris.Player,
    position: SmoothedPosition,
    onSeek?: (value: number) => void,
) {
    const length = lengthState(player)

    // when the player never reports a duration but can seek, use a
    // sliding window 2 min past the position: the proportion is a lie,
    // but the bar stays usable (backward seeks are exact)
    const end = () => {
        const l = length.peek()
        return l > 0 ? l : Math.max(60, position.accessor.peek() + 120)
    }

    // change-value fires only on user input (drag, keys, scroll), never
    // on set_value — so position ticks must yield for a while after the
    // last input instead of testing has_focus (keyboard focus, which
    // dragging does not imply: the tick would fight the drag mid-seek)
    let lastInputAt = 0
    const interacting = () => GLib.get_monotonic_time() / 1e6 - lastInputAt < 1.5

    const syncRange = () => self.set_range(0, end())
    syncRange()
    self.set_value(position.known.peek() ? Math.min(position.accessor.peek(), end()) : 0)

    const unsubs = [
        length.subscribe(syncRange),
        // an unknowable position shows an empty bar, not a wrong one
        position.known.subscribe(() => {
            self.set_value(position.known.peek() ? Math.min(position.accessor.peek(), end()) : 0)
        }),
        position.accessor.subscribe(() => {
            if (interacting() || !position.known.peek()) return
            syncRange() // keep the fallback window sliding
            self.set_value(Math.min(position.accessor.peek(), end()))
        }),
    ]
    const handler = connect(
        self,
        "change-value",
        (_s: Gtk.Scale, _scroll: unknown, value: number) => {
            if (!player.canSeek) return
            lastInputAt = GLib.get_monotonic_time() / 1e6
            onSeek?.(value)
            position.seekTo(value)
            player.position = value
        },
    )
    // the position unsubscribe also keeps the binding from notifying a
    // dead scale after unmount (#16)
    onCleanup(() => {
        unsubs.forEach(u => u())
        disconnect(self, handler)
    })
}

export default mpris

// tear-down entry point, run from app.tsx on shutdown (lib/lifecycle)
registerDispose("mpris", dispose)
