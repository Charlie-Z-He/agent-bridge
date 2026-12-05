'use strict';
// Read each agent's own session transcripts and normalise them to
//   { role: 'user'|'assistant'|'tool', text, ts }
// Claude Code: ~/.claude/projects/<encoded-cwd>/<sessionId>.jsonl
// Codex:       ~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl
const fs = require('fs');
const path = require('path');
const os = require('os');

const CLAUDE_DIR = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
const CODEX_DIR = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');

function normPath(s) {
  return s ? String(s).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase() : '';
}

// Stream a JSONL file record by record (transcripts can exceed Node's 512MB string limit).
//   fn(record, lineEndOffset) — return false to stop early.
//   start: byte offset to begin at (must be a line boundary).
//   filter(lineString): cheap pre-check before JSON.parse, for speed on huge files.
function eachRecord(file, fn, { start = 0, filter } = {}) {
  let fd;
  try { fd = fs.openSync(file, 'r'); } catch { return start; }
  const CHUNK = 1 << 20;
  const buf = Buffer.alloc(CHUNK);
  let pos = start; let carry = Buffer.alloc(0); let consumed = start;
  try {
    for (;;) {
      const n = fs.readSync(fd, buf, 0, CHUNK, pos);
      if (n <= 0) break;
      pos += n;
      let data = carry.length ? Buffer.concat([carry, buf.subarray(0, n)]) : buf.subarray(0, n);
      let from = 0; let nl;
      while ((nl = data.indexOf(10, from)) !== -1) {
        const lineBuf = data.subarray(from, nl);
        from = nl + 1;
        consumed += lineBuf.length + 1;
        if (!lineBuf.length) continue;
        const line = lineBuf.toString('utf8');
        if (filter && !filter(line)) continue;
        let rec; try { rec = JSON.parse(line); } catch { continue; }
        if (fn(rec, consumed) === false) return consumed;
      }
      carry = Buffer.from(data.subarray(from)); // copy: buf is reused
    }
  } finally { fs.closeSync(fd); }
  return consumed; // offset just after the last complete line
}

function readLines(file, opts) {
  const out = [];
  eachRecord(file, (r) => { out.push(r); }, opts);
  return out;
}

function firstRecord(file, filter) {
  let hit = null;
  eachRecord(file, (r) => { hit = r; return false; }, { filter });
  return hit;
}

// Strip harness-injected blocks so the peer sees the actual conversation.
function clean(text) {
  return String(text || '')
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '')
    .replace(/<(environment_context|user_instructions|codex_apps_client_time_context|permissions instructions|turn_aborted)>[\s\S]*?<\/\1>/g, '')
    .trim();
}

function looksInjected(text) {
  const t = text.trim();
  if (!t) return true;
  if (/^# AGENTS\.md instructions/.test(t)) return true;
  if (/^<([a-z_\-]+)[^>]*>[\s\S]*<\/\1>$/.test(t)) return true; // a single wrapper block
  return false;
}

// ---------------- Claude Code ----------------
function claudeSessionFiles() {
  const root = path.join(CLAUDE_DIR, 'projects');
  const out = [];
  let dirs = [];
  try { dirs = fs.readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory()); } catch { return out; }
  for (const d of dirs) {
    const dir = path.join(root, d.name);
    let files = [];
    try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl')); } catch { continue; }
    for (const f of files) {
      const full = path.join(dir, f);
      try { out.push({ file: full, project: d.name, mtime: fs.statSync(full).mtimeMs }); } catch {}
    }
  }
  return out;
}

function claudeEncode(cwd) { return String(cwd).replace(/[^a-zA-Z0-9]/g, '-').toLowerCase(); }

function claudeText(content) {
  if (typeof content === 'string') return { text: content, tools: [] };
  const parts = []; const tools = [];
  for (const c of content || []) {
    if (c.type === 'text') parts.push(c.text);
    else if (c.type === 'tool_use') tools.push(c.name);
  }
  return { text: parts.join('\n'), tools };
}

