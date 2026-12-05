English | [简体中文](zh-CN/managed-channel-claude.md)

# Controlled channel · Claude side (S1–S5)

This document describes how the bridge, in role mode (`managedChannel.rolesEnabled: true`), decides who
the sender is, at which entry points it intercepts, what it can only detect after the fact, and the S5
draft of a PreToolUse hook. The control database, the authorisation index and the stop command belong
to an external control script (`channel_control.py`) that is not part of this repository.

Terms used below: the roles registered in the control database are the **hub** (the coordinating Codex
thread, also called the *main line*), **service lines** (e.g. the **liaison**, which coordinates with
the user, and the **secretary**, which keeps other sessions running), and **worker lines**. A **work
order** is a controlled hand-off authorised by the control side; a **stop** freezes a line.

## Operating rules

- **A managed Claude worker line must keep a listener running at all times** (`/listen`, or
  `agent-bridge wait --as claude --follow` under the Monitor tool). Work orders are delivered only to a
  conversation that has *its own* live listener and is not busy. Without one, the work order waits in
  the bridge: it is not resumed headless and not left in the inbox to be shown at the user's next
  prompt. The secretary or the user is responsible for keeping worker lines listening. When a listener
  comes back, queued work orders are delivered then.
- A listener the secretary runs on behalf of another conversation does not count as that
  conversation's own listener.
- The user typing directly in a window, and `channel_control.py stop`, do not go through the route
  checks here and are not affected.
- There is no registered `user` identity. In role mode, command-line calls without a verifiable
  identity (`--from user`, not running inside a Claude conversation, a cleared environment) are refused.

## Sender identity (S1)

The bridge accepts only identities it can verify itself. Whatever the caller says about itself does not
count: `my_session`, environment variables the caller could set itself, session ids reported by another
machine.

| Caller | How it is verified | If it cannot be |
|---|---|---|
| MCP of a Claude conversation (`bridge_session_send` / `bridge_send`) | `CLAUDE_CODE_SESSION_ID` in the MCP process environment, provided its parent is a trusted `claude.exe`: one started by the Claude desktop app (`C:\Program Files\WindowsApps\Claude_*\app\Claude.exe`, not writable by the user; other install locations must be listed in `managedChannel.trustedClaudeParents`) and started after that app. Processes are identified by pid plus OS start time, so PID reuse does not count. `my_session` must match. | Refused |
| MCP of the Codex app | Not verifiable: the Codex app shares its MCP processes between threads, and their environment has no thread id (measured 2026-11-28: none of 6 processes had `CODEX_THREAD_ID`). | Always refused, the Codex hub included (but see "Item 1" below) |
| CLI `agent-bridge say …`, listener `wait` | Walk up the process tree to the nearest trusted `claude.exe`, then read the real `CLAUDE_CODE_SESSION_ID` from the memory of the `agent-bridge serve --as claude` process that this `claude.exe` started. No writable registration file is used. The environment variable must match. | Refused, with a readable message |
| Another machine | The sender becomes `<agent>@<host>:<session>` (the host is filled in by the hub from the join token). The sending node must have verified that session, and it must not be one of this machine's sessions; an error while checking local sessions counts as a refusal. If the role registry has no such host-qualified key, the route is refused. | Refused, with a receipt to the sender |
| Notices written by the bridge itself (🔔, expectation reminders, task notices) | Checked as "target sends to itself": may reach the hub and service lines, not worker lines. | Refused |
| Replies the bridge collects from the target conversation | Read by the bridge from that conversation's own transcript or listener; the sender counts as verified. | n/a |

Assumption: the machines themselves are trusted (through their join tokens). This protects against
agents posing as other agents, not against machines posing as other machines. Other machines must run
the same bridge version to attach verification marks; messages from older nodes count as unverified.

## Entry points covered (S2)

**Sending side**
- `bridge_session_send` / `say`, both into a listener and as a headless resume
- `bridge_send`, and every write into a Claude conversation's inbox (`store.sendMessage`)
- tasks queued before (`runTask` pre-check, for every agent)
- receiving side for other machines: checked by the destination node, with a receipt to the sender on
  refusal

**Exit side**
- `bridge_inbox`
- `wait` / listeners
- the prompt hook, including the awaited-reply hook text

Exit rules:
- Every time a message would be shown it is re-checked against the current roles; no permission is
  stored (if roles change, old messages follow). Within one process each sender/target pair is asked
  only once.
- Only notices written by the bridge itself (marked `notice`) are checked as "target to itself"; a
  message without a sender session is not a notice and always needs a verified sender.
