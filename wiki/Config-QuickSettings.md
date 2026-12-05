# Quick Settings

The quick settings popup (audio, network, power, bluetooth panes) and
the bits of it that also show on the panel.

Section: `[quicksettings]`

| Key                       | Type          | Default | What it does                                                                                                                                                                                                                                                                                                           |
| ------------------------- | ------------- | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `width`                   | int (px)      | `440`   | Popup content width                                                                                                                                                                                                                                                                                                    |
| `show_battery_percentage` | bool          | `true`  | Percentage next to the battery icon on the panel                                                                                                                                                                                                                                                                       |
| `battery_blink`           | bool          | `true`  | Blink the panel battery icon while the battery is discharging                                                                                                                                                                                                                                                          |
| `show_device_names`       | bool          | `false` | Overlay the active input/output device name on the volume sliders                                                                                                                                                                                                                                                      |
| `show_stats`              | bool          | `false` | Performance stats tiles in the power mode pane: a Memory section (ram, swap), then root-fs storage/disk I/O/uptime under System, cpu utilization + load average in the CPU section, a GPU section, and network rates; collected only while the pane is open. Does not gate the chassis-fan tile (see below)            |
| `stats_on_panel`          | bool          | `false` | Resource utilization monitor on the panel: cpu/ram/gpu percentage, each with a sparkline, root-filesystem storage fill, plus ↓/↑ network rates. Every GPU gets a readout of its own. Clicking it opens the popup on the Power Mode pane                                                                                |
| `stats_interval`          | int (ms)      | `1000`  | Time between stat updates; lower is smoother graphs at higher cpu cost                                                                                                                                                                                                                                                 |
| `power_profile_on_panel`  | bool          | `true`  | Active power profile icon in the bar's quicksettings label                                                                                                                                                                                                                                                             |
| `hide_on_media_play`      | bool          | `true`  | Close the popup when a player starts playing; pausing leaves it open                                                                                                                                                                                                                                                   |
| `audio_meter`             | bool          | `true`  | Playback level bar under the default output device in the audio pane; runs a capture pipeline only while that pane is open                                                                                                                                                                                             |
| `mic_meter`               | bool          | `true`  | Same level bar under the default input device; opens the microphone while the Input pane is on screen (and only then) — set `false` to keep the output meter without the shell ever listening                                                                                                                          |
| `min_height`              | int (px)      | `0`     | The popup never shrinks below this when switching to a short pane (vpn, wired); `0` holds a short pane at the main pane's height; set a number only to hold short panes taller; never pads the main pane itself                                                                                                        |
| `show_avatar`             | bool          | `true`  | Avatar in the popup header                                                                                                                                                                                                                                                                                             |
| `avatar`                  | string (path) | `""`    | Absolute path to the avatar image, square crop ~96x96 recommended (`scripts/prepare-avatar.sh` resizes); empty uses the login avatar from AccountsService, falling back to the OS icon                                                                                                                                 |
| `battery_full_at`         | int (percent) | auto    | Charge cap the header ring treats as full; auto-detected from sysfs (`charge_control_end_threshold`) when exposed, else 100; set explicitly to override. At the cap the battery UI shows "on AC"/"charge limit" only while the adapter holds it there — a battery discharging at the cap shows the drain and time left |

## Panel privacy indicators

Three capture states put a privacy glyph in the panel cluster, none of
them config-gated — a privacy indicator you can switch off is not one:

- **Recording dot** (steady red) — the shell's own `record` is running.
- **Camera dot** (steady red) — an app is grabbing a real camera, a
  video call most commonly; the tooltip names the apps. Portal
  screencasts do not count: they grab a virtual source, not the
  camera. Apps in [[screenshare|Config-ScreenShare]] `ignore_apps`
  never light it. Chromium-family browsers (Brave, Chrome, Edge)
  default to grabbing the camera device directly, bypassing PipeWire
  entirely — those are caught too, by a slow `/proc` sweep for
  processes holding a `/dev/video*` device open. The sweep is keyed to
  call activity: the mic going live triggers an immediate check and
  keeps the checks eager while the mic stays live, so a call's camera
  lights within seconds; a camera grab outside a call takes up to
  ~20s to show. The sweep never names more than the holding process
  (`brave`), not the tab or site.
- **Microphone blink** (blinking red) — an app is recording a
  microphone, a muted mic included. The mic volume icon itself is the
  indicator, so it shows only while a microphone device exists, and
  hovering it names the recording apps, same as the camera dot.

All three ride the PipeWire capture watcher that also feeds the
screen-share mask, so they follow the audio/video graph as it changes
rather than polling.