function claudeMessages(file, { includeTools = false } = {}) {
  const out = [];
  let cwd = null; let title = null;
  for (const r of readLines(file, { filter: (l) => /"type":"(user|assistant|custom-title)"/.test(l) })) {
    if (r.cwd && !cwd) cwd = r.cwd;
    if (r.type === 'custom-title' && r.customTitle) title = r.customTitle;
    if ((r.type !== 'user' && r.type !== 'assistant') || r.isMeta || !r.message) continue;
    if (r.isSidechain) continue;
    const content = r.message.content;
    if (Array.isArray(content) && content.every((c) => c.type === 'tool_result')) continue;
    const { text, tools } = claudeText(content);
    const t = clean(text);
    if (t && !(r.type === 'user' && looksInjected(t))) out.push({ role: r.type, text: t, ts: r.timestamp });
    if (includeTools && tools.length) out.push({ role: 'tool', text: `[tools: ${tools.join(', ')}]`, ts: r.timestamp });
  }
  return { cwd, title, messages: out };
}

// ---------------- Codex ----------------
function codexSessionFiles() {
  const root = path.join(CODEX_DIR, 'sessions');
  const out = [];
  const walk = (dir, depth) => {
    let ents = [];
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const full = path.join(dir, e.name);
      if (e.isDirectory() && depth < 4) walk(full, depth + 1);
      else if (e.isFile() && e.name.endsWith('.jsonl')) {
        try { out.push({ file: full, mtime: fs.statSync(full).mtimeMs }); } catch {}
      }
    }
  };
  walk(root, 0);
  return out;
}

// originator: "Codex Desktop" for threads made in the app, "codex_exec" for `codex exec` runs
// (the app hides the latter from its thread list).
function codexMeta(file) {
  const r = firstRecord(file);
  if (r && r.type === 'session_meta' && r.payload) {
    return { id: r.payload.id || r.payload.session_id, cwd: r.payload.cwd, originator: r.payload.originator || null };
  }
  return { id: path.basename(file, '.jsonl'), cwd: null, originator: null };
}

const CODEX_MSG_FILTER = (l) => l.includes('"response_item"') || l.includes('"session_meta"');

function codexRecordToMsg(r, includeTools) {
  const pl = r.payload || {};
  if (r.type !== 'response_item') return null;
  if (pl.type === 'message' && (pl.role === 'user' || pl.role === 'assistant')) {
    const text = clean((pl.content || []).filter((c) => c.text).map((c) => c.text).join('\n'));
    if (text && !(pl.role === 'user' && looksInjected(text))) return { role: pl.role, text, ts: r.timestamp };
  } else if (includeTools && (pl.type === 'function_call' || pl.type === 'custom_tool_call')) {
    return { role: 'tool', text: `[tool: ${pl.name}]`, ts: r.timestamp };
  }
  return null;
}

function codexMessages(file, { includeTools = false } = {}) {
  const out = [];
  let cwd = null;
  eachRecord(file, (r) => {
    if (r.type === 'session_meta' && !cwd) cwd = (r.payload || {}).cwd;
    const m = codexRecordToMsg(r, includeTools);
    if (m) out.push(m);
  }, { filter: CODEX_MSG_FILTER });
  return { cwd, title: null, messages: out };
}

// ---------------- public API ----------------
function listSessions(agent, { cwd, limit = 10 } = {}) {
  const want = normPath(cwd);
  if (agent === 'claude') {
    let files = claudeSessionFiles();
    if (want) {
      const enc = claudeEncode(cwd);
      files = files.filter((f) => f.project.toLowerCase() === enc);
    }
    files.sort((a, b) => b.mtime - a.mtime);
    return files.slice(0, limit).map((f) => {
      const { cwd: c, title, messages } = claudeMessages(f.file);
      const firstUser = messages.find((m) => m.role === 'user');
      return {
        agent, id: path.basename(f.file, '.jsonl'), cwd: c, updated: new Date(f.mtime).toISOString(),
        title: title || (firstUser ? firstUser.text.slice(0, 80) : ''), messages: messages.length,
      };
    });
  }
  if (agent === 'codex') {
    const files = codexSessionFiles().sort((a, b) => b.mtime - a.mtime);
    const out = [];
    for (const f of files) {
      const meta = codexMeta(f.file);
      if (want && normPath(meta.cwd) !== want) continue;
      const { messages } = codexMessages(f.file);
      const firstUser = messages.find((m) => m.role === 'user');
      out.push({
        agent, id: meta.id, cwd: meta.cwd, updated: new Date(f.mtime).toISOString(),
        title: firstUser ? firstUser.text.slice(0, 80) : '', messages: messages.length,
      });
      if (out.length >= limit) break;
    }
    return out;
  }
  throw new Error(`unknown agent: ${agent}`);
}