- Refused messages are held, recorded in `route-held.json`, and not shown to the conversation.

## Controlled hand-off into a Claude conversation (S3)

**Runtime configuration**: the JSON that `managedChannel.config` points to contains, besides `python`,
`script` and `db`, two more entries:
- `claude_queue_bin`: absolute path of this repository's `bin/claude-queue.cmd`.
- `claude_read_key`: absolute path of the signing key.

Both must match the entries of the same name in the control database's policy.

**Adapter** (`claude_queue_bin queue --session <native session id>`):
- The body is read from stdin (raw UTF-8 bytes).
- The environment variable `CHANNEL_BRIDGE_TASK_ID` is used only to locate the task, never as
  authorisation.
- The adapter checks the task: `to=claude`, the native `session.id`, `controlled.line=claude:<id>`,
  status `open`, already dequeued. It also checks the work-order number and attempt number in the body.
- The `.cmd` wrapper returns Node's exit code unchanged.

| Exit code | Meaning |
|---|---|
| 75 | Cannot deliver now; nothing was written. Possible reasons: the target has no listener of its own (`wait --follow`), the listener is run by the secretary, the listener process does not belong to the target, or the target is busy. |
| 0 | Written to the target's inbox, read by its own listener; the signed receipt is stored in the task. |
| 2 | Written, but no valid receipt within 15 seconds. The item stays in the inbox; when the listener comes back it takes exactly this item, and the node signs the late receipt. Calling again for the same attempt does not write a second copy. |
| 1 | Failed before writing; nothing was written. |

**Bridge controlled worker**:
- Before handing off, it waits with 4, 8, 16 s backoff until the target "has its own `--follow`
  listener and is not busy", then checks the stop state and configuration once more.
- After calling `bridge-handoff` it branches on the returned JSON `state`: `delivered` → recorded as
  awaiting_report; `bridged` with `retryable` → retried after backoff; `uncertain` → recorded as
  uncertain, never redelivered.
- When the control database later moves to delivered or reported, queries show that.

**Listener**:
- On start, `wait` determines its own conversation through the process tree and records it as `reader`
  in the listener registration.
- Controlled messages are shown only by a `--follow` listener whose `reader` is the target
  conversation, in full, never truncated.
- After showing one, the listener records an unsigned `read_event` on the task (reader, reader_pid,
  read_at, attempt).
- While the line is stopped, or once the task is withdrawn, the listener does not show controlled
  messages. A stop that lands between writing and reading therefore holds the message; the same item is
  shown after the stop is lifted.
- `bridge_inbox` and the prompt hook never show controlled messages.

**Signing** (`signPending` in `src/claude-queue.js`): only the adapter (while waiting) and the node
(late reads) sign. Before signing they check that:
- the read event's attempt matches the write;
- `reader` is the target conversation;
- `reader_pid` is that conversation's registered `--follow` listener;
- that process really belongs to the target conversation according to the process tree.

`read_mac` uses the `claude-read-v1` format agreed with the main line (compact JSON array,
HMAC-SHA256, lower-case hex). The body digest covers the bytes actually stored in the inbox. In the
tests the signature is checked by independent Python code.

**What the read receipt means (decision: everything keeps running under one Windows account)**: the
signed read receipt only shows that "a listener read it by the rules"; it is not a defence against
forgery by a process with the same rights. The liaison, the secretary, the worker lines, the bridge
node and the control script all run under the same account, and any of them can read the key and
rewrite task files. "Same-account forgery of read receipts" is therefore on the "detect only" list
below.

**Signing key**:
- Location: `C:\ProgramData\agent-bridge\keys\claude-read.key` (32 random bytes), not under the user
  profile or `~/.agent-bridge`.
- Read by: the signers (the bridge node, and the adapter called by the control script) and the
  verifier (`channel_control.py`). Listener and worker processes never read it in code (in the tests,
  with the key removed, listeners still read normally but no receipt is signed). This is a code
  convention, not access control.
- Example of generating it (PowerShell):
  `New-Item -ItemType Directory -Force C:\ProgramData\agent-bridge\keys; [IO.File]::WriteAllBytes('C:\ProgramData\agent-bridge\keys\claude-read.key', [Security.Cryptography.RandomNumberGenerator]::GetBytes(32))`

## Changes after review (main-line source review, P1-1 to P2-2)

- **Check against the control database before hand-off (P1-1)**: before writing anything, the adapter
  reads the control database (read-only) and refuses before writing (exit 1, nothing written) unless:
  - the work order is in state `intent` with `bridge` = this task;
  - the attempt number matches the one persisted in the database;
  - the body equals the authorised body plus this attempt number (compared field by field), with the
    right header.
