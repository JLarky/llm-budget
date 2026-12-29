# llm-budget

Usage guards for **Claude Code**, **Codex**, **Cursor Agent**, and **Grok
CLI** — each stops its agent before you burn through your quota, using real
reported usage as the source of truth, never a local estimate.

One binary, one scope per agent:

```sh
llm-budget claude install  # Claude Code   — Anthropic usage API + native hooks
llm-budget codex install   # Codex         — OpenAI usage API + native hooks
llm-budget cursor install  # Cursor Agent  — dashboard API + ~/.cursor/hooks.json
llm-budget grok install    # Grok CLI      — xAI weekly credit API + ~/.grok/hooks/llm-budget.json
```

**Repository:** https://github.com/JLarky/llm-budget

## Why not estimate tokens locally?

An earlier version of this tool did, and it was wrong by roughly 12x. Hooks
don't see the real prompt payload — system prompts, file context, cache reads
and reasoning tokens are all invisible — so any local estimate is guessing at
the majority of the bill. Every guard here reads numbers the provider actually
reports: Anthropic's OAuth usage API for `claude`, OpenAI's rate-limit
telemetry for `codex`, GitHub Copilot's user API for `copilot` (shown in
status, not enforced), the Cursor dashboard API for `cursor`, and xAI's
weekly credit-usage API for `grok`.

## Install

Requires Node >= 22.5 (for `node:sqlite`).

```sh
git clone https://github.com/JLarky/llm-budget.git
cd llm-budget
npm install
npm run build

llm-budget claude install    # register Claude Code hooks
llm-budget codex install     # register Codex native hooks
llm-budget cursor install    # register Cursor Agent hooks
llm-budget grok install      # register Grok CLI hooks
```

## How it decides

Each agent has a percent gate against provider-reported usage, plus escape
hatches (override and per-session exceptions). If usage cannot be determined
the guard **blocks** by default (`failClosed: true`). Turn that off in config
if you would rather not be interrupted.

An override or a per-session exception bypasses the gates. Block messages
print the session id and the recover commands, so you are never stuck without
a way back in. Override and exceptions are per store — unblocking one agent
never silently unblocks another.

### Claude Code

`llm-budget claude install` registers `UserPromptSubmit` + `PreToolUse` in
`~/.claude/settings.json`. Every prompt and tool call re-checks Anthropic's
usage API and
blocks once either gate trips — the weekly cap or the rolling 5-hour window.
The block protocol is a human-readable reason on **stderr** plus exit code 2.
Undo with `llm-budget claude uninstall`. Restart running sessions after
install.

`Stop` is deliberately not hooked: it fires after the response is already
billed, and blocking it would only make Claude keep working.

### Usage cache, rate limits, and stale readings (Claude Code / Codex)

One turn can fire several hooks at once (`UserPromptSubmit` plus parallel
`PreToolUse`), across several sessions, and each one is a separate process.
If they all called the vendor every time, the Anthropic usage API would
answer HTTP 429. So the readings are shared through the local SQLite store:

- **Per-provider cache.** Claude, Codex and Copilot are cached and refreshed
  separately. A guard only asks for its own provider. A reading counts as
  fresh for 90s.
- **One refresh at a time.** When a reading expires, exactly one process
  takes a SQLite lease and calls the vendor. Every other hook **waits for that
  refresh's result**, whether it succeeded or failed, for up to 20s. It does
  not fire its own request. If the lease-holding process dies, the next hook
  takes over at once. A live lease expires after 30s.
- **Backoff.** HTTP 429 honours `Retry-After`, clamped to 5s–15min; without
  the header it waits 60s and doubles each time. Other failures (5xx, network)
  back off from 5s, doubling up to 2min. Nothing hits the API again until the
  backoff ends, not even `status`.
- **Stale readings are bounded and never silent.** If a refresh fails or
  backs off, the last good reading is still gated on, but only until it is
  `maxStaleMs` old (default 10 min). `status` shows a `Stale:` line and block
  messages print the reading's age and why. Past `maxStaleMs` usage counts as
  unknown, so `failClosed` decides. The exception: a window that last showed
  over threshold and has not reset yet still blocks, even with
  `failClosed: false`. Old data can only tighten a gate, never loosen it.

