#!/usr/bin/env bash
# Runs tests/manual/panel-fit.tsx — the manual harness for lib/panelFit's
# GTK half — in a HEADLESS nested sway, and reports its verdict.
# Manual, like everything in this directory: not a gate.
#
# Headless, so nothing shows on the desktop: the harness needs a
# compositor only because it needs a real layer-shell window, laid out by
# GTK against an output of a known width. The safety structure is
# tests/nested-sway.sh's, with the reasons spelled out there: a private
# XDG_RUNTIME_DIR, LIBSEAT_BACKEND=noop so no seat is ever taken, and
# WLR_BACKENDS pinned so nothing enumerates DRM.
set -u

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd -P)"
RUNDIR="${TMPDIR:-/tmp}/wam-shell-panel-fit"
XDG="$RUNDIR/xdg"
CONFIG="$RUNDIR/sway.conf"
SOCKFILE="$RUNDIR/swaysock"
HOST_XDG=${XDG_RUNTIME_DIR:-/run/user/$(id -u)}
INSTANCE="wam-panel-fit-harness"

# ours is identified by the config path in its argv, never by a pid alone
is_ours() {
    local pid=${1:-}
    [ -n "$pid" ] || return 1
    [ "$(cat "/proc/$pid/comm" 2>/dev/null)" = "sway" ] || return 1
    tr '\0' ' ' <"/proc/$pid/cmdline" 2>/dev/null | grep -qF -- "$CONFIG"
}
stop() {
    local pid
    for pid in $(pgrep -x sway 2>/dev/null); do is_ours "$pid" && kill "$pid" 2>/dev/null
    done
    return 0
}
die() {
    echo "FAIL panel-fit: $*" >&2
    exit 1
}
trap stop EXIT

command -v sway >/dev/null || {
    echo "skip panel-fit: sway is not installed" >&2
    exit 0
}
if ags list 2>/dev/null | grep -qw "$INSTANCE"; then
    echo "skip panel-fit: an instance named $INSTANCE is already running" >&2
    exit 0
fi

stop
rm -rf "$RUNDIR"
mkdir -p "$XDG" "$RUNDIR/config" "$RUNDIR/cache"
chmod 700 "$XDG"
# the session bus is kept: ags registers its instance on it. The wayland
# backend is NOT used, so the host's socket is deliberately not linked in
[ -S "$HOST_XDG/bus" ] && ln -sfn "$HOST_XDG/bus" "$XDG/bus"

# a config of its own, like tests/smoke.sh: with none, config.ts falls
# back to ~/.config/wam-shell/config.toml — the developer's real one
mkdir -p "$RUNDIR/config/wam-shell"
cat >"$RUNDIR/config/wam-shell/config.toml" <<CFG
instance_name = "$INSTANCE"

[notifications]
daemon = "system"
popups = false

[osd]
enabled = false
CFG

cat >"$CONFIG" <<EOF
create_output
output HEADLESS-1 resolution 1280x800 position 0,0
exec sh -c 'printf "%s" "\$SWAYSOCK" > "$SOCKFILE"'
EOF

setsid env XDG_RUNTIME_DIR="$XDG" LIBSEAT_BACKEND=noop \
    WLR_BACKENDS=headless WLR_RENDERER=pixman \
    sway -c "$CONFIG" >"$RUNDIR/sway.log" 2>&1 &

i=0
while [ "$i" -lt 40 ]; do
    [ -s "$SOCKFILE" ] && [ -n "$(ls "$XDG" 2>/dev/null | grep -E '^wayland-[0-9]+$' | head -1)" ] && break
    i=$((i + 1))
    sleep 0.25
done
[ -s "$SOCKFILE" ] || die "the nested sway never came up; tail of $RUNDIR/sway.log: $(tail -3 "$RUNDIR/sway.log" | tr '\n' ' ')"
SOCK="$(cat "$SOCKFILE")"
case "$SOCK" in
"$XDG"/*) ;;
*)
    die "recorded socket is outside the private runtime dir — refusing: $SOCK"
    ;;
esac
WAYLAND_DISPLAY="$(ls "$XDG" | grep -E '^wayland-[0-9]+$' | head -1)"

# Fails CLOSED: every output must be a headless one. Anything else, or an
# answer that does not parse, means the DRM backend came up and this is
# now driving real screens — stop before a window is mapped in it.
OUTPUTS="$(SWAYSOCK="$SOCK" swaymsg -t get_outputs -r 2>/dev/null)"
echo "$OUTPUTS" | grep -q '"name": "HEADLESS-' || die "no headless output in the nested sway — refusing to continue"
if echo "$OUTPUTS" | grep '"name": "' | grep -vq '"name": "HEADLESS-'; then
    die "an output that is not headless is attached to the nested sway — refusing to continue"
fi

ags bundle --gtk 4 "$ROOT/tests/manual/panel-fit.tsx" "$RUNDIR/panel-fit" >/dev/null 2>&1 ||
    die "could not bundle tests/manual/panel-fit.tsx"

rc=0
# the harness drives itself for nearly six minutes: a dwell waits three times
XDG_RUNTIME_DIR="$XDG" WAYLAND_DISPLAY="$WAYLAND_DISPLAY" SWAYSOCK="$SOCK" \
    DESKTOP_SESSION=sway XDG_CURRENT_DESKTOP=sway \
    XDG_CONFIG_HOME="$RUNDIR/config" XDG_CACHE_HOME="$RUNDIR/cache" \
    WAM_SHELL_DIR="$ROOT" GSK_RENDERER=cairo \
    timeout 480 "$RUNDIR/panel-fit" >"$RUNDIR/harness.out" 2>"$RUNDIR/harness.err" || rc=$?

cat "$RUNDIR/harness.out"
if grep -qE "JS ERROR|Gjs-CRITICAL|Gtk-CRITICAL" "$RUNDIR/harness.err"; then
    echo "FAIL panel-fit: errors in the harness log ($RUNDIR/harness.err):" >&2
    grep -E "JS ERROR|Gjs-CRITICAL|Gtk-CRITICAL" "$RUNDIR/harness.err" | head -5 >&2
    exit 1
fi
if [ "$rc" -ne 0 ] || ! grep -qx "PASS" "$RUNDIR/harness.out"; then
    echo "FAIL panel-fit: exit $rc (log: $RUNDIR/harness.err)" >&2
    exit 1
fi
echo "ok   panel-fit: the GTK half of the fit does what the decision says"