// Accept links such as codex://threads/<uuid> or any text containing a session UUID.
function normalizeId(id) {
  if (!id || id === 'latest') return id;
  const m = String(id).match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
  return m ? m[0].toLowerCase() : String(id).trim();
}

function findFile(agent, id, cwd) {
  id = normalizeId(id);
  if (agent === 'claude') {
    let files = claudeSessionFiles();
    if (!id || id === 'latest') {
      if (cwd) files = files.filter((f) => f.project.toLowerCase() === claudeEncode(cwd));
      files.sort((a, b) => b.mtime - a.mtime);
      return files[0] && files[0].file;
    }
    const hit = files.find((f) => path.basename(f.file, '.jsonl').toLowerCase().startsWith(id.toLowerCase()));
    return hit && hit.file;
  }
  const files = codexSessionFiles().sort((a, b) => b.mtime - a.mtime);
  if (!id || id === 'latest') {
    if (!cwd) return files[0] && files[0].file;
    const hit = files.find((f) => normPath(codexMeta(f.file).cwd) === normPath(cwd));
    return hit && hit.file;
  }
  const hit = files.find((f) => path.basename(f.file).includes(id)) ||
    files.find((f) => String(codexMeta(f.file).id || '').startsWith(id));
  return hit && hit.file;
}

function readSession(agent, { id = 'latest', cwd, last = 20, maxChars = 4000, includeTools = false } = {}) {
  if (!['claude', 'codex'].includes(agent)) throw new Error(`unknown agent: ${agent}`);
  const file = findFile(agent, id, cwd);
  if (!file) throw new Error(`no ${agent} session found${id && id !== 'latest' ? ` matching ${id}` : ''}${cwd ? ` for ${cwd}` : ''}`);
  const parsed = agent === 'claude' ? claudeMessages(file, { includeTools }) : codexMessages(file, { includeTools });
  const msgs = parsed.messages.slice(-Math.max(1, last)).map((m) => ({
    ...m, text: m.text.length > maxChars ? m.text.slice(0, maxChars) + `… [+${m.text.length - maxChars} chars]` : m.text,
  }));
  return {
    agent, file, cwd: parsed.cwd, title: parsed.title,
    total_messages: parsed.messages.length, showing: msgs.length, messages: msgs,
  };
}

// When the session was last written. On Windows the file's mtime is not updated while the app
// keeps the transcript open and appends to it (it can lag by hours), so also use the newest
// record timestamp near the end of the file.
function lastActivityMs(file) {
  let st; try { st = fs.statSync(file); } catch { return 0; }
  let best = st.mtimeMs;
  try {
    const n = Math.min(st.size, 256 * 1024);
    const fd = fs.openSync(file, 'r'); const buf = Buffer.alloc(n);
    try { fs.readSync(fd, buf, 0, n, st.size - n); } finally { fs.closeSync(fd); }
    const re = /"timestamp":"(\d{4}-\d\d-\d\dT[^"]+)"/g; let m;
    const txt = buf.toString('utf8'); const cap = Date.now() + 60e3;
    while ((m = re.exec(txt))) { const t = Date.parse(m[1]); if (t > best && t < cap) best = t; }
  } catch {}
  return best;
}

