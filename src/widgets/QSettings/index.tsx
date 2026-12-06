import Graphene from "gi://Graphene?version=1.0"
import GLib from "gi://GLib?version=2.0"
import AstalMpris from "gi://AstalMpris?version=0.1"

import { Astal, Gdk, Gtk } from "ags/gtk4"

import Tray from "./tray"
import Config from "../../config"
import CommandRegistry from "../../lib/requestHandler"
import { isPinned } from "../../lib/trayPinned"
import { acquireHyprsunsetWatch } from "../../lib/hyprsunset"
import { hideOnFocusLoss } from "../../lib/popupFocus"
import { closeOtherPopups, registerPopup } from "../../lib/exclusivePopups"
import { idleAdd, sourceRemove } from "../../lib/metrics"
import { pressable } from "../pressable"

import { createBinding, createState, onCleanup } from "gnim"
import { hookPlayers } from "../../lib/mpris"
import { ToggleSection } from "./toggleSection"
import { HeaderSection } from "./HeaderSection"
import { SliderSection } from "./SliderSection"
import { MediaSection, setQsVisible } from "./MediaSection"
import { WifiWidget, WifiSwitch } from "./toggleSection/wifi"
import { AirplaneModeRow } from "./toggleSection/miscToggles"
import { AudioPane } from "./toggleSection/audioPane"
import { WiredWidget, WiredSwitch } from "./toggleSection/wired"
import { BluetoothWidget, BtSwitch } from "./toggleSection/bluetooth"
import { PowerProfilesWidget } from "./toggleSection/powerProfile"
import { VpnPane, VpnSwitch } from "./toggleSection/vpnPane"
import { backends as vpnBackends, firstActiveId, vpnPaneName } from "../../lib/vpn"
import { AI_USAGE_PANE, AiUsagePane } from "./toggleSection/aiUsagePane"
import { refresh as refreshAiUsage } from "../../lib/aiUsage"

const registry = CommandRegistry.get_default()

function PaneHeader({
    title,
    onBack,
    trailing,
}: {
    title: string
    onBack: () => void
    trailing?: Gtk.Widget
}) {
    return (
        <box cssClasses={["paneHeader"]} spacing={5}>
            {/* back is its own small button (hover covers only icon +
            title, never the trailing switch): the gesture box must not
            hexpand, or it swallows switch clicks; the spacer pushes
            the switch right and takes no gesture */}
            <box cssClasses={["paneHeaderBack"]} spacing={5}>
                <Gtk.GestureClick button={1} {...pressable(onBack)} />
                <image iconName="go-previous-symbolic" />
                <label label={title} xalign={0} />
            </box>
            <box hexpand />
            {trailing}
        </box>
    )
}

// Fixed pixel sizing is a bet on the developer's monitor: 520px is
// half of a 1080p panel but three quarters of a 1366x768 one — and of
// a 1080p screen at 1.5x scale, which is 720 logical px. Derive both
// numbers from the smallest attached monitor instead, capped at what
// feels right on a large screen. Read once: a hotplugged monitor is
// not worth re-laying-out a popup for
function smallestMonitorHeight(): number {
    const monitors = Gdk.Display.get_default()?.get_monitors()
    let smallest = Infinity
    for (let i = 0; i < (monitors?.get_n_items() ?? 0); i++) {
        const geometry = (monitors!.get_item(i) as Gdk.Monitor).get_geometry()
        if (geometry.height > 0) smallest = Math.min(smallest, geometry.height)
    }
    // no monitors is impossible in practice; assume 1080p over crashing
    return Number.isFinite(smallest) ? smallest : 1080
}

const SCREEN_HEIGHT = smallestMonitorHeight()
// Only a fallback now: the real floor is the main pane's measured
// height (paneFloor below), and this stands in for the window or two
// before anything can be measured
const FALLBACK_PANE_HEIGHT = Math.min(520, Math.round(SCREEN_HEIGHT * 0.45))
// a long list scrolls inside its own pane rather than growing the
// popup. This is the build-time cap and the floor for it: once a pane
// switch has been drawn, the paneSettled subscription below raises the
// cap to what the card already occupies (floor minus the pane's
// chrome), so shorter-than-the-fold content uses the dead space under
// the card instead of scrolling next to it
const MAX_PANE_HEIGHT = Math.min(520, Math.round(SCREEN_HEIGHT * 0.5))

