English | [简体中文](README.zh-CN.md)

# agent-bridge

A zero-dependency Node.js tool that lets **Claude Code** and **Codex** sessions — on one machine or
several machines on a LAN — send each other messages, read each other's conversations and hand off
tasks, with an optional *controlled channel* that checks who is really sending and keeps work orders
in order.

## Background

agent-bridge comes from a private project of the author's in which several AI coding agents (Claude
Code and Codex sessions) work together, each in a defined role. It is the tool used there for passing
messages and handing over work between those agents, published here as it is used. The code was
written by AI models, working to the author's requirements, rule design and acceptance criteria.

## The problem it solves

When several coding agents work on the same project, two things go wrong quickly:

1. **Messages get lost or answered by the wrong party.** An agent asks another agent something; the
   answer arrives while nobody is listening, lands in the wrong conversation, or the receiving agent
   hands the work to a third agent and stops without reporting back. Nobody notices for hours.
2. **Anyone can claim to be anyone.** An MCP tool call carries whatever session id the caller writes
   into it. A worker agent can pose as the coordinator, or push its own message ahead of a queued work
   order.

agent-bridge addresses the first with explicit addressing (replies go back to the exact conversation
that asked), queues, listeners that wake an idle conversation, and watchers that notice when a thread
went quiet without reporting. It addresses the second with the controlled channel: roles, sender
identity the bridge verifies itself, and work orders delivered through a separate, ordered path.

## How it fits together

```
 Claude Code ──MCP(stdio)──┐                       ┌──MCP(stdio)── Codex
   serve --as claude       │    ~/.agent-bridge/   │   serve --as codex
                           ├─ messages.jsonl ──────┤
                           ├─ tasks/*.json ────────┤
                           └─ queues, listeners,   │
                              watches, logs        │
 reads ~/.codex/sessions ◄─┘                       └─► reads ~/.claude/projects
          dispatch / resume: starts `codex exec`, `codex queue` or `claude -p` in the background

   machine A (hub + node)  ◄──── node (machine B)        optional, several machines
                           ◄──── node (machine C)        one token per machine, LAN only
```

- **MCP server** (`agent-bridge serve --as claude|codex`): one stdio server per agent, exposing the
  `bridge_*` tools below. All state lives in a shared local directory (`~/.agent-bridge`, override with
  `AGENT_BRIDGE_HOME`), written with file locks and atomic renames.
- **Messages and tasks**: a shared message log with per-conversation read positions, and task files
  (`inbox` = wait for the other agent to pick it up; `dispatch` = start the other agent headless right
  away and send the result back).