The power mode pane also shows a memory-pressure warning (yellow, red
when severe) whenever the kernel's PSI reports tasks stalled on memory
for a sustained share of the last minute — the state behind "everything
feels sluggish". The warning names the three biggest memory residents
at that moment, so the culprit is visible at a glance. Not
config-gated; it only exists while there is pressure to report, and
needs a kernel with PSI on (the default).

Below that threshold, an elevated stall average — 2% or more of the
last minute — shows in the Memory section's RAM tile as `stalled N%`
(the used/total GB subtitle steps aside), so the climb toward the
warning is visible rather than arriving as a surprise. At rest the
subtitle is just the GB figures.

A second warning covers GPU memory: VRAM fill from the amdgpu sysfs
(`mem_info_vram_*`) or the nvidia-smi stream, plus amdgpu GTT fill —
there is no PSI for GPU memory, so these are plain used/total
percentages with thresholds fixed at 85% (yellow) / 95% (red). It
appears only on machines with one of those GPUs and only under
pressure, and names the three biggest VRAM consumers at that moment.

Every card's VRAM, plus amdgpu's GTT, is a separate pool, and the
warning reports the pool that is actually over the line — naming the
card (`GeForce RTX 4070 Laptop VRAM 7404/8188 MiB`) whenever there is
more than one to confuse it with. The GTT figure is listed only when
GTT itself is over threshold, not alongside every VRAM warning.

When **more than one card** is over, the warning becomes a carousel:
one page per saturated card, worst first, with the same left-edge
segment strip and the same gestures as the GPU tiles (scroll, up/down
arrows while hovered, click a segment). The heading carries the count
(`Severe GPU memory pressure · 2 cards`) — the detail line has no width
to spare for a second card's figures, and without the count the trouble
would look confined to whichever card happened to be on screen. Each
page carries its own severity, so a critical card and a merely-high one
are coloured separately as you page between them.

The consumer list is per page, so each card names its own processes —
a different card's process list is worse than none, and both scans run
once per tick for all saturated cards rather than once per card.

amdgpu clients come from `/proc/<pid>/fdinfo`, filtered to that card's
PCI slot so two AMD cards are not summed together, and counted as
`drm-resident-vram` minus
`drm-shared-vram` — the memory a client holds _on its own_. A buffer
mapped by two clients is reported in full by both, so the plain total
blames each of them for the other's memory; on a normal desktop that
had small clients showing ~90 MB of a compositor's scanout buffers they
did not own and could not release. Subtracting the shared portion does
not end the overcount (per-client views cannot be summed into device
usage — measured, 3.1x over actual becomes 2.4x), so read the line as a
ranking, not as totals. Drivers that publish no resident/shared
breakdown fall back to the older `drm-memory-vram` total.

The proprietary nvidia driver publishes nothing in
fdinfo at all, so nvidia consumers come from
`nvidia-smi --query-compute-apps` instead. That query covers compute
contexts only — nvidia-smi has no graphics-app equivalent — so a
process holding nvidia VRAM purely through a graphics context (a game,
the compositor) will not be named.
The same amdgpu fill levels also get a stats tile in the pane's GPU
section (`show_stats`): VRAM used/total, with GTT used/total in the
subtitle.

### Pressure on the panel

Both warnings above only exist inside the popup, which is no help while
the thing that caused them is fullscreen. The panel monitor
(`stats_on_panel`, or `stats` in a `[[panel]]` list) therefore speaks
the same two levels. At **warn** the readout and its sparkline turn
yellow. At **critical** they turn red and bold, and the whole stat —
readout and sparkline together — flashes as a solid red block on a
~700 ms heartbeat.

What flashes is one object, so two simultaneous alarms read as one
alert. The heartbeat is shared: every panel runs one timer between
them rather than one per bar, and it stops outright once nothing is
critical. Clicking anywhere on the monitor opens the popup straight on
the Power Mode pane, where the warnings, the per-card pages and the
profile switch are.

**Every GPU gets its own stat**, and each one flashes for its own
pools alone. The panel used to carry a single GPU slot following the
discrete card, which on a hybrid box meant a saturated iGPU painted its
red block over the dGPU's healthy numbers — and gave the iGPU no
readout at all. With a second card the readouts are tagged by vendor
(`AMD 7% 45°C`, `NV 13% 46°C`); two cards from the same vendor fall
back to list position (`GPU0`, `GPU1`), since the pane's full names are
far too wide for a bar. The tooltip lists every card, and names the
saturated one in its warning.

