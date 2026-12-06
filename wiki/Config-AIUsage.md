# AI usage

Remaining allowance of your AI coding subscriptions: the 5-hour limit,
the weekly limit, how much is used, how much is left and when each one
resets. On the bar as a pill with one letter and one percentage per
account, in quick settings as a pill with a details pane behind it, and
in the notification center as one row per reached limit.

Section: `[ai_usage]`. Off by default.

| Key                | Type            | Default | What it does                                                                                                                                                                                                                                                                                                                                                |
| ------------------ | --------------- | ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `enabled`          | bool            | `false` | Track usage at all. While `false` nothing is armed and no request is sent, and both pills and the pane stay hidden — even when `ai_usage` sits in a `[[panel]]` list                                                                                                                                                                                        |
| `providers`        | list of strings | `[]`    | Which accounts to track, by id (see below). Empty = every built-in and `[[ai_usage.provider]]` account that has a login. An account without a login is simply not shown                                                                                                                                                                                     |
| `poll_minutes`     | int (minutes)   | `5`     | Time between reads; clamped to 1 or more. A window's own reset time also triggers a read, so a reached limit lifts on time. A `429` is honoured for as long as its `Retry-After` says                                                                                                                                                                       |
| `warn_percent`     | int (percent)   | `30`    | Remaining percentage at or below which a window turns yellow                                                                                                                                                                                                                                                                                                |
| `critical_percent` | int (percent)   | `10`    | The same, in red. Must be below `warn_percent`, or both fall back to the defaults                                                                                                                                                                                                                                                                           |
| `notify`           | string          | `"off"` | Banners for limit transitions: when a limit is hit, and also when it lifts. Each is **critical** — high priority, it stays until dismissed (right-click, a swipe, or the click that opens the usage page) and shows under DND; the banner of the opposite transition is cleared first. A shell (re)start never re-announces a limit that is already reached |
| `on_panel`         | bool            | `true`  | Show the pill on the panel (legacy layout; with `[[panel]]` lists, add `"ai_usage"` to a list instead)                                                                                                                                                                                                                                                      |

## How it reads

- **The pill shows the limit you will hit first.** One letter and one
  percentage per account, e.g. `G 34%  K 0%  O 55%`: yellow at
  `warn_percent`, red at `critical_percent`, a bold red `0%` when the
  limit is reached, a `!` when the account's key is rejected.
- **A reached weekly limit wins.** It cannot be consumed while it is in
  place, so the 5-hour window is shown as _paused — weekly limit in
  effect_ instead of the free allowance it reports. The same goes for a
  monthly limit over both.
- **Detail rises with the surface.** The pill's popover shows, per
  account, the window that binds right now and when it comes back. The
  **AI usage** pill among the quick settings toggles answers _"what can
  I still use?"_: what is left of an account that has not reached its
  limit — with several, the one with the least left (`G 71% · 5-hour`) —
  and once every account has reached a limit, which one comes back first
  (`K weekly in 4d 21h`), lit until it does. Its chevron opens the pane
  (`qsPane ai_usage`), which lists every window with used, left, counts
  where the vendor reports them, and the reset time both as a countdown
  and as a clock time.
- **The notification center** lists each reached limit as a row until it
  resets; clicking it opens the provider's usage page.

## Accounts and logins

Three accounts are built in. A login is found per account, in this
order: an environment variable, that same key in
`~/.config/wam-shell/ai-usage.env`, then the account's active key in
**OpenCode's credential store** — wherever `opencode auth login`,
`/connect` or one of its editor extensions saved the sign-in (OpenCode's
database; `auth.json` on versions before 2.1).

| Account         | id                | Env var            | OpenCode integration | Limits it reports                                           |
| --------------- | ----------------- | ------------------ | -------------------- | ----------------------------------------------------------- |
| GLM Coding Plan | `zai-coding-plan` | `ZAI_API_KEY`      | `zai-coding-plan`    | 5-hour, weekly (where the plan has one), monthly tool quota |
| Kimi for Coding | `kimi-for-coding` | `KIMI_API_KEY`     | `kimi-for-coding`    | 5-hour, weekly, monthly (varies by plan)                    |
| OpenCode Go     | `opencode-go`     | `OPENCODE_API_KEY` | `opencode-go`        | rolling 5-hour, weekly, monthly                             |

- The shell only ever **reads** these logins, before every poll and on
  every Refresh, so a sign-in made in OpenCode is picked up without a
  restart. It never refreshes a token, never writes another program's
  credential store, and sends a token only to its own provider's
  endpoint, over HTTPS.
- An account whose key stops working stays on the bar as a dim `!` with
  the vendor's own message in the popover and the pane.
- `ai-usage.env` takes `KEY=value` lines like the other credential files
  (`chmod 600`); real environment variables win over it.

## When a key stops working

