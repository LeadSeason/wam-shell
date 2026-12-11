#!/usr/bin/env -S gjs -m
/*
 * Reproduce wam-shell#388: the shell dying inside the tray's DBusMenu
 * layout parser (libappmenu-glib-translator) while an app updates its
 * menu.
 *
 * Run from the repo root (dbus-run-session keeps it off the live bus):
 *
 *     dbus-run-session -- gjs -m tests/manual/reproduce-388-dbusmenu-layout-uaf.js
 *
 * Two scenarios, because the same stack has two triggers:
 *
 *   error (default)  A GetLayout succeeds and arms the importer's 100 ms
 *                    parse idle; a LayoutUpdated signal starts a second
 *                    GetLayout before that idle runs, and the second call
 *                    fails. get_layout_cb (before upstream f996ac1) left
 *                    menu->current_layout pointing at the first layout
 *                    while its `g_autoptr` unref'd that same variant, so
 *                    the armed idle parsed freed memory. Depending on what
 *                    the freed memory holds, frame 0 is either a NULL
 *                    type-info in g_variant_is_of_type or a bogus one in
 *                    g_variant_get_data, as in the reported cores.
 *
 *   malformed        The menu's layout child is "(ia{sv}a(ia{sv}av))"
 *                    instead of "(ia{sv}av)" — Proton VPN's serialisation.
 *                    g_variant_get() then fails its format check and
 *                    leaves the out parameters unset; before the guard it
 *                    iterated an uninitialized cprops. It also logs GLib
 *                    criticals per rebuild, which is what a
 *                    G_DEBUG=fatal-criticals session aborts on.
 *
 * Verdict: "SURVIVED" and exit 0 mean the library is fixed; a core dump,
 * SIGSEGV/SIGABRT or exit 139/134 means it is not. Against the 25.04-128
 * build (e990...ec196990, Nov 2026) both scenarios die; against
 * 26.11.1.r121 (f996ac1 and later plus the local guards) both survive.
 *
 * This drives the library directly — no shell, no compositor, and no
 * live-session tray — so it is safe to run at any time.
 */

const GLib = imports.gi.GLib
const Gio = imports.gi.Gio
const { Importer } = imports.gi.AppmenuGLibTranslator

const MENU_IFACE = `
<node>
  <interface name="com.canonical.dbusmenu">
    <method name="GetLayout">
      <arg type="i" direction="in"/>
      <arg type="i" direction="in"/>
      <arg type="as" direction="in"/>
      <arg type="u" direction="out"/>
      <arg type="(ia{sv}av)" direction="out"/>
    </method>
    <method name="GetGroupProperties">
      <arg type="ai" direction="in"/>
      <arg type="as" direction="in"/>
      <arg type="a(ia{sv})" direction="out"/>
    </method>
    <method name="GetProperty">
      <arg type="i" direction="in"/>
      <arg type="s" direction="in"/>
      <arg type="v" direction="out"/>
    </method>
    <method name="AboutToShow">
      <arg type="i" direction="in"/>
      <arg type="b" direction="out"/>
    </method>
    <method name="Event">
      <arg type="i" direction="in"/>
      <arg type="s" direction="in"/>
      <arg type="v" direction="in"/>
      <arg type="u" direction="in"/>
    </method>
    <signal name="LayoutUpdated">
      <arg type="u" direction="out"/>
      <arg type="i" direction="out"/>
    </signal>
    <property name="Version" type="u" access="read"/>
    <property name="Status" type="s" access="read"/>
  </interface>
</node>`

const PROPS_IFACE = `
<node>
  <interface name="org.freedesktop.DBus.Properties">
    <method name="Get">
      <arg type="s" direction="in"/>
      <arg type="s" direction="in"/>
      <arg type="v" direction="out"/>
    </method>
    <method name="GetAll">
      <arg type="s" direction="in"/>
      <arg type="a{sv}" direction="out"/>
    </method>
    <method name="Set">
      <arg type="s" direction="in"/>
      <arg type="s" direction="in"/>
      <arg type="v" direction="in"/>
    </method>
  </interface>
</node>`

