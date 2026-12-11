import { test, eq } from "./framework"
import { isMonitorAssertion } from "../src/lib/astalHyprlandNoise"

// The filter is deliberately a small exact-match set: json-glib's two
// return-if-fail lines from monitor.vala's missing specialWorkspace.id.
// Anything else on the Json domain must still reach the journal.
test("astalHyprlandNoise: both halves of the specialWorkspace.id decode are quieted", () => {
    eq(isMonitorAssertion("json_node_get_int: assertion 'JSON_NODE_IS_VALID (node)' failed"), true)
    eq(isMonitorAssertion("json_object_get_int_member: assertion 'node != NULL' failed"), true)
})

test("astalHyprlandNoise: other Json criticals pass through", () => {
    eq(isMonitorAssertion("json_object_get_string_member: assertion 'node != NULL' failed"), false)
    eq(isMonitorAssertion("json_node_get_int: assertion 'some other check' failed"), false)
    eq(isMonitorAssertion(""), false)
})
