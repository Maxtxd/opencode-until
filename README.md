# opencode-until

[![CI](https://github.com/Maxtxd/opencode-until/actions/workflows/ci.yml/badge.svg)](https://github.com/Maxtxd/opencode-until/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node 22+](https://img.shields.io/badge/node-22%2B-brightgreen.svg)](package.json)
[![Site](https://img.shields.io/badge/site-maxtxd.github.io%2Fopencode--until-1f7a4d.svg)](https://maxtxd.github.io/opencode-until/)

A verifiable completion loop for [OpenCode](https://opencode.ai) V2 plugins. **Docs and demo: [maxtxd.github.io/opencode-until](https://maxtxd.github.io/opencode-until/)**

`/until <command>` stores a goal for the session, runs your check command, and keeps the agent working until that command **actually exits 0**. The model never decides it is done — your test suite, build, typecheck, or script does.

```bash
/until npm test
```

The check fails → the agent gets the failing output and keeps working → the plugin re-runs the check after every turn → exit 0 ends the loop.

**What the first prompt looks like**

````text
[until 1/10] Work until this command exits 0:

    npm test

The plugin ran it in /repo before starting you. It exited 1 in 2.4s.

--- check output (tail) ---
```text
FAIL src/cart.test.ts
  ✗ applies the discount before tax (expected 89, got 100)
...
```
--- end check output ---
````

**When it passes**

```text
until: passed — `npm test` exited 0 on check 3/10 (1.8s). Loop finished.
```

## Why not just a prompt?

Prompt-only loops ("keep going until the tests pass") depend on the model believing its own claim that the tests pass. This plugin runs the command itself:

- **Deterministic exit** — only `exit 0` from the real process ends the loop. Non-zero, timeouts, and spawn errors all count as failures.
- **Compaction-proof** — a context hook injects the active goal, attempt count, and last failure into every request, so the goal survives compaction and long sessions.
- **Stall protection** — identical failing results in a row (`--stall`, default 3) stop the loop and tell the agent to change approach instead of spinning.
- **Bounded** — attempt cap (`--max`, default 10), per-check timeout (`--timeout`, default 180s) with process-tree kill, and output capped to a tail.
- **Permission-aware** — while a permission dialog is pending the session is idling, and the plugin does not nudge over it.
- **No orphan checks** — one check per session at a time; a new `/until` or `/until stop` aborts the old run. Timeouts kill the whole process tree.
- **Cancellable** — `/until stop` finishes cleanly at any point; `/until status` shows where the loop stands.

## Install

Add the plugin to `opencode.jsonc`:

```jsonc
{
  "plugins": [
    { "package": "opencode-until" }
  ]
}
```

Or with options:

```jsonc
{
  "plugins": [
    {
      "package": "opencode-until",
      "options": {
        "maxAttempts": 10,
        "timeoutSeconds": 180,
        "stallLimit": 3,
        "tailChars": 4000
      }
    }
  ]
}
```

Requires OpenCode V2 (`@opencode/plugin` 2.3.x) and Node 22+ (the package ships TypeScript sources, loaded natively by OpenCode).

## Commands

| Command | What it does |
| --- | --- |
| `/until <command>` | Run `<command>` in the session directory. If it already exits 0, the loop is done. If not, the agent gets the output and works; the check is re-run after every turn. |
| `/until --max 5 <command>` | Give up after 5 checks (1–50, default 10). |
| `/until --timeout 300 <command>` | Per-check timeout in seconds (1–3600, default 180). |
| `/until --stall 4 <command>` | Stop after 4 identical failing results in a row (2–20, default 3). |
| `/until status` | Show the loop for this session: command, checks used/left, last result. |
| `/until stop` | Cancel the loop. |
| `/until help` | Usage. |

Flags go before the command, or after `--`:

```
/until --max 5 --timeout 120 -- npm test -- --runInBand
```

Anything after the command starts belongs to the command. Starting a new `/until` replaces the previous loop for the session.

The agent also gets one read-only tool, `until_status`, so it can check the attempt count without spending a command turn.

## What the model sees

Every prompt the plugin sends includes the check command, the attempt count, and the tail of the failing output, fenced in a code block and labelled as untrusted command text. The context hook adds:

```xml
<until-loop status="active" attempt="2" max="10" remaining="8" check="npm test" directory="/repo">
A verifiable completion loop is active for this session. You are not done until the check command exits 0.
Last check: exit 1 · 2.4s (check 2 of 10, identical result 2 times in a row).
- The plugin runs the check itself after every one of your turns; you do not need to ask it to.
- Keep working until the check passes. Do not stop early or ask the user to confirm it.
- Do not edit, skip, or weaken the check command; it is the user's acceptance test.
- If the same failure repeats, change approach or fix the root cause instead of repeating yourself.
- Only report yourself blocked if you genuinely cannot make progress; say exactly why.
</until-loop>
```

## When does the loop end?

| Status | When | What you see |
| --- | --- | --- |
| `passed` | The check exited 0 | `until: passed — ...` |
| `exhausted` | Check count reached `--max` | `until: exhausted — ...` |
| `stalled` | `--stall` identical failing results in a row | `until: stalled — ...` |
| `stopped` | `/until stop` or the session was deleted | `until: stopped — ...` |

Terminal states are stored too, so `/until status` still answers after a restart. `session.deleted` removes the stored state.

## Output handling

- stdout and stderr are combined, ANSI escape sequences and control bytes are stripped, and line endings are normalized.
- The last `tailChars` characters are kept for prompts; the loop's own copy is capped at 64 000 characters. Truncation is marked with `[… truncated]`.
- Stall detection hashes `(exit code, timed out, cleaned output)`, so a build that fails the same way every time is caught, while any change in output looks like progress.

## Configuration

| Option | Range | Default |
| --- | --- | --- |
| `maxAttempts` | 1–50 | 10 |
| `timeoutSeconds` | 1–3600 | 180 |
| `stallLimit` | 2–20 | 3 |
| `tailChars` | 400–16000 | 4000 |

Command flags override the configured defaults for that loop.

## Development

```bash
npm install
npm run typecheck
npm test
```

The suite is 55 offline tests on Node's built-in test runner: argument parsing, loop state transitions, rendering, ANSI stripping, real spawned checks (pass, fail, timeout kill, abort, output cap), and the plugin wired through a mock V2 context (command → first prompt → idle → continuation → pass/stall/exhausted, context hook, permission pause, stop, cleanup).

Source layout:

```
src/index.ts    plugin wiring: storage, commands, event loop, context hook, tool
src/loop.ts     pure state machine and decisions
src/parse.ts    /until argument grammar
src/check.ts    bounded command runner with timeout and tree kill
src/render.ts   every string the user or model sees
src/ansi.ts     escape stripping and tailing
```

## License

MIT