The pill shows the account as a dim `!`, and the popover and the pane
carry the vendor's own message with the known fix. Credentials are
re-read on every poll, so there is nothing to restart: **Refresh** (in
the popover, or the pane's header) retries at once, and the next poll
picks a new key up within `poll_minutes`.

- **OpenCode Go** — an expired key is not renewed by signing in. Create
  a new personal API key in the [OpenCode console](https://opencode.ai/console)
  (account menu → **Account** → **Personal API keys** → **Add API
  key**), then run `opencode auth login` and pick **OpenCode Go** (in
  the TUI: `/connect` → **OpenCode**), so that OpenCode itself gets the
  new key. The shell reads OpenCode's own store, so one sign-in fixes
  both — wherever it was made: the CLI, the TUI or an editor extension.
- **Any account** can also be handed a key directly — `ZAI_API_KEY=…`,
  `KIMI_API_KEY=…` or `OPENCODE_API_KEY=…` on a line of
  `~/.config/wam-shell/ai-usage.env`. That fixes the shell's reading
  only; the CLI keeps its own, separate login.

## Your own provider

Any service with a JSON usage endpoint can be added as a
`[[ai_usage.provider]]` block — the same description the built-in
accounts are written in. A block carrying a built-in id replaces that
preset (the GLM recipe pointed at the mainland host, for instance).

```toml
[[ai_usage.provider]]
id = "bigmodel-coding-plan"
name = "GLM Coding Plan (CN)"
url = "https://open.bigmodel.cn/api/monitor/usage/quota/limit"
opencode = "bigmodel-coding-plan"
auth = "raw"
plan = "data.level"
windows = [
    { id = "5h", label = "5-hour limit", kind = "session", from = "data.limits", where = { unit = 3, number = 5 }, used_pct = "percentage", resets_at = "nextResetTime" },
    { id = "weekly", label = "Weekly limit", kind = "weekly", optional = true, from = "data.limits", where = { unit = 6, number = 1 }, used_pct = "percentage", resets_at = "nextResetTime" },
]
```

| Key                        | Type                 | What it does                                                                                                                        |
| -------------------------- | -------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `id`                       | string               | Stable id: letters, digits, `-` and `_`. With a built-in id, this block replaces that preset                                        |
| `name`                     | string               | Shown everywhere. Defaults to the id                                                                                                |
| `tag`                      | string               | The pill's letter for this account. Default: the first letter of `name`                                                             |
| `url`                      | string               | The usage endpoint, a GET answered with JSON. HTTPS only (plain `http` on loopback, for a local stub)                               |
| `dashboard`                | string               | A page the center's row and the pane's link open                                                                                    |
| `auth`                     | `"bearer"` / `"raw"` | `Authorization: Bearer <token>` (default) or the bare token — Z.AI rejects the prefix                                               |
| `headers`                  | table of strings     | Extra static headers                                                                                                                |
| `token_env`                | string               | An env var holding the token, or that key in `ai-usage.env`                                                                         |
| `opencode`                 | string               | Read the token from this entry of OpenCode's `auth.json`                                                                            |
| `token_file`, `token_path` | strings              | …or from this JSON file, at this path (`"claudeAiOauth.accessToken"`); `~` is allowed                                               |
| `plan`                     | string               | Path to a plan label in the reply, shown beside the name                                                                            |
| `ok_when`                  | table                | Root fields that must match when present — for vendors answering HTTP 200 with a business error code (`{ success = true }`)         |
| `error_messages`           | table of strings     | HTTP status to the known fix, shown under the vendor's own message (`{ 403 = "This key has no …" }`)                                |
| `windows`                  | list of tables       | The limits the reply carries (below). TOML cannot nest a `[[table]]` in an array element, so these are inline tables, one line each |

Each window:

| Key                          | Type    | What it does                                                                                                                          |
| ---------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `id`, `label`                | strings | `label` is what every surface calls it; the center's row says "`<label>` reached"                                                     |
| `kind`                       | string  | `"session"` (a few hours), `"weekly"`, `"monthly"`, or `"info"` — a different resource such as a tool quota: shown, but never binding |
| `from`                       | path    | The object the other paths are relative to (dot-separated keys; a number indexes an array)                                            |
| `where`                      | table   | With an array at `from`: the first element whose fields all equal these. Never rely on position                                       |
| `used_pct`, `remaining_pct`  | path    | A percentage (0…100); `scale = "ratio"` when the vendor counts 0…1 instead                                                            |
| `used`, `total`, `remaining` | path    | Counts. Any two are enough: the rest, and the percentages, are derived                                                                |
| `resets_at`                  | path    | A reset time: ISO 8601, epoch seconds or epoch milliseconds, as a number or a string                                                  |
| `resets_in`                  | path    | …or a number of seconds from now                                                                                                      |
| `exhausted_when`             | table   | A sibling field that says "blocked" outright (`{ status = "rate-limited" }`)                                                          |
| `optional`                   | bool    | The reply may legitimately lack it. A required window missing from a reply is logged once per session — a vendor changing its API     |

- A path may be a list of paths; the first that resolves wins.
- A block that does not validate is named on stderr and skipped; the
  other accounts keep working.
- `wam config format` keeps provider blocks where they are documented,
  beside the `[ai_usage]` section.

## Caveats

- These endpoints are vendor contracts, not public APIs: two of the
  three have already changed shape once. A window that disappears from
  a reply hides its row and logs one warning; the fix is a preset update
  or an overriding block.
- Banners follow `notify`, not `notifications.popup_providers` — they
  are state changes, not feed arrivals. They are critical: they stay
  until dismissed and show under DND. Muting the provider from its row
  in the center silences them too.