- **Atomic, idempotent inbox write (P1-2)**: the message id is derived deterministically from task id +
  attempt; the write happens under the task's lock and is skipped if the message exists. A crash before
  or after the write, repeated calls for the same attempt, and concurrent calls all leave exactly one
  copy. The listener's read does not depend on registration fields on the task, so "read before
  registered" also completes.
- **Per-item consumption (P1-3)**: controlled items do not use the inbox cursor and are not limited to
  the 24-hour window; the target's own listener takes them one by one. Ordinary reads (including
  `bridge_inbox`) advance the cursor without costing a controlled item its chance to be read.
- **Linearisation (P1-4)**:
  - The first read happens under the task's lock: check not withdrawn and line not stopped, record
    "taken", print, then record "printed". Only printed reads are signed.
  - Withdrawal (`queue clear`) uses the same lock: a taken item cannot be withdrawn, an untaken item
    that was withdrawn is never shown. So an item is never both "withdrawn" and "shown".
  - Signing does not require the listener to still be alive: the adapter attests the listener process
    at hand-off (pid plus start time), and the node periodically attests live `--follow` listeners. The
    process in the read event must match an attestation.
- **Other entry points (P1-5)**:
  - `bridge_thread` returns only messages the caller sent or may receive; controlled bodies are never
    shown.
  - In role mode `bridge_inbox` reads only the caller's own inbox.
  - Creating, claiming and updating tasks is allowed only for a verified hub or service line; task
    notices are sent under the caller's identity, no longer through the notice path.
  - Role mode refuses CLI `send`, `assign` and the global `log`. Message history uses `bridge_thread`,
    filtered by the current roles. The control database currently registers only local roles; sources
    on other machines keep their host-qualified identity and get no role authorisation. Enabling remote
    roles later needs its own registration and trust scope.
  - In role mode the 🔔 thread-stopped notices and awaited-reply reminders no longer quote the thread's
    or the reply's text, so they cannot become a way around routing.
- **Identity (P1-6)**: see the table above. The writable MCP registration file and "bind on first
  claim" were removed.
- **No stored permission (P1-7)**: the `routed` mark and the persistent decision cache were removed
  (see exit rules). Single and merged reply relays are checked per recipient.
- **Queue management (P1-8)**: in role mode editing, withdrawing, clearing, reordering and pushing into
  the native queue accept only a verified caller, on the CLI too (no `--session` or environment
  variable). Clearing other senders' items (`all_senders` / `--all-senders`) requires the caller to be
  listed in `managedChannel.queueAdmins`.
- **Failure and timeouts (P2-1)**: if the `bridge-handoff` call itself fails (timeout, crash), the task
  is recorded as uncertain, not failed; the node's late signing also scans uncertain and failed tasks.
- **No persistent side effects when off (P2-2)**:
  - no MCP registration files are created any more;
  - `source_verified`, `source_agent` and `notice` are written only in role mode;
  - messages written with the channel off are the same as before (asserted in the tests).

## After the main-line follow-up review (the two bridge items)

- **Shared directory lock (`withLock` in `src/store.js`)**:
  - The complete owner record is written first, then a non-empty generation directory is published
    atomically. The lock is kept while the holder is alive, the evidence is unreadable, or the identity
    is undetermined. A generation may be cleared only when its PID is gone or proven to be a different
    process instance. Draining for upgrade and rollback: see the end of this document.