Worst case, a hook spends about 40s waiting plus refreshing. That is under
Claude Code's historical 60s default hook timeout; Codex defaults to 600s.
llm-budget installs its hooks without an explicit `timeout`.

### Codex

Codex enforcement uses native hooks:

```sh
llm-budget codex install                # writes ~/.codex/hooks.json
```

Native `UserPromptSubmit` and `PreToolUse` hooks deny with stderr and exit 2.
After installation, Codex's startup hook review must trust the hooks before
they execute; until that interactive review is completed, hooks are
`untrusted` and Codex will skip them (including in `codex exec`). The status
output calls this out. The watchdog is optional and is never installed
automatically.

To verify a hook in non-interactive CI, use Codex's explicit trust override:
`codex exec --dangerously-bypass-hook-trust "hi"`. A blocked run prints
`hook: UserPromptSubmit Blocked` before any model request.

**Known gaps:** Codex `UserPromptSubmit` historically fails open if a hook
crashes or times out, so `failClosed` cannot make Codex itself fail closed.
`PreToolUse` is Bash-first and file/MCP tools may not fire; `UserPromptSubmit`
is the reliable next-turn gate. `notify` is fire-and-forget after billing and
is not a primary gate.

### Cursor Agent

`llm-budget cursor install` writes a wrapper to `~/.cursor/hooks/llm-budget`
and registers it in `~/.cursor/hooks.json`. On every prompt and tool call it
checks real usage from the Cursor dashboard API and denies requests past your
threshold. Undo with `llm-budget cursor uninstall`.

```
$ llm-budget cursor status
llm-budget
Config: ~/.config/llm-budget/config.jsonc
On unknown usage: block (failClosed)

Cursor Models: 1.38% (block at 90%)
Other Models: 0% (block at 90%)
Total: 1.0% (monitor-only)
Period spend:
  $27.51 / $400.00
Cycle resets: 9/17/2026, 9:26:51 PM
Snapshot: network, age 0ms

Last 60 minutes
  Events: 3 / 500

Credential: expires in 50d (10/9/2026)
Override: none
```

Authentication piggybacks on the Cursor Agent CLI: sign in with `cursor-agent`
and the guard reads `~/.config/cursor/auth.json`. You can override with
`CURSOR_ACCESS_TOKEN`. The token is never logged, printed, or copied into the
local database — only the usage snapshot is cached.

Two gates, in separate failure domains:

| Gate | Source | Purpose |
|---|---|---|
| **Usage windows** | Cursor dashboard API | plan meters — block at `%` when configured |
| **Event rate** | local SQLite event count | runaway-loop backstop, `500` events/hour |

Cursor's `hooks.json` has its own unrelated `failClosed` field, which governs
what Cursor does when the hook *process* fails. `install` sets it to `false`
so a crash in this tool cannot lock up your editor.

You also get a notification as your Cursor credential nears expiry, since an
expired token means the guard starts blocking.

### Grok CLI

`llm-budget grok install` writes `~/.grok/hooks/llm-budget.json` (owned
outright — install writes it, uninstall deletes it) plus a wrapper under
`~/.local/share/llm-budget/bin/grok-hook`. Every `PreToolUse` call checks
xAI's weekly credit pool and denies with `{"decision":"deny","reason":...}`
on stdout plus exit 2. Undo with `llm-budget grok uninstall`.

The Grok CLI hook platform fails **open**: a crashed or timed-out hook is
treated as an allow. The wrapper compensates by running Node and inspecting
its stdout rather than `exec`ing it, so a missing Node, a crash, or a timeout
all fall back to a hard-coded deny instead of silently letting the tool call
through.

If xAI omits the weekly percent on a payload that still has a billing period,
status shows `0%` and a warning. The gate treats that as 0, so it does not
block. A field that is actually `0` prints `0%` with no warning.
`unavailable` is auth expired or the request failed. An out-of-range percent
still prints `no weekly percent` and fails closed like other unknown usage.

Because this is a guard, `grok.windows.weekly` ships enforced at `80`.

```
$ llm-budget grok status
llm-budget
Config: ~/.config/llm-budget/config.jsonc
On unknown usage: block (failClosed)

Grok CLI:
  Hooks: installed
  Weekly: 12% (block at 80%) — resets 2026-09-08T00:00:00.000Z (in 6 days and 4 hours)
  Override: none
  Exceptions: none
```

## Configuration

