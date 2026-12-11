import GLib from "gi://GLib?version=2.0"

// astal-hyprland decodes `j/monitors` without has_member() checks. Since
// Hyprland 0.57 a monitor's specialWorkspace object carries only
// address/type/name — no id — and monitor.vala's
//
//     get_workspace((int)obj.get_object_member("specialWorkspace")
//         .get_int_member("id"))
//
// therefore trips json-glib's two return-if-fail assertions on every
// Monitor.sync(): once per monitor at construction and again on every
// workspacev2 / moveworkspacev2 / activespecial event. That is the
// journal flood in #389 — thousands of lines a day, none of them a
// diagnostic.
//
// It cannot be fixed from the caller: the sync is internal, the data is
// the compositor's, and the failure is a g_return_val_if_fail (a log
// line, not an exception). Nor can the status be repaired: the workspace
// becomes null either way. So filter exactly those two messages, on the
// Json domain, from the one door that constructs AstalHyprland
// (hyprlandGuard) — a shell that never touches the library never
// installs the handler.
//
// Everything else still reaches GLib's default handler, including these
// two under G_DEBUG=fatal-criticals: the fatal check runs before log
// handlers, so debugging a genuinely fatal critical still aborts.
const MONITOR_ASSERTIONS = new Set([
    "json_node_get_int: assertion 'JSON_NODE_IS_VALID (node)' failed",
    "json_object_get_int_member: assertion 'node != NULL' failed",
])

/** Whether this is the specialWorkspace.id decode's known upstream assertion. */
export function isMonitorAssertion(message: string): boolean {
    return MONITOR_ASSERTIONS.has(message)
}

let installed = false

export function quietAstalHyprlandMonitorAssertions(): void {
    if (installed) return
    installed = true
    GLib.log_set_handler("Json", GLib.LogLevelFlags.LEVEL_CRITICAL, (domain, level, message) => {
        if (isMonitorAssertion(message)) return
        // not ours to swallow: hand it to the default handler, which is
        // where it would have gone without this one installed
        GLib.log_default_handler(domain, level, message, null)
    })
    console.warn(
        "hyprland: filtering astal-hyprland's specialWorkspace.id Json assertion (upstream, #389)",
    )
}