- **Monitoring admin rights (role mode)**:
  - `bridge_watch`, `bridge_expect` and the matching CLI (`watch`, `expect`, `handed`) are allowed only
    for a verified hub or service line; worker lines and unverified callers are refused.
  - Subscriptions and expectations can be changed only by their owner.
  - Changing where reminders go (`notify`, `secretary`), changing someone else's expectations, and
    viewing or changing someone else's subscriptions require the caller to be listed in
    `managedChannel.monitorAdmins` (suggested: initially only the liaison's session).

- **Stop barrier (works with the control side)**:
  - A listener's first read happens entirely under the task's lock: check not withdrawn; open a fresh
    short read-only read to confirm the control database shows no stop (a failed read holds the item);
    record "taken"; write all bytes to stdout synchronously; record "printed".
  - `agent-bridge controlled-barrier --line <claude:ID|*> --control-seq N --db <control db> --timeout-ms 10000`
    first checks that the database is the one this bridge is bound to, that the stop record exists, and
    that the scope is still stopped. Then, after the stop was committed, it lists every controlled Claude
    task in that scope (any state; an unreadable task file is a failure), takes and releases each task's
    lock in turn within the total budget, and classifies: `taken` = printed completely, `held` = not
    taken and not shown while stopped, `unknown` = taken without evidence of a complete print.
  - Only when every task was checked under its lock does it return `complete:true` and exit 0. Budget
    exhausted, wrong database, wrong sequence number, stop already lifted, unreadable file: exit 1 with
    `complete:false`. It never kills listeners or breaks locks.
  - If nobody reads a listener's output pipe, the write blocks under the lock and the barrier times out
    (covered by the tests).

## Gap fixes · bridge part

### Item 1: recognising a Codex thread (through the app's own call records)

**Measured** (read-only, over the transcripts of 140 local Codex threads):
- For each MCP tool call the app writes exactly one `event_msg` into the calling thread's own
  transcript, with payload `item_completed` and item `McpToolCall`. Fields: `thread_id`, `turn_id`, the
  item's `id` (`exec-…`), `server` (`agent_bridge`), `tool`, `arguments`, `status`, `result`,
  `started_at_ms`, `completed_at_ms`.
- There is no separate "call started" record.
- All 949 bridge call records had a `result`: successful ones `{content:[{type:"text",text:…}]}` (927),
  `status:"failed"` ones additionally `isError` (22).
- The record is written the moment the call returns: record time minus `completed_at_ms` was 0–3 ms.
- No thread had its records spread over several files; all 949 were in the file named after the thread
  id. The code still checks every transcript file ending in that thread id.
- Records such as `compacted` contain model-context text that mentions tool names; these are not
  structured call records and are not trusted.
- Not measured on another machine. Cross-machine sending is closed in role mode anyway (see above), so
  item 1 applies only to local Codex threads.

**Approach** (`src/codex-verify.js`):
- In role mode, a Codex thread calling `bridge_send` / `bridge_session_send` must put its own thread id
  in `my_session`; otherwise the call is refused immediately.
- The bridge accepts the call without delivering it; the tool result is
  `{"status":"held_for_verification","pending_id":"pend_…"}`.
- Every 2 seconds the node looks in that thread's transcript for the app's record of this call and
  requires all of: `item_completed`, `McpToolCall`, `server agent_bridge`, the same tool, identical
  arguments, `status completed`, this `pending_id` in the result, and `thread_id` equal to the thread
  named. Each call record is used only once.
- Once found, the sender is that thread and the original call runs as usual (including the role check).
  So a Codex worker line is recognised as itself — and then refused.
- If nothing is found within the time limit (`managedChannel.codexVerifySeconds`, default 120 s): the
  call is held, recorded in `route-held.json`, and the liaison (`notify_session`) and the Claude-side
  secretary each get a fixed-text notice; the sender is not woken.
- Only structured records written by the app count, not text the model produced. The known limit
  remains: a process of the same account can edit transcript files.

### Item 2: no automatic redelivery when a turn mixed in other messages

The reply is returned as usual, with a closing sentence saying the turn also contained other messages,
that the reply may address only those, and to ask again if needed. The other messages of that turn are
recorded in `dispatch.shared_turn`.

### Item 3 (bridge side): control-database pointers

Implemented to the control-side interface agreed with the main line, in `src/pointers.js`; the node
runs it every 5 seconds:
- Pending pointers are read with `pointer-list`: read-only, nothing is claimed or consumed.
- Recipients can only be the hub or service lines: routed like a bridge notice (target to target);
  worker lines never get one.
- The body is always the bridge's own fixed sentence ("the control database has news, please check the
  status once"); if the control side supplies different text, it is refused, not forwarded.
- Pointers do not use the controlled work-order queue, so a stop does not block them.
- Claude recipient: a notice in its inbox; delivered once the recipient itself has read it
  (`bridge_inbox`, or the read evidence left by its own listener).
- Codex recipient: delivered into the thread through the ordinary session queue. While the thread is
  busy it waits and merges with other waiting messages, without interrupting the running turn; the
  reply is not forwarded; delivered when the turn carrying the notice starts. The header says it is a
  fixed notice from the bridge.
- (recipient, id) is persisted in `pointers.json`: if listed again after a restart or a failed ack, it
  is not sent again; failed acks are retried; queued, busy or uncertain items are never acked.
- After delivery: `pointer-ack --recipient <identity> --id <original id>`.

### Item 5: how long a `--follow` listener lasts (measured)

- **Monitor tool**: each Monitor lives at most 30 minutes; a `timeout_ms` above 1800000 is cut to
  1800000. When it expires the conversation receives a notice "[Monitor expired after 30m with no
  events delivered. Re-arm it…]".
  - From the secretary conversation's own records: 4 listeners were restarted 129 times in total, with
    a median interval of 30.1 minutes (min 30.0, max 30.8, apart from a few early restarts), each time
    after the expiry notice.
  - So an idle conversation's `--follow` listener lasts at most 30 minutes; to keep listening, the model
    must restart it in the turn triggered by the expiry notice, costing one turn every 30 minutes.