One file for every agent: `~/.config/llm-budget/config.jsonc`.

Every provider uses the same shape: `enabled` plus a `windows` map. Each window
has `blockAtPercent`: a number enforces at that threshold, `null` is
monitor-only (measured and shown in status, never blocks). Window names match
what each vendor reports. There is no inheritance between windows.

Invalid config fails closed on enforcement paths — broken files are rejected
with a visible error, not silently replaced with defaults.

```jsonc
{
  "claude": {
    "enabled": true,
    "windows": {
      "weekly": { "blockAtPercent": 80 },
      "five_hour": { "blockAtPercent": 80 }
    },
    "maxStaleMs": 600000
  },
  "codex": {
    "enabled": true,
    "windows": {
      "weekly": { "blockAtPercent": 80 },
      "session": { "blockAtPercent": null }
    },
    "maxStaleMs": 600000
  },
  "cursor": {
    "enabled": true,
    "windows": {
      "cursorModels": { "blockAtPercent": 90 },
      "otherModels": { "blockAtPercent": 90 },
      "total": { "blockAtPercent": null }
    },
    "rateLimit": { "maxEventsPerHour": 500 },
    "maxStaleMs": 3600000,
    "cacheTtlMs": 90000,
    "warnings": [0.5, 0.75, 0.9],
    "excludeConversationIds": []
  },
  "grok": {
    "enabled": true,
    "windows": {
      "weekly": { "blockAtPercent": 80 }
    },
    "excludeSessionIds": []
  },
  "enforcement": { "failClosed": true },
  "excludeSessionIds": []
}
```

Window reference:

| Key | Agent | Vendor window |
|---|---|---|
| `claude.windows.weekly` | Claude Code | 7-day rolling cap |
| `claude.windows.five_hour` | Claude Code | rolling 5-hour cap |
| `codex.windows.weekly` | Codex | OpenAI weekly rate limit |
| `codex.windows.session` | Codex | OpenAI 5-hour session (monitor-only by default) |
| `cursor.windows.cursorModels` | Cursor Agent | dashboard "Cursor Models" meter |
| `cursor.windows.otherModels` | Cursor Agent | dashboard "Other Models" meter |
| `cursor.windows.total` | Cursor Agent | combined spend meter (monitor-only by default) |
| `grok.windows.weekly` | Grok CLI | xAI's weekly credit pool (enforced at 80 by default) |

`cursor.rateLimit.maxEventsPerHour` is the event-rate backstop (not a budget
window). Set it to `null` to disable.

Percentages come from the vendor usage APIs (Claude Code's local OAuth
creds, Codex `auth.json`, Cursor dashboard). Each enforced window blocks when
usage reaches its threshold. If usage cannot be determined the guards block under
the default `failClosed: true`.

Warnings fire as desktop notifications once per threshold per billing cycle.

```jsonc
// turn fail-closed off if you would rather not be interrupted
{ "enforcement": { "failClosed": false } }
```

## Commands

Every agent supports `install | uninstall | help` under its scope.

| Command | |
|---|---|
| `llm-budget` / `status` / `usage` | Claude, Codex, Copilot, Cursor, Grok |
| `llm-budget claude install` | register Claude Code hooks |
| `llm-budget claude uninstall` | remove Claude Code hooks |
| `llm-budget codex install` | register Codex native hooks |
| `llm-budget codex uninstall` | remove Codex native hooks |
| `llm-budget cursor install` | register Cursor Agent hooks |
| `llm-budget cursor uninstall [--purge-data]` | remove Cursor Agent hooks |
| `llm-budget grok install` | register Grok CLI hooks |
| `llm-budget grok uninstall` | remove Grok CLI hooks |
| `llm-budget watchdog [--interval <duration>] [--once]` | stop running Codex sessions on trip |
| `llm-budget t3 [--url <url>] [--once \| --forget \| --ttl <dur>]` | usage limits from the running T3 Code server, as JSON |

Claude Code, Codex, Cursor Agent, and Grok CLI share
`~/.config/llm-budget/config.jsonc`. Cursor Agent and Grok CLI each keep their
own scope (`llm-budget cursor ...`, `llm-budget grok ...`) for
provider-specific commands, and their hooks register in their own files
(`~/.cursor/hooks.json`, `~/.grok/hooks/llm-budget.json`).