const SCENARIOS = ["error", "malformed"]
const scenario = ARGV.length > 0 ? ARGV[0] : "error"
if (!SCENARIOS.includes(scenario)) {
    printerr(`unknown scenario '${scenario}' (use one of: ${SCENARIOS.join(", ")})`)
    imports.system.exit(2)
}

const menuIface = Gio.DBusNodeInfo.new_for_xml(MENU_IFACE).interfaces[0]
const propsIface = Gio.DBusNodeInfo.new_for_xml(PROPS_IFACE).interfaces[0]

function layout(itemType) {
    // A well-formed item: (id, props, children) as the spec says.
    const item =
        itemType === "malformed"
            ? GLib.Variant.new_tuple([
                  new GLib.Variant("i", 5),
                  new GLib.Variant("a{sv}", { label: new GLib.Variant("s", "Quit") }),
                  // The third field typed a(ia{sv}av) instead of av.
                  GLib.Variant.new_array(new GLib.VariantType("(ia{sv}av)"), []),
              ])
            : GLib.Variant.new_tuple([
                  new GLib.Variant("i", 5),
                  new GLib.Variant("a{sv}", { label: new GLib.Variant("s", "Quit") }),
                  GLib.Variant.new_array(new GLib.VariantType("v"), []),
              ])
    const root = GLib.Variant.new_tuple([
        new GLib.Variant("i", 0),
        new GLib.Variant("a{sv}", {}),
        GLib.Variant.new_array(new GLib.VariantType("v"), [GLib.Variant.new_variant(item)]),
    ])
    return GLib.Variant.new_tuple([new GLib.Variant("u", 1), root])
}

const bus = Gio.bus_get_sync(Gio.BusType.SESSION, null)
const name = "org.example.Wam388Menu"
const path = "/Menu"
Gio.bus_own_name_on_connection(bus, name, Gio.BusNameOwnerFlags.NONE, null, null)

let calls = 0

bus.register_object(
    path,
    menuIface,
    (_conn, _sender, _path, _iface, method, _params, invocation) => {
        switch (method) {
            case "GetLayout":
                calls++
                print(`GetLayout call ${calls}`)
                if (calls === 1) {
                    invocation.return_value(layout(scenario))
                    if (scenario === "error") {
                        // Land a layout update while the 100 ms parse idle
                        // armed by this reply is still pending.
                        GLib.timeout_add(GLib.PRIORITY_DEFAULT, 10, () => {
                            bus.emit_signal(
                                null,
                                path,
                                "com.canonical.dbusmenu",
                                "LayoutUpdated",
                                new GLib.Variant("(ui)", [2, 0]),
                            )
                            return GLib.SOURCE_REMOVE
                        })
                    }
                } else {
                    invocation.return_dbus_error(
                        "org.example.Failed",
                        "second GetLayout fails on purpose",
                    )
                }
                break
            case "GetGroupProperties":
                invocation.return_value(new GLib.Variant("(a(ia{sv}))", [[]]))
                break
            case "GetProperty":
                invocation.return_value(new GLib.Variant("(v)", [new GLib.Variant("s", "")]))
                break
            case "AboutToShow":
                invocation.return_value(new GLib.Variant("(b)", [false]))
                break
            default:
                invocation.return_value(null)
        }
    },
    null,
    null,
)

bus.register_object(
    path,
    propsIface,
    (_conn, _sender, _path, _iface, method, _params, invocation) => {
        if (method === "GetAll") {
            invocation.return_value(
                new GLib.Variant("(a{sv})", [
                    {
                        Version: new GLib.Variant("u", 3),
                        Status: new GLib.Variant("s", "normal"),
                    },
                ]),
            )
        } else {
            invocation.return_value(new GLib.Variant("(v)", [new GLib.Variant("s", "normal")]))
        }
    },
    null,
    null,
)

print(`scenario '${scenario}': creating the importer`)
const importer = new Importer({ bus_name: name, object_path: path })
importer.connect("notify::model", () => print("model changed"))

GLib.timeout_add(GLib.PRIORITY_DEFAULT, 5000, () => {
    print("SURVIVED")
    loop.quit()
    return GLib.SOURCE_REMOVE
})

const loop = new GLib.MainLoop(null, false)
loop.run()