- **App restart or end of conversation**: background tasks (Monitor and background Bash) end with the
  conversation process, and the registered listener pid is gone. After reopening the conversation there
  is no listener until the model starts one. The existing prompt hook (`wait --status`) only warns "NOT
  LISTENING" when the user writes something.
- **Ways that do not change user settings**:
  1. The opening message of each worker line (written by the main line) tells it to start
     `wait --as claude --follow` under Monitor first, with the maximum `timeout_ms`, and to restart it
     immediately at every expiry notice. Cost: one turn every 30 minutes.
  2. Before handing off, the secretary checks `agent-bridge wait --status` (or `listeners` in
     `bridge_whoami`); if the target is not listening, it first reminds it with a session message to
     restart. Controlled hand-offs are delivered only to conversations with their own live listener
     anyway; without one they wait, nothing is lost.
  3. Running `wait` (one-shot) as background Bash has no 30-minute limit, but exits on every message
     and must be restarted; and controlled hand-offs currently accept only `--follow` listeners. Saving
     the 30-minute turn this way would need the bridge to accept hand-offs in one-shot mode — a design
     change, not implemented.
- **Draft needing the user's approval (no settings changed)**: a SessionStart hook in the Claude Code
  settings, matcher `startup|resume`, command `node <bridge>/bin/agent-bridge.js rules --session-start`
  (or a command that only prints a reminder). When a conversation starts or resumes after an app
  restart, it injects "start the `--follow` listener first" into the context, so the conversation
  restarts its listener without waiting for the user. A hook cannot start a Monitor itself, only remind
  the model. Whether the hook really fires on resume in the desktop app needs to be tested.

## The secretary wakes a Claude worker line before a hand-off (bridge part, `src/wake.js`)

Parameters confirmed with the main line (the control side's `channel_wake.py` audits):
- **Wake registration**: MCP `bridge_wake {target, job, request_id}`, CLI
  `agent-bridge wake --target claude:<ID> --job <control job id> --request <request id>`.
  - Only the registered secretary can register (`collaboration.secretary` in the policy pinned by the
    control database, identity verified as in S1).
  - The target must have exactly one waiting controlled work order: the bridge task is open, and the
    control database has that job as bridged or offering for this task.
  - The line is not stopped, and the target has no live listener of its own.
  - At most 3 per work order, at least 10 minutes apart.
  - Under one write lock, `wakes.json` is written atomically first
    (`{"schema":1,"registrations":[{id, job, task_id, secretary, target, at, attempt, body_sha256, request_id, expires_at}]}`),
    then the id, a 5-minute expiry and the fixed body are returned (the body asks the conversation to
    start a `--follow` listener and wait for a controlled hand-off, no reply needed).
  - The same request id returns the original registration; the expiry is not extended.
  - If the registration file is unreadable, the liaison is alerted (once) and new registrations are
    paused. A registration file that was never written counts as an empty list, distinct from
    "unreadable".
- **Waiting for a listener too long**: the node runs this every 30 seconds. For each Claude work order
  it records when it first started waiting for the target's own listener (`wake-watch.json`, kept
  across restarts).
  - After 5 minutes, the secretary is reminded once.
  - If it is still waiting 5 minutes after the third registration, it is escalated to the liaison once.
  - Before each notice it re-checks: work order still valid, still waiting, no stop, target still has
    no listener of its own.
- **listen-status**: MCP `bridge_listen_status {target}`, CLI `agent-bridge listen-status claude:<ID>`.
  - Read-only; verified hub and service lines may query; worker lines are refused; the Codex hub cannot
    be verified here and is refused as a consequence.
  - Returns target, measured_at, listening, own, listener (`own` = the target's own live listener,
    `proxy` = someone else listening on its behalf, `none` = no listener, `unknown` = state unknown),
    since, busy, waiting_jobs (work-order ids and waiting start only).
- The wake-up message itself is sent by the secretary with the desktop app's cross-session messaging;
  the bridge can neither send nor see it. The control side checks those calls one by one against
  `wakes.json` with `audit-direct`.

