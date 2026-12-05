English | [简体中文](zh-CN/antigravity.md)

# Antigravity conversations

## What it solves

Besides Claude Code and Codex, you may have a Google Antigravity (Gemini) conversation open on the
same machine. agent-bridge can send text into such a conversation and read what it answers, from a
terminal or from Claude or Codex through the MCP tool `bridge_antigravity`, so it can take part in the
same exchange without copy and paste.

## How it works

- **Send** uses Antigravity's own command-line program, `language_server.exe agentapi send-message
  <conversation> <text>`. It talks to the running Antigravity daemon, whose address and local CSRF
  token are in `~/.gemini/antigravity/daemon/hub_<port>.json` (both change when Antigravity restarts).
  The token is passed only in the child process's environment and is never logged or returned. The
  text arrives in the conversation as a **system message**, not as a user message.
- **Read** opens the conversation's SQLite file `~/.gemini/antigravity/conversations/<id>.db`
  read-only and returns the user, system and assistant messages. The text sits at fixed fields of
  undocumented protobuf records (checked against Antigravity language server 2.37.0). The model's own
  thinking summary and tool results are not returned.
- **Aliases** are short names for conversation ids, stored in the bridge's data directory
  (`~/.agent-bridge/antigravity.json`).

## Minimal example

The conversation id below is a made-up example.

```powershell
node bin/agent-bridge.js antigravity alias demo 11111111-1111-4111-8111-111111111117
node bin/agent-bridge.js antigravity read demo --last 3
node bin/agent-bridge.js antigravity send demo "Sample request" --wait 5
node bin/agent-bridge.js antigravity aliases
```

Every command prints JSON:

| Command | Output |
|---|---|
| `alias <name> <uuid>` | `{alias, conversation}` |
| `aliases` | `{name: uuid, …}` |
| `read <to> [--last N] [--after IDX]` | `{conversation, last_idx, messages: [{idx, role, status, text}]}`; `--last` defaults to 6 (at most 200); with `--after`, every message after that step index |
| `send <to> <text> [--wait N]` | `{conversation, sent, after_idx, reply}`. With `--wait` (at most 600 seconds) it polls every 5 seconds and returns the answer once it is unchanged between two polls; otherwise `partial` holds what was seen and `note` says to read later with `--after <after_idx>` |

`<to>` is a conversation id or an alias. The MCP tool takes `action` (`send`, `read`, `alias`,
`aliases`) with `to`, `message`, `wait_seconds`, `after`, `last` and `name`.

The test runs offline, with an isolated conversation file and a fake `language_server` program:

```powershell
node test/antigravity.js
```

## Limits

- **Windows install path by default.** The program is looked for under
  `%LOCALAPPDATA%\Programs\Antigravity\resources\bin\language_server.exe`; set
  `AGENT_BRIDGE_ANTIGRAVITY_LS` (and `AGENT_BRIDGE_ANTIGRAVITY_ROOT` for the data folder) for other
  installs. Other platforms are untested.
- The Antigravity app must be running for `send`. `read` and `send` both open the conversation file,
  which needs `node:sqlite` (Node ≥ 22.13).
- The send interface and the record layout are not documented by Antigravity and may change with an
  update; reading then returns fewer or no messages.
- This machine only: there is no `host` argument, and Antigravity conversations are not part of
  watches, queues, expectations or the controlled channel's hand-offs.
- In role mode, only a verified hub or service line may use it (CLI and MCP tool alike); other callers
  are refused and nothing is sent.
- Sending reaches another agent. As with the other tools, do it with the user's go-ahead.
