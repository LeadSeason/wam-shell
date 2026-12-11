import { test, eq, runAsync } from "./framework"
import { streamLines } from "../src/lib/streamLines"

// streamLines reports the process's exit status only after it has been
// reaped (#393): g_subprocess_get_successful() asserts pid == 0, which
// a closed pipe does not guarantee. These cases drive the real child
// through the readline/wait pumps, so a regression is a wrong value
// here, not just a critical in the journal.

interface Exit {
    lines: string[]
    ok: boolean | null
}

function run(argv: string[]): Exit {
    const lines: string[] = []
    let ok: boolean | null = null
    const exited = new Promise<void>(resolve => {
        streamLines(
            argv,
            line => lines.push(line),
            status => {
                ok = status
                resolve()
            },
        )
    })
    runAsync(exited)
    return { lines, ok }
}

test("streamLines: a successful child reports true", () => {
    eq(run(["sh", "-c", "echo hello"]).ok, true)
})

test("streamLines: a failing child reports false", () => {
    eq(run(["sh", "-c", "exit 3"]).ok, false)
})

test("streamLines: stdout is fully drained before the exit callback", () => {
    eq(run(["sh", "-c", "printf 'one\\ntwo\\n'"]).lines, ["one", "two"])
})