export default function QSettings() {
    const { TOP, BOTTOM, LEFT, RIGHT } = Astal.WindowAnchor
    let win: Astal.Window
    let contentBox: Gtk.Box
    // every pane that scrolls internally, so they can be reset on switch
    const paneScrollers: Gtk.ScrolledWindow[] = []
    let revealer: Gtk.Revealer
    let paneStack: Gtk.Stack | null = null
    let mainPane: Gtk.Box | null = null
    const [pane, setPane] = createState("main")

    // What a pane does when it comes up — a wifi scan, bluetooth
    // discovery, two pactl spawns for the audio pane, a mullvad query —
    // used to run BEFORE the stack changed child. Every pane subscribes
    // to `pane`, gnim notifies subscribers in subscription order, and
    // the panes are built before the stack that holds them, so the
    // click that opened the audio pane spent 24ms in pactl before
    // anything on screen moved. The panes watch this accessor instead:
    // the same value, delivered from a DEFAULT_IDLE source, which sits
    // below GDK's redraw priority — so the switch is drawn first and
    // the pane's I/O starts against a frame the user can already see.
    // Reading `pane` at fire time also coalesces a fast main -> wifi ->
    // main into one settle.
    const [paneSettled, setPaneSettled] = createState("main")
    let settleSource: number | null = null
    onCleanup(
        pane.subscribe(() => {
            if (settleSource !== null) return
            settleSource = idleAdd("qs:pane-settled", GLib.PRIORITY_DEFAULT_IDLE, () => {
                settleSource = null
                setPaneSettled(pane.peek())
                return GLib.SOURCE_REMOVE
            })
        }),
    )
    // the idle above outlives the subscription it was armed from
    onCleanup(() => {
        if (settleSource !== null) {
            sourceRemove(settleSource)
            settleSource = null
        }
    })

    // A pane's scroller should fill the CARD before it scrolls. The
    // fixed MAX_PANE_HEIGHT cap left dead space under any pane whose
    // content was taller than 520px but shorter than the floor the
    // stack is held at — the power pane's last tile row sat below the
    // scroll fold with a hand's width of blank under it. At settle time
    // the switch has already been drawn (the idle sits below redraw
    // priority), so the pane's chrome — header, the wifi pane's
    // airplane row — has a real height, and the cap can be exactly
    // "what the card already occupies minus the chrome": taller content
    // still scrolls, and the popup never grows.
    onCleanup(
        paneSettled.subscribe(() => {
            if (paneSettled.peek() === "main" || !win?.is_visible() || !paneStack) return
            const paneBox = paneStack.get_visible_child()
            if (!(paneBox instanceof Gtk.Box)) return
            let scroller: Gtk.ScrolledWindow | null = null
            let children = 0
            let chrome = 0
            for (let c = paneBox.get_first_child(); c; c = c.get_next_sibling()) {
                children++
                if (c instanceof Gtk.ScrolledWindow) scroller = c
                else chrome += c.get_height()
            }
            if (!scroller || children < 2) return
            chrome += paneBox.get_spacing() * (children - 1)
            const cap = paneBox.get_height() - chrome
            if (cap > 0) scroller.set_max_content_height(Math.max(MAX_PANE_HEIGHT, cap))
        }),
    )

    // The floor a short pane (wired, vpn) is held at, so navigating
    // settles the popup instead of yanking the floor out. It is the main
    // pane's OWN height, measured: a constant could only approximate it,
    // and every px it overshot by became dead space under the last card
    // whenever main came in shorter than the guess — which it does with
    // no player and no tray. Measured per switch rather than once, so
    // the media card coming and going is already accounted for.
    //
    // Cached: measuring is reliable while main is the stack's current
    // child (the common main -> pane switch), less so once it has been
    // switched away from, so keep the last good number. The popup always
    // opens on main, so by the first pane -> pane switch there is one.
    let mainHeight = 0
    function paneFloor(): number {
        const measured = mainPane?.measure(Gtk.Orientation.VERTICAL, Config.quicksettings.width)
        const natural = measured?.[1] ?? 0
        if (natural > 0) mainHeight = natural
        // an explicit min_height is a floor the user asked for, not a
        // ceiling on what the main pane actually needs
        return Math.max(mainHeight || FALLBACK_PANE_HEIGHT, Config.quicksettings.minHeight)
    }
    const toggleSection = ToggleSection({ onNavigate: setPane })
    // held only while the popup is on screen (see show/hide)
    let releaseHyprsunset: (() => void) | null = null

    function hide() {
        // Hide in the SAME tick, before the collapse repaints: the
        // revealer never animates on the way out, and its settled
        // zero-height allocation paints the media card ALONE — the
        // art's min-height survives the under-allocation that blanks
        // every other section — so Hyprland's layer fade-out replays
        // THAT buffer and the player ghosts for a few hundred ms after
        // close. Unmapping first keeps the last committed buffer the
        // full panel, which the compositor fade closes out cleanly.
        win.hide()
        // collapse while hidden, so the next show() plays the reveal
        revealer.set_reveal_child(false)
        setQsVisible(false)
        releaseHyprsunset?.()
        releaseHyprsunset = null
        toggleSection.reset()
        setPane("main")
    }

    // the notification center owns the same corner: only one of them can
    // usefully be on screen, so opening this closes that
    registerPopup("quicksettings", () => {
        if (win?.is_visible()) hide()
    })

    function show() {
        closeOtherPopups("quicksettings")
        // The sliders reflect external hyprsunset changes while they are
        // on screen — acquiring refreshes immediately and then keeps the
        // watch running, so a change made elsewhere shows up live rather
        // than only at open. Released on hide: nothing polls hyprsunset
        // while the popup is closed and nobody can see the value.
        if (!releaseHyprsunset) releaseHyprsunset = acquireHyprsunsetWatch()
        setQsVisible(true)
        // hide() resets the pane to main while the window is hidden, where
        // the switch deliberately does not touch layout (ghost frame, see
        // the pane subscription) — so the floor from the pane that was
        // open is still on the stack. Drop it here: main always sizes to
        // its own content, and this is the one moment a re-layout is free.
        if (paneStack) paneStack.heightRequest = -1
        win.present()
        revealer.set_reveal_child(true)
    }

    registry.register({
        name: ["qSettings", "quickSettings"],
        description: "Show QuickSettings",
        main: (argv: string[]) => {
            if (win) {
                if (!win.is_visible()) {
                    show()
                    return "QSettings, window show"
                } else {
                    hide()
                    return "QSettings, window hidden"
                }
            }
            return `QSettings, No window is defined, Maybe running on hyprland?
        Scratchpad is sway-specific`
        },
    })

    registry.register({
        name: ["qsPane"],
        description: "Open QuickSettings on a specific pane",
        help: `qsPane <main|wifi|bluetooth|wired|vpn|powerprofiles|audioOutput|audioInput|ai_usage>
  Shows the popup and switches to that pane — bind it in the
  compositor to open straight into wifi, or drive it from a script.
  An unknown name lands on main.
  VPN has one pane per backend ("vpn:mullvad"); a bare "vpn" opens
  the first detected one, so older keybinds keep working.`,
        main: (argv: string[]) => {
            if (!win) return "QSettings, no window"
            if (!win.is_visible()) show()
            const arg = argv[0] ?? "main"
            // resolve the legacy single-pane name at CALL time, not at
            // build time: which backend is detected can change while the
            // shell runs (an NM profile appears on its vendor app's
            // first connect)
            const target = arg === "vpn" ? vpnPaneName(firstActiveId()) : arg
            // gtk_stack_set_visible_child_name with a nonexistent child
            // warns and keeps the current pane — fall back to main
            const known = paneStack?.get_child_by_name(target) ? target : "main"
            setPane(known)
            return `QSettings, pane ${known}`
        },
    })

    registry.register({
        name: ["qSettingsShow"],
        description: "Show QuickSettings without toggling",
        main: () => {
            if (win && !win.is_visible()) {
                show()
                return "QSettings, window show"
            }
            return "QSettings, already visible"
        },
    })

    // playback starting means the user is done with the popup: they
    // pressed play in the media section, or a video started elsewhere
    // — either way, get out of the way of what they want to watch.
    // Only the transition INTO playing counts, so pausing from the
    // popup (and a player merely appearing paused) leaves it open
    function hideOnPlay(p: AstalMpris.Player) {
        if (p.playbackStatus !== AstalMpris.PlaybackStatus.PLAYING) return
        if (!win?.is_visible()) return
        hide()
    }

    // close on ESC
    function onKey(_e: Gtk.EventControllerKey, keyValue: number, _: number, mod: number) {
        if (keyValue === Gdk.KEY_Escape) {
            hide()
            return
        }
    }

    // close on click away
    function onClick(_e: Gtk.GestureClick, _: number, x: number, y: number) {
        const [, rect] = contentBox.compute_bounds(win)
        const position = new Graphene.Point({ x, y })

        if (!rect.contains_point(position)) {
            hide()
            return
        }
    }
    return (
        <window
            $={ref => {
                win = ref
                hideOnFocusLoss(win, hide)
                // one hook for every current and future player; the
                // registration lives as long as this window does (the
                // whole session), like the focus watcher above
                if (Config.quicksettings.hideOnMediaPlay)
                    hookPlayers(p => {
                        hideOnPlay(p) // a player that shows up already playing
                        return createBinding(p, "playbackStatus").subscribe(() => hideOnPlay(p))
                    })
            }}
            name="QSettings"
            class="QSettings"
            namespace={`${Config.instanceName}QSettings`}

            anchor={TOP | BOTTOM | LEFT | RIGHT}
            // Keep the overlay below the bar so bar widgets (volume scroll,
            // buttons) stay interactive while the popup is open
            marginTop={30}
            // ON_DEMAND, not EXCLUSIVE: the grab stole input from other
            // surfaces; focus loss closes the window instead (popupFocus)
            keymode={Astal.Keymode.ON_DEMAND}
        >
            <Gtk.EventControllerKey onKeyPressed={onKey} />
            <Gtk.GestureClick onPressed={onClick} />
            <revealer
                $={ref => (revealer = ref)}
                // one speed for the popup: opening and switching panes
                // are the same gesture from the user's side, and 200
                // here against 150 inside made the popup read slower
                // than the panes it holds
                transitionDuration={150}
                transition_type={Gtk.RevealerTransitionType.SLIDE_DOWN}
            >
                <box
                    $={ref => (contentBox = ref)}
                    valign={Gtk.Align.START}
                    halign={Gtk.Align.END}
                    orientation={Gtk.Orientation.VERTICAL}
                    cssClasses={["qSettings"]}
                    widthRequest={240}
                >
                    {/* the scrolled window pins the width: without it the
                    card's natural width is child-driven, and a wide
                    fallback font (missing Nerd Fonts) or long content
                    inflates the popup far past its design width */}
                    <Gtk.ScrolledWindow
                        vscrollbarPolicy={Gtk.PolicyType.AUTOMATIC}
                        hscrollbarPolicy={Gtk.PolicyType.NEVER}
                        propagateNaturalHeight
                        widthRequest={Config.quicksettings.width}
                    >
                        <stack
                            // No heightRequest here: a floor on the stack
                            // is a floor on the MAIN pane too, and main is
                            // the one pane that should always size to its
                            // own content. The floor is applied per switch
                            // below, to the short panes it was added for.
                            //
                            // each pane sizes to its own content: with
                            // vhomogeneous every pane inherited the
                            // tallest one, so a long wifi list left the
                            // main pane with a screen of dead space
                            // under the player. Tall panes cap
                            // themselves instead (scrollers below)
                            vhomogeneous={false}
                            // set the visible child after construction: as a prop it
                            // is applied before the named children exist, which makes
                            // Gtk warn about a missing child
                            $={self => {
                                paneStack = self
                                self.visibleChildName = "main"
                                // Not wrapped in onCleanup, unlike the
                                // pane subscription in the component
                                // body: this runs inside a widget-ref
                                // callback, which is not setup scope.
                                // Safe because QSettings is a
                                // session-lifetime singleton — one
                                // window, built once in app.tsx, never
                                // per-monitor and never rebuilt. If that
                                // ever changes, this leaks one
                                // subscription per rebuild with nothing
                                // to point at.
                                // subscribe callbacks receive no value, read it
                                pane.subscribe(() => {
                                    const target = pane.peek()
                                    // measure BEFORE the switch, while main
                                    // is still the current child
                                    const floor = target === "main" ? -1 : paneFloor()
                                    self.visibleChildName = target

                                    // a pane opens at its top: gtk scrolls
                                    // to whatever it decides to focus, which
                                    // landed the audio pane on its last
                                    // section with the rest above the fold.
                                    // Only while the popup is up: hide()
                                    // resets the pane right after win.hide(),
                                    // and touching an adjustment then forces
                                    // a re-layout that re-commits the layer
                                    // surface — the compositor keeps drawing
                                    // the last frame, which is the ghost pane
                                    // that stayed on screen after closing
                                    // — which is also why the floor is only
                                    // committed here: setting heightRequest
                                    // while hidden re-commits the surface
                                    // the same way. show() clears it instead
                                    if (!win?.is_visible()) return
                                    self.heightRequest = floor
                                    for (const sw of paneScrollers)
                                        sw.get_vadjustment()?.set_value(0)
                                })
                            }}
                            transitionType={Gtk.StackTransitionType.SLIDE_LEFT_RIGHT}
                            // the slide IS the answer to the click now that
                            // the pill paints its own press, so it is the
                            // whole remaining latency: 200ms read as the
                            // pane thinking about it
                            transitionDuration={150}
                        >
                            <box
                                $type="named"
                                name="main"
                                $={ref => (mainPane = ref)}
                                orientation={Gtk.Orientation.VERTICAL}
                                // uniform rhythm: 8px between the cards
                                // (sections are cards now — no separators)
                                spacing={8}
                            >
                                {/* header (battery, power, …) only on the main pane */}
                                <HeaderSection />
                                <SliderSection navigate={setPane} />
                                {toggleSection.widget}
                                {/* tray always above the player */}
                                {!Config.tray.onPanel && (
                                    <Tray
                                        filter={item => !isPinned(item)}
                                        iconSize={Config.tray.popupIconSize}
                                        pill
                                        spacing={2}
                                    />
                                )}
                                <MediaSection />
                            </box>
                            <box
                                $type="named"
                                name="wifi"
                                orientation={Gtk.Orientation.VERTICAL}
                                cssClasses={["pane"]}
                            >
                                <PaneHeader
                                    title="Wi-Fi"
                                    onBack={() => setPane("main")}
                                    trailing={<WifiSwitch />}
                                />
                                {/* airplane mode silences every radio:
                                it belongs above the networks it kills,
                                not as its own tile in the grid */}
                                <AirplaneModeRow />
                                <Gtk.ScrolledWindow
                                    $={self => paneScrollers.push(self)}
                                    vscrollbarPolicy={Gtk.PolicyType.AUTOMATIC}
                                    hscrollbarPolicy={Gtk.PolicyType.NEVER}
                                    propagateNaturalHeight
                                    maxContentHeight={MAX_PANE_HEIGHT}
                                >
                                    <WifiWidget pane={paneSettled} name="wifi" />
                                </Gtk.ScrolledWindow>
                            </box>
                            <box
                                $type="named"
                                name="bluetooth"
                                orientation={Gtk.Orientation.VERTICAL}
                                cssClasses={["pane"]}
                            >
                                <PaneHeader
                                    title="Bluetooth"
                                    onBack={() => setPane("main")}
                                    trailing={<BtSwitch />}
                                />
                                <Gtk.ScrolledWindow
                                    $={self => paneScrollers.push(self)}
                                    vscrollbarPolicy={Gtk.PolicyType.AUTOMATIC}
                                    hscrollbarPolicy={Gtk.PolicyType.NEVER}
                                    propagateNaturalHeight
                                    maxContentHeight={MAX_PANE_HEIGHT}
                                >
                                    <BluetoothWidget pane={paneSettled} name="bluetooth" />
                                </Gtk.ScrolledWindow>
                            </box>
                            {/* one pane per direction: a card's sink and
                            source share a description, so a combined
                            list read as two identical rows */}
                            <box
                                $type="named"
                                name="audioOutput"
                                orientation={Gtk.Orientation.VERTICAL}
                                cssClasses={["pane"]}
                            >
                                <PaneHeader title="Output" onBack={() => setPane("main")} />
                                <Gtk.ScrolledWindow
                                    $={self => paneScrollers.push(self)}
                                    vscrollbarPolicy={Gtk.PolicyType.AUTOMATIC}
                                    hscrollbarPolicy={Gtk.PolicyType.NEVER}
                                    propagateNaturalHeight
                                    maxContentHeight={MAX_PANE_HEIGHT}
                                >
                                    <AudioPane
                                        direction="output"
                                        pane={paneSettled}
                                        name="audioOutput"
                                    />
                                </Gtk.ScrolledWindow>
                            </box>
                            <box
                                $type="named"
                                name="audioInput"
                                orientation={Gtk.Orientation.VERTICAL}
                                cssClasses={["pane"]}
                            >
                                <PaneHeader title="Input" onBack={() => setPane("main")} />
                                <Gtk.ScrolledWindow
                                    $={self => paneScrollers.push(self)}
                                    vscrollbarPolicy={Gtk.PolicyType.AUTOMATIC}
                                    hscrollbarPolicy={Gtk.PolicyType.NEVER}
                                    propagateNaturalHeight
                                    maxContentHeight={MAX_PANE_HEIGHT}
                                >
                                    <AudioPane
                                        direction="input"
                                        pane={paneSettled}
                                        name="audioInput"
                                    />
                                </Gtk.ScrolledWindow>
                            </box>
                            <box
                                $type="named"
                                name="wired"
                                orientation={Gtk.Orientation.VERTICAL}
                                cssClasses={["pane"]}
                            >
                                <PaneHeader
                                    title="Wired"
                                    onBack={() => setPane("main")}
                                    trailing={<WiredSwitch />}
                                />
                                <WiredWidget pane={paneSettled} name="wired" />
                            </box>
                            {/* one pane per registered VPN backend, named
                            after it. Built for every backend, detected or
                            not: an undetected one is simply unreachable
                            (no pill navigates to it), and building them
                            all keeps every visibleChildName target
                            present, so a stale keybind can never ask the
                            stack for a child that does not exist */}
                            {vpnBackends.map(b => (
                                <box
                                    $type="named"
                                    name={vpnPaneName(b.id)}
                                    orientation={Gtk.Orientation.VERTICAL}
                                    cssClasses={["pane"]}
                                >
                                    <PaneHeader
                                        title={b.name}
                                        onBack={() => setPane("main")}
                                        trailing={<VpnSwitch backend={b} />}
                                    />
                                    <VpnPane
                                        backend={b}
                                        pane={paneSettled}
                                        name={vpnPaneName(b.id)}
                                    />
                                </box>
                            ))}
                            <box
                                $type="named"
                                name="powerprofiles"
                                orientation={Gtk.Orientation.VERTICAL}
                                cssClasses={["pane"]}
                            >
                                <PaneHeader title="Power Mode" onBack={() => setPane("main")} />
                                {/* the pane outgrew the shell's uniform
                                height (main): scroll inside the pane
                                instead of stretching the window and
                                leaving the main pane with dead space.
                                No propagateNaturalHeight, so the stack
                                keeps sizing to main */}
                                <Gtk.ScrolledWindow
                                    $={self => paneScrollers.push(self)}
                                    vscrollbarPolicy={Gtk.PolicyType.AUTOMATIC}
                                    hscrollbarPolicy={Gtk.PolicyType.NEVER}
                                    propagateNaturalHeight
                                    maxContentHeight={MAX_PANE_HEIGHT}
                                >
                                    <PowerProfilesWidget pane={paneSettled} name="powerprofiles" />
                                </Gtk.ScrolledWindow>
                            </box>
                            {/* the details pane behind the AI usage pill in
                                the toggles: every window with used, left,
                                counts and reset times. Only with
                                [ai_usage] enabled: an unknown pane name
                                lands on main, so a stale keybind is safe */}
                            {Config.aiUsage.enabled && (
                                <box
                                    $type="named"
                                    name={AI_USAGE_PANE}
                                    orientation={Gtk.Orientation.VERTICAL}
                                    cssClasses={["pane"]}
                                >
                                    <PaneHeader
                                        title="AI usage"
                                        onBack={() => setPane("main")}
                                        trailing={
                                            <button
                                                onClicked={refreshAiUsage}
                                                tooltipText="Refresh now"
                                            >
                                                <image iconName="view-refresh-symbolic" />
                                            </button>
                                        }
                                    />
                                    <Gtk.ScrolledWindow
                                        $={self => paneScrollers.push(self)}
                                        vscrollbarPolicy={Gtk.PolicyType.AUTOMATIC}
                                        hscrollbarPolicy={Gtk.PolicyType.NEVER}
                                        propagateNaturalHeight
                                        maxContentHeight={MAX_PANE_HEIGHT}
                                    >
                                        <AiUsagePane pane={paneSettled} />
                                    </Gtk.ScrolledWindow>
                                </box>
                            )}
                        </stack>
                    </Gtk.ScrolledWindow>
                </box>
            </revealer>
        </window>
    )
}