RAM takes the worse of two votes: the PSI stall average behind the
popup's warning (5% / 20% of the last minute), and plain
`MemAvailable` fill at 90% / 96%. PSI is the better signal — it says
"this is hurting" rather than "this is full" — but it says nothing
until something has _already_ stalled, and it is absent entirely on a
`psi=0` kernel, where the fill percentage is the only vote there is.

Swap **activity** is measured too — pages per second in and out, from
`/proc/vmstat`'s cumulative `pswpin`/`pswpout` counters — and shows
only while it is happening: the Memory section's swap tile trades its
used/total GB subtitle for a combined rate (`swapping · 3.5 MB/s`),
and the panel tooltip gains a `SWAP` line with both directions. A
rate, deliberately not a level and not an alarm: idle pages parking in
swap is normal kernel housekeeping, and PSI already owns "this is
hurting" — the rate only says how hard the kernel is churning.
Sub-page-per-second trickle is treated as silence, so a single stray
page after a resume does not flash the readouts. The swap tile hides
entirely on a machine with no swap configured.

**Storage is the root filesystem's fill** — warn at 95% used, critical
at 99. The tie to RAM is the point of the stat: a full root fs is
where a swapfile stops growing and writes start failing, so the
kernel's escape valve for memory pressure jams exactly when storage
runs out. It has no sparkline, because fill moves on the scale of
hours and a 32-second window draws a flat line; it still colours and
flashes with everything else. The thresholds are far above RAM's since
a filesystem lives at high fill for years without that being news.
Only the root filesystem is watched — that is where a swapfile lives,
and on single-partition machines it is everything anyway. The pane's
System section (`show_stats`) carries the same reading as a tile with
used/total GB underneath, its big number taking the warn/critical
colours at the same thresholds.

**CPU answers to two different questions, and they are not the same
question.** The first is `/proc/pressure/cpu` — how deep the run queue
is, i.e. how long something sat waiting for a core it could not get.
Measured on a 24-core box, `some avg60` settles at 0.3% idle, ~25%
under a full-width build (`-j24`), ~95% at twice that width and ~99% at
four times. Warn is 60, which clears a legitimate full-core build by
more than a factor of two, and critical is 90 — out of reach of
anything but a run queue at least twice the core count, and, because
`avg60` climbs toward its asymptote over a minute, needing over two
minutes of it to arrive. Nothing brief can trip it.

The second is plain utilization: **every core at 95% or above, averaged
over the last fifteen seconds.** This one only ever _colours_ the stat.
It cannot flash it. A pegged machine with nothing queued behind it is a
machine doing your work at full tilt, not a machine in trouble — but a
panel that sat in its calm idle blue through a solid wall of 100% read
as broken, which is a fair complaint. So it acknowledges the wall and
stops there; critical stays PSI's alone, because "no headroom left" and
"work is arriving faster than it drains" are not the same emergency.
It is a mean rather than a streak, so a single scheduling dip to 94%
does not disarm a condition that took fifteen seconds to arm, and it
stays silent until it has watched a full window — otherwise startup,
where everything is briefly at 100%, would light the panel every time
the shell came up. On a `psi=0` kernel it is the only trigger there is.

The limit worth knowing on the first one: PSI measures queueing, not
distress. `-j48` and `-j96` sit at 95 and 99, so critical cannot tell a
heavily parallel build from a machine that has stopped keeping up, and
a long `-j$(nproc*2)` build will eventually flash. The slow arrival is
the mitigation, not a cure; `full` is flat zero for cpu at system
level, so there is no third signal to appeal to. The tooltip says which
of the two fired — the stall percentage when it is the queue, "every
core busy for the last 15s" when it is the wall — since CPU is the one
stat whose trigger is not the number printed beside it, and quoting a
3% stall figure at someone whose cores are pegged reads as the panel
contradicting itself.

The pane's sections run Battery, System, Memory, CPU, GPU, Network.
CPU and
GPU are adjacent and share a shape — utilization, then thermals and
clock, then power — so the two read as a pair.

System also carries a **chassis fan** tile (RPM) on laptops whose
vendor exposes one through hwmon — ThinkPad, ASUS, Dell, Apple, HP and
Lenovo modules are recognised; GPU fans are deliberately skipped. It is
a chassis fan rather than a CPU one, which is why it sits under System
and not CPU, and it is **not** gated by `show_stats`: it rides the same
poll as the rest of the power details, which runs whenever the pane is
open. The CPU section's temperature tile is the k10temp/coretemp
package sensor, falling back to `thermal_zone0`.