## Registered remote sessions (bridge part, matching the control side's "remote sessions")

**Sending machine (e.g. host-b, role mode off)**: `outboundVerify: true` at the top level of
`config.json` turns on outbound sender verification, independent of `managedChannel.rolesEnabled`.
With it on, every Claude/Codex session message and remote call going to another machine
(`bridge_send`, `bridge_session_send`, including remote calls via `host` and messages addressed by
session id to another machine) has its sender verified locally first. Installs outside the default
WindowsApps location are accepted only after the desktop parent's absolute path has been registered.
With only outbound verification on, a top-level `trustedClaudeParents` array can be set without
creating `managedChannel` or a control database.

- Claude conversation: same as S1 (MCP process started directly by a trusted Claude app conversation,
  or the CLI through the process tree). If not verified it is refused with "outbound verification:
  sender not verified (reason), … not sent to <host>"; nothing is stored or sent.
- Codex thread: held first as in item 1 (`held_for_verification`), delivered once the app's own call
  record is found; if the target is on another machine, it is forwarded as the verified thread.
- The bridge's own reply relay (answers to session tasks): the sender is the target conversation itself,
  verified by construction, marked `reply_relay`.
- Verified messages carry `source_verified` (and `source_agent`, `reply_relay`). With neither
  `outboundVerify` nor role mode on, the bridge behaves as before and writes none of these marks.

**Receiving machine (e.g. host-a, role mode on)**:

- The receiver rebuilds the sender identity: the agent from the envelope, limited to `codex|claude`;
  the host from the hub's token-authenticated connection (never from the payload); the session id must
  have been verified by the sender and must not be a local session. The route key is
  `agent@host:session`, host and session lower-case. Marks the payload claims for itself are stripped
  first.
- The control side is asked at three points — receiving (node inbox, remote calls) and display/exit
  (re-checked against the current policy each time) — with
  `remote:{direction:"inbound",host,source_verified,operation}`; `operation` is only `message` or
  `reply` (reply relay).
- When this machine sends to another machine (remote call or delivery by session id), the control side
  is asked too: `source` = the local session, `target` = `agent@host:session`, `direction:"outbound"`;
  the full remote session id is required; if refused, nothing is sent.
- In role mode, the memory of which host a session lives on (`sessions-hosts.json`) is learnt only from
  verified senders and is no longer overwritten by unverified messages.

**Awaited replies (same round)**: awaited items whose question task was cancelled are kept as history
only: no `no_reply` when the thread stops, no "undelivered" for a reply cached earlier, nothing in
check/remind or the prompt hook; other awaited items on the same thread are still judged by their own
task_id.

**Secretary records delivery (same round)**: in role mode, the registered secretary (pinned control
policy `collaboration.secretary`) may run `agent-bridge handed` (record delivery after passing a message
on) for items of the sessions it serves (`notify_session` and `also`), and `--to` may only be one of
those sessions; everything else still needs monitoring admin rights. Only `handed` is opened: the
secretary still cannot change or clear the liaison's expectations, nor change where reminders go
(`expect notify` / `secretary` still need monitoring admin rights).

Tests: `test/secretary-handed.js`, `test/remote-sessions.js` (two nodes and a loopback hub; by default
a stub that records payloads; a verifier can point `CHANNEL_REMOTE_CONTROL` at the real control script,
which creates an isolated SQLite database and checks replies, withdrawal and display),
`test/await-cancelled.js`.

## Continuation notes into an open work order (`channel-note`)

**What it solves.** A controlled work order has been delivered to a Codex worker line, has no report
yet, and the worker is waiting on something (an environment, a decision). The liaison needs to add a
short note, such as "the environment is back, carry on with the original order", without opening a new
order. An ordinary `bridge_send` or `say` to the worker line is not a substitute: it is not tied to the
order in the control database and carries no proof. A continuation note is the bridge path that is.

**Flow (protocol `controlled-continuation-v1`).** The control script first records the liaison's intent
in the control database (a `history` row of kind `continuation-note` holding the sender, the line, the
text and `proof_sha256`). Then, still inside its own write transaction, it calls:

```powershell
node bin/agent-bridge.js channel-note-capabilities        # prints {"protocol":"controlled-continuation-v1"}
node bin/agent-bridge.js channel-note < packet.json       # packet on stdin, receipt on stdout
```

