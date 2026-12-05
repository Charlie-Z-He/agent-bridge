English | [简体中文](zh-CN/model-ledger.md)

# Model ledger and model floor

## What it solves

A Codex thread does not always run on the model you expect. A headless resume used to run with the
global default from `~/.codex/config.toml`, and a thread in the desktop app runs with whatever model
is set on it there. Work done by a weaker model then arrives as a normal report, and nobody can tell
afterwards which turn ran on what. The model ledger records, for every turn of the Codex lines the
controlled channel knows about, which model and reasoning effort it ran with and whether that met
the project's floor. For turns below the floor it can work out a redo, and show it as a dry run first.

It belongs to the controlled channel: it is active only in role mode (`managedChannel.rolesEnabled:
true`), and the redo step needs the external control script.

## What is recorded

While role mode is on, the node scans the transcripts of the watched lines every 30 seconds (turn it
off with `modelPolicy.enabled: false`). Watched lines are the Codex lines in the control policy's roles
and lines opened through the control side, plus `modelPolicy.lines`. Each finished turn appends one
record to `~/.agent-bridge/model-ledger.jsonl` (append-only). A turn still running is recorded once
when first seen and again when it ends; queries show the latest record of each turn.

| Field | Meaning |
|---|---|
| `line`, `thread`, `role`, `service` | Which line, its role, whether it is a service line |
| `turn_id`, `started`, `ended`, `outcome` | The turn and how it ended (`complete`, `aborted`, `unfinished`, `running`) |
| `model`, `effort` | From the turn's own `turn_context` record |
| `trigger` | `resume` (headless), `queue` (`codex queue` / the bridge) or `user` (typed in the app) |
| `task`, `job` | The bridge task and the controlled order it belongs to, if any |
| `verdict` | `ok`, `below`, `unknown` (model not in the rank table) or `exempt` |
| `redo_of` | Set on a redo turn: the turn it redoes |

**The floor.** `modelPolicy.floor` (default model `gpt-6.2-sol`, effort `high`) applies to every line
except service lines (`role: service`, plus `modelPolicy.serviceLines`), which may use any model. A
model ranked higher than the floor model in `modelPolicy.ranks` passes; the same model needs at least
the floor effort; a lower one is `below`. Turns before `modelPolicy.since` (or before the audit first
ran) are recorded without alerts, and `modelPolicy.exempt` (`[{line, from, to, reason}]`) marks turns
`exempt`. Every `below` or `unknown` turn sends one notice to the liaison and the secretary.

## Query the ledger

```powershell
node bin/agent-bridge.js models --below --since 2031-03-01T00:00:00Z --json
node bin/agent-bridge.js models codex:<thread-id>      # one line, as a text table
```

`models [thread | codex:<id> | prefix] [--below] [--since ISO] [--scan] [--json]`. `--below` keeps
`below` and `unknown` turns; a `--since` time without a zone counts as UTC; `--scan` runs one scan
before the query. Without `--json` it prints a one-line summary of the floor and one line per turn.

## Redo a below-floor turn: dry run first

```powershell
node bin/agent-bridge.js models plan <turn_id>          # what would happen, nothing changed
node bin/agent-bridge.js models drill [thread]          # dry run for every below-floor or exempt turn
node bin/agent-bridge.js models plan <turn_id> --run    # carry it out
```

`plan` and `drill` only print `{dry_run: true, steps, blocked, …}`. A plan has up to three steps:

1. **void**: the control script (`model-void`) voids the controlled reports filed during that turn, and
   the orders go back to "awaiting report";
2. **rollback**: the line's task branch is reset to where it was when the turn started;
3. **redo**: the turn's original input is queued into the thread again, with a fixed preface, and the
   thread is woken in the background.

Each step is checked before anything is done, and anything that is not safe is left alone and reported
in `blocked`. In particular:

- **Rollback** happens only when the turn has ended, the thread is idle and has no later turn; the
  worktree is used by this line alone; it is on a named branch that is not `main`, `master` or the
  default branch and is not checked out elsewhere; the HEAD before the turn comes from the reflog and is
  an ancestor of the current HEAD, which has not moved since the turn ended; and the turn's commits are
  in no other ref and cited by no other report. Before the reset, the old HEAD is kept as
  `refs/agent-bridge/rollback/<turn_id>`, and the commits (as a patch), uncommitted changes (as a diff)
  and files created during the turn are archived under `~/.agent-bridge/model-remedy/<thread>/<turn_id>/`.
- **Redo** happens only for turns that came through the bridge, into a Codex app thread whose own model
  setting in the app meets the floor. Turns the user typed in the app are only reported. A redo turn that
  is again below the floor is not redone a second time.
- Reports that already have a handling record are not voided.

`--run` takes one turn, only one judged `below`, and in role mode only from a verified caller that the
control side allows (the same check as for `codex wake`). It re-checks the rollback right before
resetting and stops at the first failing step.

**Automatic redo.** In role mode the node itself carries out this redo for newly finished `below` turns
of work lines after `since`. Set `modelPolicy.autoRollback: false` to keep only the ledger and the
alerts, and use `plan` / `drill` until you trust the conditions on your own repositories.

## Try it offline

```powershell
node test/model-ledger.js
node test/model-remedy.js
```

Both use temporary directories, fabricated transcripts and a stub control script. `model-remedy.js`
builds a throwaway git repository with a fixture turn `turn-low`, shows its dry run (void, roll the
task branch back by two commits, queue the order again), runs it, and then checks the cases that must
be left alone. Both are part of `npm test`.

## Limits

- Codex lines only, and only in role mode. The void step needs the external control script, which is
  not part of this repository.
- The turn records it reads (`task_started`, `turn_context`) are Codex's own transcript format, which is
  not documented and may change.
- The default rank table reflects the author's setup; set `modelPolicy.ranks` and `modelPolicy.floor`
  for yours. A model missing from the table is `unknown`: alerted, never redone.
- A rollback rewrites a task branch. The archive and the backup ref make it recoverable, but only for
  the files listed above.
