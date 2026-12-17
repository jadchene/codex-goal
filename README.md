English | [简体中文](./README_zh.md)

# codex-goal

Set a goal for a Codex CLI session with `goal <task>`. Codex keeps working in the same turn, even when native `/goal` is unavailable.

```text
goal Fix the missing filters in order exports. Add a regression test and verify that the exported row count matches the filtered list.
```

## Install

Requires Node.js 24.14 or later and Codex CLI with hooks support.

Open a terminal in the package directory. To build from source, first run `npm ci` and `npm pack` in the repository root.

```sh
npm install -g ./jadchene-codex-goal-0.1.0.tgz
codex-goal hooks create
```

Restart Codex. Open `/hooks` to review and trust the eight new hooks. Type `goal` in a new session to verify that it shows a thread ID and `No goal.`

## Usage

Each session has its own goal. Ask questions or add instructions while Codex works. Press **Esc** to pause immediately.

| In Codex | Action |
| --- | --- |
| `goal` | Show the objective, status and usage |
| `goal pause` / `goal resume` | Pause or resume |
| `goal edit` | View the objective or add the revised text on the next line of the same message to edit it without resetting usage |
| `goal <new task>` | Start a goal. If the current goal is unfinished, send `goal replace` as your next message to confirm and reset usage |
| `goal clear` | Remove the goal and keep workspace changes |

Token, continuation and time limits are optional and off by default.

```text
goal --tokens 20000 --max-continues 6 --max-minutes 30 Fix order exports and verify row counts
```

Use `goal resume` after reaching the count or time limit. If the token budget runs out, add tokens with `goal resume --add-tokens 10000`. Usage is recorded after each request and can exceed the budget.

## Uninstall

```sh
codex-goal hooks delete
npm uninstall -g @jadchene/codex-goal
```

Uninstalling keeps the goal database at `$CODEX_HOME/codex-goal/goals.db`. `CODEX_HOME` defaults to `~/.codex`.

[MIT](./LICENSE) · [Third-party notices](./THIRD_PARTY_NOTICES.md)