| Claude Code + Codex | Cursor Agent | Grok CLI | |
|---|---|---|---|
| `llm-budget override <duration>` | `llm-budget cursor override <duration>` | `llm-budget grok override <duration>` | temporarily bypass gates |
| `llm-budget override off` | `llm-budget cursor override off` | `llm-budget grok override off` | clear the override |
| `llm-budget except add <session-id>` | `llm-budget cursor except add <session-id>` | `llm-budget grok except add <session-id>` | exempt a session |
| `llm-budget except remove <session-id>` | `llm-budget cursor except remove <session-id>` | `llm-budget grok except remove <session-id>` | remove an exception |
| `llm-budget except list` | `llm-budget cursor except list` | `llm-budget grok except list` | list exceptions |
| `llm-budget config` | `llm-budget cursor config` | | print resolved configuration |
| | `llm-budget cursor status` | `llm-budget grok status` | provider-specific status |
| | `llm-budget cursor spending` | | raw period usage from the API as JSON |
| | `llm-budget cursor history` | | recorded local events |

## Usage limits for agents (T3 Code)

To check usage limits, run `llm-budget t3`. It prints one JSON document on
stdout with the per-provider limits T3 tracks on the locally running T3 Code
server (Codex and Claude session/weekly, Grok Build, Antigravity Gemini weekly,
and so on), for the providers T3's Usage page lists: enabled, installed and
available. Limits from T3's extra usage sources (such as cliproxy) are not
included. No browser needed.

```sh
llm-budget t3                          # default http://localhost:3773
llm-budget t3 --url http://127.0.0.1:3773
llm-budget t3 --once                   # one-time token, nothing stored
llm-budget t3 --forget                 # revoke and delete the cached token
```

Only the origin of `--url` is used: a path prefix is ignored (endpoints such as
`/ws` resolve from the origin), and a URL with a username or password is
rejected.

```jsonc
{
  "version": 1,
  "source": "t3",
  "url": "http://localhost:3773",
  "fetchedAt": "2026-12-29T01:31:38.116Z",
  "providers": [
    {
      "id": "claudeAgent", "driver": "claudeAgent", "name": "Claude",
      "checkedAt": "2026-12-29T01:29:17.667Z", "status": "available",
      "windows": [
        { "id": "five_hour", "kind": "session", "label": "Session",
          "usedPercent": 11, "leftPercent": 89,
          "resetsAt": "2026-12-29T05:20:00.000Z", "windowDurationMins": 300,
          "windowElapsedPercent": 23.88, "pace": "under" }
      ]
    }
  ]
}
```

- `kind` is `session`, `weekly`, `monthly` or `other`.
- `pace` compares `usedPercent` with `windowElapsedPercent`, like T3's pace
  marker: `ahead` (more than 5 points over, spending faster than the window
  elapses), `under` (more than 5 points under), else `on`. It is left out when
  T3 does not report both `resetsAt` and `windowDurationMins`.
- A provider with `"status": "unavailable"` carries an `error`; after a failed
  probe its `windows` are the last good reading. An available provider with no
  windows yet carries a `note`.
- On failure the command exits 1 and prints
  `{"version":1,"source":"t3","url":...,"error":{"code":...,"message":...}}`.
  Codes: `usage` (bad arguments or URL), `t3_unreachable` (server not
  running), `t3_auth_failed`, `t3_cli_unavailable` (no `t3` CLI to mint a
  session), `t3_token_required` (non-loopback URL without
  `LLM_BUDGET_T3_TOKEN`), `t3_rpc_failed`, `t3_protocol_error`, and
  `keyring_unavailable` (`--forget` only).

How it works: it calls T3's `server.getConfig` RPC over `/ws` with a
read-only (`orchestration:read`) T3 session token. It never calls provider
APIs itself and never prints the token.

**The token is cached in the OS keyring by default.** The first run mints a
session with `t3 auth session issue --ttl 2d --label "llm-budget t3 (cached)"`
and stores the token, its session id and expiry in the OS keyring (macOS
Keychain through `security`, Linux Secret Service through `secret-tool`;
service `llm-budget`, account `t3:<origin>`). Later runs reuse it, so they
skip the `t3` CLI. Each time a token is stored, stderr (never stdout) says so:

```text
llm-budget: storing a T3 read token (orchestration:read, expires in 2d) in the OS keyring, where any process running as you can read it without a prompt. Use 'llm-budget t3 --once' to avoid storing it.
```