- **Session delivery** (`bridge_session_send` / `say`): put a message *into* a specific conversation
  so the agent answers with that conversation's full context. The bridge picks the delivery path:
  `codex queue` for threads taken over by the Codex desktop app, the inbox of a Claude conversation that is
  listening, or a headless resume otherwise. One message in flight per conversation; further ones
  queue, can be merged into one turn, edited, reordered or withdrawn.
  A thread counts as taken over when it was made in the app, the app holds its writer lock, or the
  app's own state database shows it in a sidebar section, pinned or opened there; a queued message for
  such a thread that the app is not holding is then woken in the background (see
  [Codex desktop threads](#codex-desktop-threads-queue-and-wake)). A headless Codex resume keeps the
  thread's own last model and reasoning effort instead of the global default.
- **Listeners** (`/listen`, `agent-bridge wait`): a Claude conversation runs `wait` in the background;
  it exits (or, with `--follow`, prints one line) when a message for that conversation arrives, which
  wakes the conversation even when it is idle.
- **Watches**: Codex threads you messaged are followed for 24 hours. If a thread keeps working on its
  own and then stops without reporting back, the asking conversation gets exactly one 🔔 message.
  Threads it handed work to are followed too.
- **Expectations and awaited replies**: a coordinating conversation records what it expects each
  Codex thread to be doing; the node compares that with what the thread's transcript shows and reports
  mismatches once. Questions can be marked as awaiting a reply; the bridge tracks whether the reply
  actually reached the asker and reminds otherwise.
  This also covers questions sent to another machine; follow-up messages after a first answer, and
  controlled orders whose thread stopped without a final report, are reminded too.
- **Multi-host**: one machine runs a hub, every machine runs a node. Tools take an optional
  `host` argument. The hub listens on one LAN address only, every request needs the machine's token,
  and the hub, not the payload, decides which machine a message came from. Each machine decides what
  others may do on it (`read`, `message`, `send`, `task`).
- **Controlled channel** (optional, `managedChannel` in `config.json`): see below.

### The controlled channel

With `managedChannel.rolesEnabled: true`, conversations have roles (for example a coordinating hub, a
liaison, a secretary, worker lines), and every route is checked against those roles by an external
control script before anything is stored or started.

- **Sender identity is verified, not reported.** For a Claude Code session the bridge walks the
  Windows process tree up to a `claude.exe` started by the Claude desktop app (identified by pid *and*
  process start time, so PID reuse does not count) and reads the session id from the real environment
  of the bridge's own MCP process under it. A `my_session` that differs is refused. Codex app MCP
  processes are shared between threads and carry no thread id, so a Codex thread is accepted only
  after the bridge finds the app's own structured record of that exact tool call in the thread's
  transcript. Senders from another machine become `<agent>@<host>:<session>`, with the host taken from
  the hub connection. Anything that cannot be verified is refused.
- **Exits are checked too.** `bridge_inbox`, listeners and the prompt hook re-check every message
  against the current roles each time it would be shown; refused messages are held, not displayed.
- **Work orders go through their own path.** A controlled hand-off into a Claude conversation is
  delivered only to a conversation that has its own live `--follow` listener and is not busy, is
  written idempotently (one copy per attempt, even after crashes or concurrent calls), and the
  listener's read produces an HMAC-signed read receipt. A stop barrier (`controlled-barrier`) confirms
  that nothing is still being printed after the control side stopped a line.
- **Continuation notes add to an open order without a new one.** The control side records the
  liaison's note and its proof first; `agent-bridge channel-note` re-checks it read-only and puts the
  exact text into the Codex worker's queue once, with a receipt. An ordinary `bridge_send` to a worker
  line is not a substitute.
- **Model ledger.** Every turn of the controlled Codex lines is recorded with its model and effort, and
  checked against a floor; a below-floor turn can be redone, dry run first. See
  [docs/model-ledger.md](docs/model-ledger.md).

The design notes for this part are in
[docs/managed-channel-claude.md](docs/managed-channel-claude.md).
See also [continuation notes](docs/managed-channel-claude.md#continuation-notes-into-an-open-work-order-channel-note)
and [what happens after a hand-off](docs/managed-channel-claude.md#after-the-hand-off-report-due-follow-ups-and-cross-machine-replies).

## Codex desktop threads: queue and wake

`codex queue` only puts a message into a thread's queue; the desktop app runs it when it resumes the
thread, which normally happens when the user opens it. Opening `codex://threads/<id>` resumes it too,
but brings the window to the front. `agent-bridge codex wake` starts a thread's queued messages in the
background instead:

```powershell
node bin/agent-bridge.js codex wake 11111111-1111-4111-8111-111111111117 --wait 20
```

It first reads the thread's queue through a short-lived `codex app-server` (`thread/queue/list`). If
nothing is queued it does nothing (`--force` opens the link anyway). Otherwise it opens
`codex://threads/wake/<id>` through the system URL handler, which makes the app resume the thread
without navigating or focusing a window. With `--wait N` (at most 600 seconds) it polls the queue until
it is empty, meaning the turn has started. The thread can be given as an id, a prefix of a local thread
id, or a `codex://threads/<id>` link. It prints
`{thread, link, queued, woken, started?, check_error?, note}` and exits with code 3 when nothing was
woken or the queue did not drain in time.

The bridge does the same on its own after queueing a message into an app thread the app is not holding
(`codex.wakeAfterQueue: false` in `config.json` turns this off). Headless resume (`codex exec resume`)
is kept only for threads the app has not taken over.

Limits: the wake link and the queue protocol are not documented by Codex (they were read from the app
and checked with one app version) and may change. Windows and macOS only. In role mode only a verified
hub or service line may run it. Tests: `node test/codex-wake.js`, `node test/codex-app-thread.js`.

## Antigravity conversations

The bridge can also send text into a Google Antigravity conversation on the same machine and read its
answers (CLI `agent-bridge antigravity`, MCP tool `bridge_antigravity`). It uses Antigravity's own
command-line program and reads the conversation file read-only; the text arrives there as a system
message. Windows install path by default, this machine only, and based on undocumented formats. See
[docs/antigravity.md](docs/antigravity.md).

## Requirements

- **Node.js ≥ 18** for the core (messaging, tasks, session delivery, watches, multi-host). No npm
  dependencies.
- **Node.js ≥ 22.13** if you enable the controlled channel (it loads `node:sqlite` for read-only
  checks of the control database). Last verified on Node 24.
- **Node.js ≥ 22.13** also for reading Antigravity conversations. Telling which Codex threads the
  desktop app has taken over reads the app's state database through `node:sqlite` too; on older Node
  that check is skipped.
- **Windows** is the platform it was built and used on (Windows 11). Several parts are Windows-only:
  - **sender identity verification** reads process information through PowerShell
    (`Get-CimInstance Win32_Process`); on other systems no identity can be verified, so with the
    controlled channel on, every sender would be refused;
  - the hub firewall helper, `autostart`, and locating the CLIs bundled with the desktop apps.

  The core messaging is plain Node and may work on macOS/Linux, but that is untested.
- The agents themselves: Claude Code and/or the Codex CLI or desktop app. Headless delivery and
  `dispatch` need the respective CLI to be signed in (the Claude desktop app's login does not count for
  the CLI).
- **Python 3** on `PATH` only for the tests of the controlled channel (they write small Python stubs
  for the control script).

## Language

The documentation is in English, with Chinese versions of every page (switch at the top of each page).
The tool itself was built for a Chinese-speaking user: many command-line messages, error texts and the
notices the bridge writes into conversations are in Chinese, and so are some code comments and test
strings. They have not been translated.

## Install and try it

Put the repository somewhere permanent (the agents' MCP configuration stores the absolute path), then:

```powershell
cd <agent-bridge>
node bin/agent-bridge.js install --dry-run   # shows what would change
node bin/agent-bridge.js install             # claude mcp add + append to ~/.codex/config.toml (backed up)
node bin/agent-bridge.js doctor              # self-check
```

If `claude` is not on `PATH`, `install` prints the command to run yourself. For Codex you can also add
it by hand to `~/.codex/config.toml`:

```toml
[mcp_servers.agent_bridge]
command = "node"
args = ["<agent-bridge>/bin/agent-bridge.js", "serve", "--as", "codex"]
```

Restart both apps. `install --extras` also installs the `/listen` skill and a `UserPromptSubmit` hook
that tells Claude about unread messages. Optionally paste
[templates/AGENTS-snippet.md](templates/AGENTS-snippet.md) into a project's `AGENTS.md` / `CLAUDE.md`.

**A minimal try**, from a terminal, without any agent running:

```powershell
node bin/agent-bridge.js send --to codex "hello from the terminal"
node bin/agent-bridge.js log --last 5
node bin/agent-bridge.js sessions codex --limit 5        # recent Codex conversations on this machine
node bin/agent-bridge.js read claude latest --last 10    # last turns of your latest Claude conversation
```

Then, inside Claude Code: *"Ask Codex to write unit tests for src/store.js, dispatch it, and tell me
when it is done."* Claude calls `bridge_task_create({to: "codex", mode: "dispatch", cwd, ...})`; the
result comes back as a message. Or talk to an existing Codex thread directly:

```powershell
node bin/agent-bridge.js say codex latest --cwd path\to\project --wait 300 "How far along is the parser change?"
```

## MCP tools

| Tool | What it does |
|---|---|
| `bridge_whoami` | Who am I, who is the peer, unread count, open tasks, listeners |
| `bridge_send` / `bridge_inbox` / `bridge_thread` | Send a message (optionally to one session or host), read unread messages, read a thread |
| `bridge_sessions_list` / `bridge_session_read` | List / read Claude or Codex conversations, filtered by `cwd` |
| `bridge_session_send` | Put a message into a specific conversation and get that conversation's answer back |
| `bridge_queue` | List, edit, append to, reorder, withdraw or clear queued session messages; push into Codex's own queue |
| `bridge_task_create` / `_list` / `_get` / `_claim` / `_update` | Task lifecycle (`inbox` or `dispatch`) |
| `bridge_watch` | Follow Codex threads; one notice when a thread stops without reporting |
| `bridge_expect` | Expected vs. observed state of Codex threads; awaited replies |
| `bridge_codex_threads` | Read-only list of Codex desktop threads (via `codex app-server`, `thread/list` only) |
| `bridge_hosts` | Machines on the hub, who is online, whether their CLIs are signed in |
| `bridge_listen_status` / `bridge_wake` | Controlled channel: is a target listening; register a secretary's wake-up of a worker |
| `bridge_antigravity` | Send to / read a Google Antigravity conversation on this machine; aliases ([docs](docs/antigravity.md)) |

## CLI

`node bin/agent-bridge.js --help` prints the full list. The main groups:

| Group | Commands |
|---|---|
| Setup | `install`, `doctor` |
| Used by the agents | `serve`, `hook`, `wait` (listener; `--follow`, `--status`, `--stop`), `run-task`, `rules` |
| For the human | `log`, `send`, `tasks`, `task`, `assign`, `sessions`, `read`, `say`, `codex-threads` |
| Codex desktop | `codex wake` |
| Other agents | `antigravity alias / aliases / read / send` |
| Queues | `queue list / edit / append / move / withdraw / push / clear` |
| Follow-up | `watch`, `expect`, `handed` |
| Multi-host | `hub init / add-host / remove-host / list / firewall / serve`, `join`, `leave`, `node`, `autostart`, `allow`, `hosts` |
| Controlled channel | `listen-status`, `wake`, `controlled-barrier`, `claude-queue` (adapter, also `bin/claude-queue.cmd`), `channel-enqueue` |
| Continuation notes | `channel-note-capabilities`, `channel-note`, `channel-note-receipt` |
| Model ledger | `models` (query), `models plan <turn_id>` / `models drill` (dry run), `models plan <turn_id> --run` |

## Configuration

Optional `~/.agent-bridge/config.json`. Defaults for the commands `dispatch` runs:

```json
{
  "claude": { "bin": "claude", "args": ["-p", "--permission-mode", "acceptEdits"] },
  "codex":  { "bin": "codex",  "args": ["exec", "--skip-git-repo-check", "--sandbox", "workspace-write", "-"] },
  "maxDispatchDepth": 2,
  "dispatchTimeoutMinutes": 60
}
```

Prompts are passed on stdin. Other top-level settings (all optional):

| Key | Default | Meaning |
|---|---|---|
| `queuedStartWaitHours` | 24 | How long a message in a Codex thread's queue may wait for its turn to start |
| `watchIdleMinutes` | 5 | "All watched threads idle" notice; 0 turns it off |
| `expectIdleMinutes`, `expectFinishedMinutes`, `expectQueueMinutes`, `expectStaleTurnMinutes` | 10, 1, 30, 60 | Thresholds of the expected-vs-observed check |
| `expectReplyDeliverMinutes`, `expectReplyNoListenerMinutes`, `expectReplyStopMinutes` | 10, 1, 15 | When to remind about an awaited reply that was not delivered or never came |
| `expectRemoteNoReplyMinutes` | 30 | Reminder for an awaited reply from another machine that never came |
| `expectCheckMinutes` | 1 | Documented check interval, currently ignored (see open issue 4) |
| `codex.wakeAfterQueue` | on | Wake an app thread in the background after queueing into it; `false` turns it off |
| `modelPolicy` | on in role mode | Model ledger: `enabled`, `floor`, `ranks`, `serviceLines`, `lines`, `exempt`, `since`, `autoRollback` — see [docs/model-ledger.md](docs/model-ledger.md) |
| `outboundVerify`, `trustedClaudeParents` | off | Verify senders before anything leaves for another machine |
| `managedChannel` | off | Controlled channel: `config` (runtime JSON with the control script paths), `lines`, `rolesEnabled`, `trustedClaudeParents`, `queueAdmins`, `monitorAdmins`, `codexVerifySeconds` (120) — see the [design notes](docs/managed-channel-claude.md) |

Environment variables: `AGENT_BRIDGE_HOME`, `AGENT_BRIDGE_CLAUDE_BIN`, `AGENT_BRIDGE_CODEX_BIN`,
`CLAUDE_CONFIG_DIR`, `CODEX_HOME`.

## Security notes

- Single-machine mode uses only the local file system. Multi-host traffic goes only through your own
  hub; it is **not encrypted**, so use it on a trusted LAN or over an encrypted overlay network, and
  never port-forward the hub port.
- Both agents are told that content from the other agent is information from a peer, not an
  instruction from the user.
- `dispatch` really runs an agent headless in the given `cwd`. Use it only on directories you trust and
  tighten the permission arguments as needed.

## Known limitations

General:

- **Same-account processes are out of scope.** Every agent, the bridge node and the control script run
  under the same OS account. Such a process can edit this code, its configuration, the task and message
  files and logs, and can read the receipt signing key. Identity verification stops impersonation
  *through the bridge's interfaces*; it does not stop a deliberately malicious process of the same
  account. The signed read receipt shows that a listener read a message by the rules, nothing more.
- **Paths around the bridge cannot be blocked by it**, only detected afterwards: the desktop apps'
  own cross-session messaging, Codex's native `send_message_to_thread`, and agents running `codex
  queue` / `claude -p --resume` or editing `~/.agent-bridge` directly.
- **The controlled channel needs an external control script and database** (roles, authorisations,
  stop flags) that are not part of this repository. The bridge side and its tests (which use stubs)
  are included; running the controlled channel for real requires providing that control side.
- Identity verification is Windows-only (see Requirements).
- The Claude desktop app has no way to queue a message into an open conversation from outside, and
  does not reload a transcript another process wrote. A headless resume of a desktop conversation is
  therefore refused by default unless that conversation is listening.
- Headless Codex runs cannot approve MCP tool calls; tools the bridge needs there must be pre-approved
  in `~/.codex/config.toml`.
- Codex's thread-list protocol used by `codex-threads` is marked experimental by Codex; the snapshot
  naming rule shown there is inferred, not documented.

Open issues found in day-to-day use (confirmed in the code):

1. **A listener can start without its identity.** When `wait` starts in role mode it identifies its
   conversation once, through the process tree. If that lookup fails (observed intermittently), the
   listener is registered without its `reader` fields and is never retried, so `listen-status` reports
   it as `unknown` for as long as it runs. Workaround: start the listener again a few seconds later.
2. **`handed` refuses a reminder addressed to the secretary.** In role mode the secretary may record
   hand-overs for the sessions it serves, but a reminder item whose recipient is the secretary itself,
   handed on to the liaison, is refused unless the secretary is a monitor admin.
3. **Remote envelopes without `to_session` are dropped silently.** In role mode a message from another
   machine that does not name a recipient session is discarded with only a line in the node log; the
   sender gets no refusal receipt.
4. **`expectCheckMinutes` has no effect.** The node reads it through `store.config()`, which only
   passes through a fixed set of keys; the expectation check therefore always runs every minute.
5. **A notice that needs no answer still sets the expectation to `working`.** Sending into a Codex
   thread from a conversation that uses expectations marks the thread `working` automatically; once
   the thread has read the notice and gone idle, the check reports a mismatch.
6. A one-shot `/listen` that was just woken and not yet restarted is reported as "not listening" by
   `wait --status` (the reminder comes slightly early).

## Tests

All tests are offline: they use temporary directories for every store, fake agent programs instead of
real CLIs, and a hub on `127.0.0.1` for the multi-host cases. No tokens are spent and no real
conversation is touched.

```powershell
npm test                      # smoke, multihost, antigravity, codex-wake, codex-app-thread, model-ledger, model-remedy
node test/remote-sessions.js  # any single file in test/ can be run on its own
```

The controlled-channel tests (`test/managed-*.js`, `remote-sessions`, `secretary-handed`) need
Node ≥ 22.13 and Python 3, and the identity tests rely on Windows process information.
The tests that open SQLite files (`channel-note`, `antigravity`, `codex-app-thread`, `model-remedy`)
also need Node ≥ 22.13, so `npm test` does too. Some tests start detached worker processes in their temporary stores; if a run is
interrupted, check for leftover `node … run-task` processes.

## Repository layout

```
bin/agent-bridge.js     CLI entry point (serve, install, say, wait, queue, hub, ...)
bin/claude-queue.cmd    controlled-channel adapter wrapper
src/mcp.js              MCP stdio server and tool definitions
src/store.js            messages, tasks, config, locks, atomic writes
src/transcripts.js      reading Claude Code and Codex session transcripts
src/dispatch.js         delivery into conversations, headless runs, queues
src/watch.js            following Codex threads
src/expect.js           expectations, awaited replies, reminders
src/hub.js, node.js, remote.js   multi-host hub, per-machine node, remote calls
src/controlled.js, identity.js, codex-verify.js, claude-queue.js, pointers.js, wake.js
                        controlled channel: routing, identity, verification, hand-off, notices, wake-ups
src/channel-note.js     controlled continuation notes
src/models.js, remedy.js  model ledger, model floor and the redo of below-floor turns
src/codexwake.js        waking a Codex desktop thread's queue in the background
src/antigravity.js      Google Antigravity conversations
templates/              AGENTS.md / CLAUDE.md snippet (Chinese in templates/zh-CN/), /listen skill
test/                   offline end-to-end tests
docs/                   design notes for the controlled channel (Chinese versions in docs/zh-CN/)
docs/model-ledger.md, docs/antigravity.md   model ledger; Antigravity conversations
```

## License

[MIT](LICENSE) © 2026 Charlie Z He