The packet has exactly these fields: `protocol`, `dispatch_id`, `sequence` (the `history` row),
`sender`, `line`, `message`, `sha256` (of `message`) and `proof`. Before anything is written, the bridge
checks read-only against the control database that the sender is the bound main liaison, the line is a
registered worker line, the row at `sequence` is a continuation intent for this order with the same
sender and line, the SHA-256 of `proof` equals the recorded `proof_sha256`, `message` is exactly the
recorded text under the fixed heading (`【受控续做说明｜来源 <sender>｜原单 <order>｜控制库序号 <sequence>】`,
"controlled continuation note · from · original order · control sequence"), the order belongs to the
line, is delivered and has no report, and neither the line, the liaison nor `*` is stopped. Any mismatch
makes the command fail with nothing written.

**Delivery and receipt.** Only Codex worker lines are delivered to: the exact message goes once into the
thread's Codex native queue, and only if the thread is a desktop queue thread and not busy. Claude lines,
and busy or unsuitable threads, get `not-written` with a reason. The receipt is
`{protocol, dispatch_id, sequence, line, sha256, status, receipt_id | reason}`, with `status` either
`accepted` (`receipt_id` is `codex-queue:<id>`) or `not-written`. The bridge never writes the control
database and never delivers later in the background.

**Exactly once per sequence.** A local record per (control database, sequence) is written to
`~/.agent-bridge/channel-notes.json` *before* the queue call. Calling again with the same packet returns
the same receipt and queues nothing. A sequence cannot be reused for different text. If the queue call's
outcome is unknown (it may or may not have written), the record stays `sending`, the command fails, and
the note is never sent again automatically; reconcile with the local record instead:

```powershell
node bin/agent-bridge.js channel-note-receipt 12          # the local record for sequence 12, or null
```

The proof itself is never stored.

**Try it.** `node test/channel-note.js` builds an isolated control database and replaces the queue call;
it covers delivery, idempotence, the unknown-outcome case and each refusal. It needs Node ≥ 22.13.

**Limits.** Codex worker lines only (Claude lines have no note path yet). Requires role mode, a
configured control runtime and the external control script, which records the intent and calls these
commands; none of that is in this repository.

## After the hand-off: report due, follow-ups and cross-machine replies

- **Report due.** A thread that holds a handed-over controlled order (task status `awaiting_report`) is
  checked even if nobody registered an expectation for it. When it has finished a turn after the
  hand-off and stayed quiet for `expectFinishedMinutes`, but the control database has no final report,
  one alert per order (`report_due:<order>`) tells the liaison to collect the report from the line's
  evidence folder, or to treat it as not filed.
- **Follow-ups.** After its first answer, a conversation may send more ("sent a follow-up", for example
  the finished work). No awaited reply covers those, so they used to sit unread. The prompt hook now
  shows a conversation the undelivered follow-ups addressed to it (for the liaison, to any of its
  session ids), and a follow-up to the liaison that is still unseen after `expectReplyDeliverMinutes`
  is reminded once.
- **Direct replies across machines.** A listening Claude conversation that received a message from
  another machine may answer with `bridge_send` (`host` = that machine, `reply_to` = the message). The
  answer goes straight there; the local MCP server records a receipt that closes the delivery task, so
  the conversation's queue moves on and the answer is not relayed a second time. This applies only to the
  verified target session of that delivery, answering the machine and session that asked.
- **Awaited replies across machines.** `bridge_session_send` with `host` and `expect_reply: true` keeps
  the awaited reply on the asking machine, where the answer arrives, matched by task id and sending host.
  The other machine's thread cannot be observed from here, so there is one reminder after
  `expectRemoteNoReplyMinutes` (30) if nothing came back.
- A thread's "in a turn" state is now taken only from its last turn event, so a start whose end was
  never written no longer keeps a controlled hand-off waiting for good.

Tests: `test/report-due.js`, `test/followup-hook.js`, `test/direct-reply.js`, `test/await-remote.js`,
`test/open-turn.js`.

## Paths the bridge cannot block, only detect

1. The Claude desktop app's own cross-session messaging and session starting: `SendMessage`,
   `mcp__ccd_session_mgmt__send_message`, `mcp__ccd_session__start_session` and similar. They do not go
   through the bridge and can only be detected afterwards from transcripts; blocking them needs the S5
   hook below.
2. Codex's native `send_message_to_thread`: same, detect only. Whether Codex has a hook-like
   interception point is unknown.
3. Agents bypassing the bridge with their own commands: running `codex queue` or
   `claude -p --resume` directly, starting their own bridge MCP process with a forged environment, or
   editing files under `~/.agent-bridge`. The bridge's checks only bind well-behaved calls; stopping
   these needs a hook on Bash (command matching, limited coverage) or OS permissions.