// Identify a session precisely enough to resume it, and judge whether it is mid-turn.
// busy = the agent is (probably) still working in it right now; writing then would race the app.
function sessionInfo(agent, { id = 'latest', cwd, idleSeconds = 30 } = {}) {
  if (!['claude', 'codex'].includes(agent)) throw new Error(`unknown agent: ${agent}`);
  const file = findFile(agent, id, cwd);
  if (!file) throw new Error(`no ${agent} session found${id && id !== 'latest' ? ` matching ${id}` : ''}${cwd ? ` for ${cwd}` : ''}`);
  const mtime = lastActivityMs(file);
  const ageSec = Math.round((Date.now() - mtime) / 1000);
  let sid; let scwd = null; let busy = false; const reasons = [];
  if (agent === 'claude') {
    sid = path.basename(file, '.jsonl');
    let last = null; let entry = null;
    const size = eachRecord(file, (r) => {
      if (r.cwd && !scwd) scwd = r.cwd;
      if (r.entrypoint) entry = r.entrypoint;
      if ((r.type === 'assistant' || r.type === 'user') && !r.isSidechain) last = r;
    }, { filter: (l) => /"type":"(user|assistant)"/.test(l) });
    if (last && last.type === 'assistant' && last.message && last.message.stop_reason === 'tool_use') {
      busy = true; reasons.push('last assistant message is waiting on a tool call');
    }
    if (ageSec < idleSeconds) { busy = true; reasons.push(`transcript was written ${ageSec}s ago`); }
    // A conversation that listens (/listen) gets the message live in the app; it is taken up when
    // the conversation is idle, so "busy" does not block delivery there.
    const delivery = require('./store').listListeners('claude').some((l) => l.session === sid) ? 'listen' : 'resume';
    // entrypoint "claude-desktop": the conversation belongs to the desktop app, whose open window
    // does not reload a transcript written by another process.
    return { agent, id: sid, file, cwd: scwd, originator: entry, delivery, size, updated: new Date(mtime).toISOString(), idle_seconds: ageSec, busy, busy_reasons: reasons };
  }
  const meta = codexMeta(file);
  sid = meta.id; scwd = meta.cwd;
  // Only the LAST turn event decides. A running count over the whole rollout never recovers: a start
  // whose end was never written (a message steered into a running turn, an app crash) would leave
  // the thread "in a turn" for good, and a controlled hand-off would wait on it forever.
  let open = 0;
  const size = eachRecord(file, (r) => {
    if (r.type !== 'event_msg' || !r.payload) return;
    if (r.payload.type === 'task_started') open = 1;
    else if (r.payload.type === 'task_complete' || r.payload.type === 'turn_aborted') open = 0;
  }, { filter: (l) => l.includes('"event_msg"') && /"type":"(task_started|task_complete|turn_aborted)"/.test(l) });
  // An unfinished turn untouched for 10+ minutes was most likely interrupted, not still running.
  if (open > 0 && ageSec < 600) { busy = true; reasons.push('a turn was started and has not completed'); }
  if (ageSec < idleSeconds) { busy = true; reasons.push(`transcript was written ${ageSec}s ago`); }
  // App threads go through `codex queue`: the app itself runs the turn (live in its window) and
  // waits until the thread is idle, so "busy" does not block delivery there.
  // A thread started by `codex exec` (originator "codex_exec") may since have been opened in the
  // app, which then holds its writer lock: a headless resume would fail there, so queue it too.
  // The writer lock is held only while the app has the thread loaded, so it alone is not enough: a
  // `codex exec` thread the user took over in the app (a main thread rotated in by exec) went back to
  // a headless resume as soon as the app unloaded it - with the global default model, not the
  // thread's own, and without the app's connections. The app's own thread record decides as well.
  const locked = codexWriterLocked(sid);
  const app = codexAppThread(sid);
  const delivery = meta.originator === 'Codex Desktop' || locked || (app && app.app) ? 'queue' : 'resume';
  return { agent, id: sid, file, cwd: scwd, originator: meta.originator, writer_locked: locked, app_thread: app ? app.app : null, app_reason: app ? app.reason : null, open_turn: open > 0, delivery, size, updated: new Date(mtime).toISOString(), idle_seconds: ageSec, busy, busy_reasons: reasons };
}

// Whether the Codex desktop app treats a thread as its own, from its state database
// (~/.codex/state_<n>.sqlite, read-only): made in the app (originator "Codex Desktop"), or placed in a
// sidebar section, pinned, or opened there (a read receipt - the app writes one when it shows the
// thread). { app: true|false, reason } or null when it cannot be told (no database, unknown thread).
function codexAppThread(id) {
  if (!id || !/^[\w-]+$/.test(id)) return null;
  let files = [];
  try { files = fs.readdirSync(CODEX_DIR).filter((f) => /^state_\d+\.sqlite$/.test(f)); } catch { return null; }
  files.sort((a, b) => Number(b.match(/\d+/)[0]) - Number(a.match(/\d+/)[0]));
  if (!files.length) return null;
  let db;
  try {
    const { DatabaseSync } = require('node:sqlite');
    db = new DatabaseSync(path.join(CODEX_DIR, files[0]), { readOnly: true });
    const row = db.prepare('SELECT originator, thread_section_id, is_pinned FROM threads WHERE id=?').get(id);
    if (!row) return null;
    if (row.originator === 'Codex Desktop') return { app: true, reason: 'made in the app' };
    if (row.thread_section_id != null) return { app: true, reason: 'in an app sidebar section' };
    if (row.is_pinned) return { app: true, reason: 'pinned in the app' };
    let seen = null;
    try { seen = db.prepare('SELECT 1 FROM thread_read_receipts WHERE thread_id=? LIMIT 1').get(id); } catch {}
    if (seen) return { app: true, reason: 'opened in the app' };
    return { app: false, reason: 'not opened in the app' };
  } catch { return null; }
  finally { try { db && db.close(); } catch {} }
}