The GPU section (`show_stats`) shows **one card at a time**. Every GPU
the shell can read gets an entry — each amdgpu DRM card, each nvidia
index — and the eyebrow names the one on screen (`GPU · GeForce RTX
4070 Laptop`). AMD cards are named from `hwdata`'s `pci.ids` when that
package is installed, and by DRM node otherwise.

With more than one GPU, a segment strip appears down the left edge and
the tiles page between cards, exactly like the media card's player
switcher: **scroll** anywhere over the tiles, **up/down arrows** while
the pointer is on them, or **click a segment**. The pane opens on the
discrete card — on a hybrid laptop that is the one you are usually
asking about.

Each card gets three tiles:

- **Load** — `gpu_busy_percent` on amdgpu, `utilization.gpu` on nvidia,
  with temperature and shader clock in the subtitle. Either half of the
  subtitle is dropped when its sensor is not exposed.
- **Power** — the hwmon PPT sensor on amdgpu, `power.draw` on nvidia.
  The amdgpu one is labelled "package", not "GPU power", on purpose: on
  an APU, PPT is the budget for the WHOLE SoC, CPU cores included, so it
  is not the iGPU's own draw. nvidia's really is the board, and says so.
- **VRAM** — fill percentage, with used/total GB underneath.
- **GTT** — the same, amdgpu only (nvidia has no GTT). A separate tile
  rather than a line under VRAM: combined, the tile outgrows the pane's
  per-column width and drops the whole grid to a single column.

Cards are never merged into one set of tiles: they have separate
sensors, separate memory pools and separate per-process accounting, and
side-by-side tiles invite reading one card's number as another's.
`mem_busy_percent` (VRAM bandwidth) is deliberately absent: amdgpu does
not expose it on current APUs.

Section: `[bluetooth]` — the bluetooth pane.

| Key             | Type | Default | What it does                                                                    |
| --------------- | ---- | ------- | ------------------------------------------------------------------------------- |
| `notifications` | bool | `true`  | Notification when a device connects/disconnects or reports low battery (<= 20%) |

The pane scans while it is open, and a paired device that is not
connected says which of three things is true:

- **Available** — the adapter can hear it right now; tap and it
  connects. The same word the unpaired rows use, because it is the same
  promise.
- **Not in range** — dimmed. It normally announces itself and has gone
  quiet: switched off, in its case, or in another room. Tapping it would
  sit on "Connecting…" until bluez gave up. Only offered after the scan
  has run about thirteen seconds.
- **Paired** — nothing is known either way, so nothing is claimed.

That third state is not a fallback for the other two, it is an honest
answer, and some devices will never leave it. A paired classic (BR/EDR)
device — most desk speakers, plenty of headsets — answers a scan only
while it is in pairing mode, so bluetooth does not report whether it is
nearby: it is equally silent sitting beside you and sitting in another
building. Rather than guess, the pane says **Paired** and leaves it at
that. Devices that advertise (anything Bluetooth LE, and dual-mode
headsets that do both) get a real verdict.

Being classic is not itself disqualifying — what matters is whether the
device has ever actually been heard. Two classic headsets on the same
adapter can differ: one that also advertises over LE is judged normally,
one that never advertises stays on **Paired** forever.

With the radio off, paired devices do not disappear: the **Paired** list
stays, dimmed, each row reading **Bluetooth is off**, with the "Bluetooth
is off" placeholder under it. Clicking either turns the radio on — a
device row goes on to connect that device. Scanning and discoverability
stay hidden until it is back on.

Under **Available**, the eight closest devices are shown, strongest
signal first; a device's signal strength in dBm is in its details.

Pairing failures are reported with the reason bluez gave ("Wrong PIN or
passkey", "The device did not respond").

A device that fails to pair **twice in a row** is then forgotten, so the
next attempt starts from a clean slate. bluez keeps a half-built device
object after a failed pairing and its stale state fails the next attempt
the same way — the loop that otherwise ends with `remove` in
`bluetoothctl`. The first failure only gets remembered, never acted on:
forgetting a device is destructive, and one bad attempt is usually just a
device that was not ready. Pairing successfully clears the count.

## AI usage

With [[AI usage|Config-AIUsage]] switched on (`[ai_usage] enabled =
true`) the toggle grid gains an **AI usage** pill, after Keep Awake. It
answers "what can I still use?": what is left of an account that has not
reached its limit, the one with the least left (`G 71% · 5-hour`) — and
once every account has reached a limit, which one comes back first
(`K weekly in 4d 21h`), lit until then. Like Power Mode it has nothing
to toggle: the whole pill opens its `ai_usage` pane (`qsPane ai_usage`)
with every window, used and left, counts where the vendor reports them,
and both reset times. Both hide until the first reading, and neither
exists while the feature is off.