4. Temporary sub-agents inside one conversation: they have no addressable session and are treated as
   the parent line.
5. Processes of the same Windows account forging read receipts, rewriting task or message files, or
   changing the bridge's code or configuration: the bridge cannot stop this, only check afterwards (the
   receipt signature only shows that a listener read the message by the rules).

## S5 · PreToolUse hook draft (draft only, no settings changed)

**Purpose**: intercept, inside Claude Code, the native cross-session tools of class 1 above, and
optionally the commands of class 3. The `session_id` in the hook input is provided by Claude Code and
is a trustworthy identity.

**Candidate configuration**: in settings controlled by the user or an administrator. To keep worker
lines from removing it, it belongs in managed settings (on Windows
`C:\Program Files\ClaudeCode\managed-settings.json`) with `allowManagedHooksOnly` on. The path and the
switch must be checked against the current Claude Code version.

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "SendMessage|mcp__ccd_session_mgmt__send_message|mcp__ccd_session__start_session|mcp__ccd_session__hand_off_to_session|mcp__agent-bridge__bridge_session_send|mcp__agent-bridge__bridge_send",
        "hooks": [{ "type": "command", "command": "node <agent-bridge>/bin/agent-bridge.js gate-tool", "timeout": 30 }]
      },
      {
        "matcher": "Bash|PowerShell",
        "hooks": [{ "type": "command", "command": "node <agent-bridge>/bin/agent-bridge.js gate-tool --shell", "timeout": 30 }]
      }
    ]
  }
}
```

**What `gate-tool` would decide** (not implemented):
- Read `{session_id, tool_name, tool_input}` from stdin.
- Identity `claude:<session_id>`; the target from `tool_input` (e.g. `to` / `session_id`).
- Call `channel_control.py bridge-route`, or look up roles and stop flags, to decide.
- Worker lines are always refused native cross-session sends; a worker holding a work order may only use
  the controlled adapter.
- Starting a new session (`start_session`) only for the secretary.
- `--shell` mode: refuse commands containing `codex queue`, `claude -p` / `--resume`, writes to an
  `.agent-bridge` path, or `agent-bridge serve`. Text matching only catches the obvious forms.
- Unreadable state, unknown tool alias or unknown identity: refuse.
- On refusal print
  `{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"…"}}`
  and write a structured record.

**Test plan** (each case checks: zero messages, wake-ups, tasks and reminders, plus a refusal record):
1. Desktop app: from a test conversation registered as a worker line, call `SendMessage` and
   `mcp__ccd_session_mgmt__send_message` towards another test conversation; confirm the hook fires and
   refuses, and the target receives nothing.
2. Desktop app: `start_session` refused from a worker line, allowed from the secretary.
3. Terminal `claude`: the same tool calls; confirm the hook fires there too.
4. Headless `claude -p` (the bridge's resume case): confirm the hook applies.
5. Sub-agents (Agent tool) calling these tools: confirm the hook covers them, and record which
   `session_id` they carry.
6. Failure paths: unreadable control database, missing role registration, a tool name not on the list
   (new alias) — all refused.
7. Bash matching: `codex queue …`, `claude -p --resume …`, `echo … > ~/.agent-bridge/…` refused;
   ordinary commands unaffected (sample the false-positive rate).
8. Tampering: a worker line tries to remove the hook from its own `.claude/settings.json`; confirm the
   managed settings still apply.

Writing this configuration and running these tests both need the user's approval, done by the user or
with the user's authorisation.

## Review addendum: enabling and rollback

Before upgrading, whoever deploys stops and drains the old nodes, MCP servers and running workers, then
switches all of them to the new version together. The shared lock is a non-empty `.lock-v2` directory:
complete ownership evidence is written to a private candidate directory first and then published
atomically; each generation has exactly one randomly named owner file. Releasing or taking over deletes
only that generation's file and finally only tries to remove the empty directory. An unpublished
candidate holds no lock. A damaged or unconfirmable ownership record counts as busy; if an old `.lock`
exists it must be checked first. Old and new binaries must never run side by side; rollback also drains
first.

The control database's meta pins the path and SHA-256 of the authorisation policy, and `bridge_tasks`
in that policy is the authoritative registration of the task directory. Example: if node B's config
points to node A's control database, B having a valid but empty tasks directory does not prove that
A's tasks are drained. Controlled enqueueing, read eligibility and the barrier all check the actual
local tasks directory against that registration. A task file's identity must match its file name,
agent and session; a missing or partially read file counts as a barrier failure.