The risk: until it expires or is revoked, anyone who can read the entry can
read whatever T3's read-only `orchestration:read` scope exposes, not just
usage limits. That is any process running as your user: on macOS the entry's
access list trusts `/usr/bin/security`, so it is read without a prompt, and on
Linux any process can read an unlocked Secret Service collection. A cached
token with under 5 minutes left is revoked and replaced.
If T3 rejects it, its session is revoked (when still valid), the entry is
dropped, and one new token is minted; if that is rejected too the command
fails with `t3_auth_failed`. When no keyring works (`secret-tool` missing, no
D-Bus session or Secret Service, a locked or denied keyring) it falls back to
`--once` and prints a one-line note on stderr. It never writes the token to a
file.

Parallel runs share one token. Refreshing it (read the keyring, mint, store)
happens under a lock: an `O_EXCL` lockfile (mode 0600, holding only a pid and
a nonce), one per T3 origin, in `$XDG_RUNTIME_DIR`, else in a private
`llm-budget-<uid>` directory under the OS tmpdir. Either directory must be a
real directory (not a symlink) owned by you with no group or other access;
otherwise the run falls back to `--once` with a note on stderr. Other runs
wait for the lock (up to 15 seconds), then reuse the token it stored. A lock
whose process is gone, or that has not been touched for 10 minutes, is taken
over; if the lock cannot be had in time (including a stale lock that cannot
be removed) the run falls back to `--once` with a note on stderr and stores
nothing. The lock only saves work: a run also reads the keyring back after
storing, and if another run's token replaced its own it uses its token once
and revokes it, so no session is left unstored and unrevoked. A run only ever
deletes a keyring entry that is still its own, and a session minted but not
yet stored is revoked if the run gets SIGINT, SIGTERM or SIGHUP (if the
signal lands while the token is being stored, the entry is removed again).

- `--once`: mint a 2-minute session, use it, and revoke it, also when
  interrupted with Ctrl-C or SIGTERM. The keyring is not read or written and
  nothing is printed on stderr. Use it where a stored token is not wanted.
- `--forget`: revoke the cached session, delete the keyring entry, and print
  `{"version":1,"source":"t3","url":...,"forget":{"found":true,"revoke":"revoked","deleted":true}}`.
  `t3 auth session revoke` works on T3's local auth store, so this also works
  while the T3 server is down. If the revoke fails, the entry is kept (so the
  session id is not lost and `--forget` can be retried), `revoke` is
  `"failed"`, `deleted` is `false`, a `revokeNote` says why, and the exit
  status is 1. An expired or unreadable entry is just deleted (`revoke`:
  `"not_needed"`).
- `--ttl <dur>`: lifetime of a newly cached token, `<n>m`, `<n>h` or `<n>d`
  between `10m` and `30d` (default `2d`). A token already cached keeps its own
  expiry; run `--forget` first to replace it sooner.
- See or revoke sessions by hand with `t3 auth session list` (it never shows
  tokens; cached ones carry the label `llm-budget t3 (cached)`) and
  `t3 auth session revoke <session-id>`.

A session is only minted (and only cached) when the URL's host is loopback
(`localhost`, `127.0.0.0/8`, `::1`), so a token from the local `t3` CLI is
never sent to another host, and authenticated requests refuse redirects.
`LLM_BUDGET_T3_URL` sets the default URL, `LLM_BUDGET_T3_BIN` the `t3`
executable, and `LLM_BUDGET_T3_TOKEN` an existing bearer token to use instead
of minting one (required for a server on another host). That token wins over
`--once` and the cache, and is never revoked or stored.
`LLM_BUDGET_KEYRING_BIN` overrides the keyring tool's path and
`LLM_BUDGET_KEYRING_BACKEND` (`secret-tool` or `security`) its protocol.

Secrets never go on a command line, where `ps` would show them: `secret-tool
store` reads the secret from stdin. macOS `security add-generic-password`
only takes the password as an argument (`-w`), so llm-budget runs `security
-i` and writes the `add-generic-password ... -X <hex>` command to its stdin
instead, then reads the entry back to confirm it was stored.

## Development

```sh
npm test   # tsc + node --test
```

Tests never make authenticated network calls — `fetch` and `home` are injected.

## License

MIT