// Model and reasoning effort of the thread's last turn (its last turn_context record), for a
// headless resume to keep them instead of the global default of ~/.codex/config.toml.
function codexLastModel(file) {
  let last = null;
  try {
    eachRecord(file, (r) => { if (r.type === 'turn_context' && r.payload) last = r.payload; }, { filter: (l) => l.includes('"turn_context"') });
  } catch { return null; }
  if (!last) return null;
  const s = last.collaboration_mode && last.collaboration_mode.settings || {};
  const model = last.model || s.model || null;
  const effort = last.effort || s.reasoning_effort || null;
  return {
    model: typeof model === 'string' && /^[\w.:\/-]{1,80}$/.test(model) ? model : null,
    effort: typeof effort === 'string' && /^(none|minimal|low|medium|high|xhigh|max|ultra)$/.test(effort) ? effort : null,
  };
}

// Whether another process (normally the Codex app with the thread open) holds the thread's writer
// lock (~/.codex/thread-writer-locks/<id>.lock). true / false, or null when it cannot be told
// (no lock file, or a system where the lock does not block reads).
function codexWriterLocked(id) {
  if (!id || !/^[\w-]+$/.test(id)) return null;
  const f = path.join(CODEX_DIR, 'thread-writer-locks', `${id}.lock`);
  let fd; try { fd = fs.openSync(f, 'r'); } catch { return null; }
  try { fs.readSync(fd, Buffer.alloc(1), 0, 1, 0); return process.platform === 'win32' ? false : null; }
  catch (e) { return e.code === 'EBUSY' || e.code === 'EAGAIN' || e.code === 'EACCES' ? true : null; }
  finally { try { fs.closeSync(fd); } catch {} }
}

// After queueing a message into a Codex thread, find the turn it started and its reply.
// Scans from byte `offset` (the file size before queueing) for the user message containing `marker`.
function codexReplyAfter(file, offset, marker) {
  // others: user messages that went into the same turn besides ours (the app can run several
  // queued messages, or a message typed/sent another way, as one turn). The reply may then answer
  // only those.
  let found = false; let done = false; const replies = []; let pre = []; const others = [];
  const userText = (pl) => (pl.content || []).filter((c) => c.text).map((c) => c.text).join('\n');
  eachRecord(file, (r) => {
    const pl = r.payload || {};
    if (r.type === 'event_msg' && pl.type === 'task_started' && !found) { pre = []; return; }
    if (r.type === 'response_item' && pl.type === 'message' && pl.role === 'user') {
      const t = userText(pl);
      if (!found && t.includes(marker)) { found = true; others.push(...pre); return; }
      const u = t.replace(/^﻿/, '').trim();
      if (u && !looksInjected(u)) (found ? others : pre).push(u.slice(0, 4000));
      return;
    }
    if (!found) return;
    if (r.type === 'response_item' && pl.type === 'message' && pl.role === 'assistant') {
      const t = clean(userText(pl));
      if (t) replies.push(t);
    } else if (r.type === 'event_msg' && (pl.type === 'task_complete' || pl.type === 'turn_aborted')) {
      done = pl.type === 'task_complete' ? 'complete' : 'aborted';
      return false;
    }
  }, { start: offset });
  return { found, done, reply: replies.join('\n\n'), others };
}

const isInjected = (t) => looksInjected(clean(t));

module.exports = { lastActivityMs, codexWriterLocked, codexAppThread, codexLastModel, listSessions, readSession, sessionInfo, codexReplyAfter, findFile, eachRecord, clean, isInjected, normPath };
