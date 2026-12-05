'use strict';
// Shared on-disk store used by both sides. Plain files so humans can inspect it too.
//   <home>/messages.jsonl        append-only message log
//   <home>/cursors/<agent>.json  how far each agent has read the log
//   <home>/tasks/<id>.json       one file per task
//   <home>/logs/<id>.log         stdout/stderr of dispatched runs
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const AGENTS = ['claude', 'codex'];
const HOME = process.env.AGENT_BRIDGE_HOME || path.join(os.homedir(), '.agent-bridge');

function p(...parts) { return path.join(HOME, ...parts); }

function ensure() {
  for (const d of ['tasks', 'logs', 'cursors']) fs.mkdirSync(p(d), { recursive: true });
}

function newId(prefix) {
  const t = Date.now().toString(36);
  return `${prefix}_${t}${crypto.randomBytes(3).toString('hex')}`;
}

function now() { return new Date().toISOString(); }

function sleepSync(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }

// Publish a fully populated directory. The unique member name is the generation:
// deletion can only unlink that generation; rmdir can only remove an empty shell.
let ownBirth;
function birthOf(pid, timeout) {
  if (process.platform === 'win32') {
    if (!process.env.SystemRoot || !process.env.PATH) return null;
    const r = require('child_process').spawnSync('powershell.exe', ['-NoProfile','-NonInteractive','-Command',
      `(Get-Process -Id ${Number(pid)} -ErrorAction Stop).StartTime.ToFileTimeUtc().ToString()`],
      {encoding:'utf8',windowsHide:true,timeout});
    const value = String(r.stdout || '').trim();
    return r.status === 0 && /^\d+$/.test(value) ? value : null;
  }
  try { return fs.readFileSync(`/proc/${Number(pid)}/stat`, 'utf8').split(/\) (?=[A-Z] )/).pop().split(' ')[19]; }
  catch { return null; }
}
function gone(o, budget) {
  if (!o || o.host !== os.hostname() || !Number.isSafeInteger(o.pid) || o.pid <= 0) return false;
  try { process.kill(o.pid,0); } catch(e) { return e.code === 'ESRCH'; }
  if (!o.birth || budget < 1) return false;
  const birth = o.pid === process.pid ? ownBirth : birthOf(o.pid,Math.min(budget,2000));
  return !!birth && birth !== o.birth;
}
function emptyShell(dir) {
  try { fs.rmdirSync(dir); } catch(e) {
    if (!['ENOENT','ENOTEMPTY','EEXIST','EBUSY','EPERM','EACCES'].includes(e.code)) throw e;
  }
}
function releaseLock(dir, token) {
  if (!/^[0-9a-f]{32}$/.test(token)) return false;
  try { fs.unlinkSync(path.join(dir, token+'.json')); }
  catch(e) { if(e.code === 'ENOENT') return false; throw e; }
  emptyShell(dir);
  return true;
}
function withLock(name, fn, {wait=8000,inspectProcesses=true}={}) {
  ensure();
  const end=Date.now()+wait;
  const legacy=p(name+'.lock');
  if(fs.existsSync(legacy)) throw Error(`legacy lock ${name} still exists; finish migration before use`);
  const dir=p(name+'.lock-v2');
  const token=crypto.randomBytes(16).toString('hex');
  const candidate=dir+'.new-'+token;
  if(inspectProcesses && ownBirth === undefined) ownBirth=birthOf(process.pid,2000);
  fs.mkdirSync(candidate);
  let published=false;
  try {
    fs.writeFileSync(path.join(candidate,token+'.json'),JSON.stringify({pid:process.pid,birth:ownBirth,host:os.hostname(),token,at:Date.now()}));
    let nextSlow=0;
    for (;;) {
      try { fs.renameSync(candidate,dir); published=true; break; }
      catch(e) { if(!['EEXIST','ENOTEMPTY','EPERM','EACCES','EBUSY'].includes(e.code)) throw e; }
      let names;
      try { names=fs.readdirSync(dir); } catch(e) { if(e.code!=='ENOENT') throw e; }
      if(names && !names.length) emptyShell(dir);
      if(names?.length===1 && /^[0-9a-f]{32}\.json$/.test(names[0])) {
        const owner=readJson(path.join(dir,names[0]),null);
        const now=Date.now();
        const slow=inspectProcesses && owner && now-owner.at>=10000 && now>=nextSlow;
        if(slow) nextSlow=now+5000;
        if(owner && names[0]===owner.token+'.json' && gone(owner,slow ? Math.max(0,end-now) : 0))
          releaseLock(dir,owner.token);
      }
      if(Date.now()>=end) throw Error(`could not acquire lock ${name}`);
      sleepSync(15);
    }
    return fn();
  } finally {
    if(published) releaseLock(dir,token);
    else { fs.rmSync(path.join(candidate,token+'.json'),{force:true}); emptyShell(candidate); }
  }
}

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

function writeJsonAtomic(file, obj) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2));
  // Windows: a reader that has the file open makes the rename fail for a moment (EPERM/EBUSY).
  for (let i = 0; ; i++) {
    try { fs.renameSync(tmp, file); return; } catch (e) {
      if (!['EPERM', 'EACCES', 'EBUSY'].includes(e.code) || i >= 40) { try { fs.rmSync(tmp, { force: true }); } catch {} throw e; }
      sleepSync(25);
    }
  }
}

// ---------- config ----------
// args: new headless run (dispatch). resumeArgs: add one turn to an existing session.
// Placeholders: {session} = session id, {out} = file the final reply is written to.
const DEFAULT_CONFIG = {
  claude: {
    bin: 'claude',
    args: ['-p', '--permission-mode', 'acceptEdits'],
    resumeArgs: ['-p', '--resume', '{session}', '--permission-mode', 'acceptEdits'],
  },
  codex: {
    bin: 'codex',
    args: ['exec', '--skip-git-repo-check', '--sandbox', 'workspace-write', '-'],
    resumeArgs: ['exec', 'resume', '--skip-git-repo-check', '-c', 'sandbox_mode=workspace-write', '-o', '{out}', '{session}', '-'],
    // For threads owned by the desktop app; {message} is passed as one argument.
    queueArgs: ['queue', '--thread', '{session}', '--message', '{message}'],
  },
  maxDispatchDepth: 2,
  dispatchTimeoutMinutes: 60,
};

function config() {
  const user = readJson(p('config.json'), {});
  const c = JSON.parse(JSON.stringify(DEFAULT_CONFIG));
  for (const a of AGENTS) Object.assign(c[a], user[a] || {});
  for (const k of ['maxDispatchDepth', 'dispatchTimeoutMinutes', 'queuedStartWaitHours', 'modelPolicy']) if (user[k] != null) c[k] = user[k];
  if (process.env.AGENT_BRIDGE_CLAUDE_BIN) c.claude.bin = process.env.AGENT_BRIDGE_CLAUDE_BIN;
  if (process.env.AGENT_BRIDGE_CODEX_BIN) c.codex.bin = process.env.AGENT_BRIDGE_CODEX_BIN;
  for (const a of AGENTS) if (c[a].bin === a) c[a].bin = discoverBin(a) || a;
  return c;
}

// The first match on PATH (full path), or null. exts limits the extensions tried.
function onPath(name, exts = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : ['']) {
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    for (const e of exts) { const f = dir && path.join(dir, name + e); try { if (f && fs.statSync(f).isFile()) return f; } catch {} }
  }
  return null;
}

function newestMatch(candidates) {
  let best = null;
  for (const f of candidates) {
    try { const m = fs.statSync(f).mtimeMs; if (!best || m > best.m) best = { f, m }; } catch {}
  }
  return best && best.f;
}

function subdirs(dir) {
  try { return fs.readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => path.join(dir, d.name)); } catch { return []; }
}

// When the CLI is not on PATH (common with the desktop apps on Windows), find the copy the app bundles.
// On Windows the result is always a full .exe path: a bare name, a .cmd shim or an extensionless
// script found on PATH (e.g. inside the Codex app's own environment) needs a shell, which cannot
// pass a multi-line message as one argument (codex queue).
function discoverBin(agent) {
  if (process.platform !== 'win32') return null;
  const exe = onPath(agent, ['.exe']);
  if (exe) return exe;
  const local = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  if (agent === 'codex') {
    // The app keeps the current build in bin\<hash>\codex.exe; bin\codex.exe can be stale.
    const binDir = path.join(local, 'OpenAI', 'Codex', 'bin');
    return newestMatch([path.join(binDir, 'codex.exe'), ...subdirs(binDir).map((d) => path.join(d, 'codex.exe'))]);
  }
  // Claude desktop: %LOCALAPPDATA%\Claude-Data\<profile>\claude-code\<version>\<hash>\claude.exe
  const found = [];
  for (const profile of subdirs(path.join(local, 'Claude-Data'))) {
    for (const ver of subdirs(path.join(profile, 'claude-code'))) {
      for (const h of subdirs(ver)) found.push(path.join(h, 'claude.exe'));
    }
  }
  return newestMatch(found);
}

// ---------- messages ----------
function allMessages() {
  let raw = '';
  try { raw = fs.readFileSync(p('messages.jsonl'), 'utf8'); } catch { return []; }
  const out = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try { out.push(JSON.parse(line)); } catch {}
  }
  return out;
}

// Messages go to an agent ("claude"/"codex"/"user"/"all") and optionally to one of its
// sessions (to_session). from_session records which session sent it, so replies find their way back.
// acked_by: sessions ('' = no session) that already received this content another way
// (e.g. a sender that waited for the reply); for them it is not "unread" and wakes nothing.
// to_host: deliver to another machine (multi-host mode). Without it, a message to a session that
// is known to live on another machine goes there; everything else stays on this machine.
// source_verified / source_why: the bridge confirmed from_session (src/identity.js). notice: a
// message the bridge writes itself (task notices, reminders), routed like a notice, not a sender.
// checked: the caller already ran the route check for exactly this conversation (internal use).
// controlled: a controlled hand-off into a Claude conversation (src/claude-queue.js); only that
// conversation's own listener shows it.
// source_agent: the sender as the route knows it when it differs from `from` ("claude@<host>").
// id: a fixed id (internal; controlled hand-offs use a deterministic one).
// The role-mode marks (source_verified, source_agent, notice) are only written while the role mode is
// on, so that switched off the bridge writes what it always wrote (P2-2).
function sendMessage({ from, to, body, thread, reply_to, task_id, from_session, to_session, acked_by, to_host, source_verified, source_why, source_agent, notice, checked, controlled, id, reply_relay }) {
  if (!body || !String(body).trim()) throw new Error('body is required');
  const msg = { id: id || newId('msg'), ts: now(), from, to: to || 'all', body: String(body) };
  if (controlled) msg.controlled = controlled;
  if (acked_by && acked_by.length) msg.acked_by = acked_by;
  if (from_session) msg.from_session = from_session;
  if (thread) msg.thread = thread;
  if (reply_to) msg.reply_to = reply_to;
  if (task_id) msg.task_id = task_id;
  // A reply goes back to the session (and machine) that wrote the original, unless told otherwise.
  if (reply_to && source_verified && from==='claude' && from_session && !currentOrigin() &&
      (require('./controlled').rolesOn() || require('./controlled').outboundOn())) {
    const original=allMessages().find(m=>m.id===reply_to);
    let task=null;
    if (original?.task_id && original.to_session===from_session) {
      try { task=getTask(original.task_id); } catch {}
    }
    if (task?.from_host && task.session?.id===from_session && task.dispatch?.message===reply_to &&
        task.from===msg.to && (!to_session || to_session===task.from_session || to_session===task.id)) {
      // Internal listener-to-worker receipt. Only the worker emits the remote reply.
      msg.to_session=task.id; msg.source_verified=true; msg.task_id=task.id;
      appendMessage(msg); return msg;
    }
  }
  if (reply_to && (!to_session || !to_host)) {
    const orig = allMessages().find((m) => m.id === reply_to);
    if (orig && orig.from === msg.to) {
      if (!to_session && orig.from_session) to_session = orig.from_session;
      if (!to_host && orig.from_host) to_host = orig.from_host;
    }
  }
  if (to_session) msg.to_session = to_session;
  const me = hostName();
  if (me) {
    msg.from_host = currentOrigin() || me;
    const dest = to_host || (to_session && hostOfSession(to_session)) || null;
    if (dest && dest !== me) msg.to_host = dest;
  }
  // Role-mode marks: written in the role mode, and for messages to another machine when this machine
  // verifies its outbound senders (outboundVerify); otherwise the bridge writes what it always wrote.
  const ctl = require('./controlled');
  const roles = ctl.rolesOn();
  const outbound = !!msg.to_host && (msg.to === 'codex' || msg.to === 'claude') && !!msg.to_session;
  const marks = roles || (outbound && ctl.outboundOn());
  if (marks && source_verified) msg.source_verified = true;
  if (marks && source_verified && source_agent && source_agent !== from) msg.source_agent = source_agent;
  if (marks && notice) msg.notice = true;
  if (marks && reply_relay) msg.reply_relay = true;
  if (outbound && !checked && !notice) {
    // To another machine: the sender must be verified here (outboundVerify), and in the role mode the
    // route is asked as outbound (target "<agent>@<host>:<session>").
    if (ctl.outboundOn() && !source_verified)
      throw Object.assign(new Error(`出站核实：发送方未核实（${source_why || '没有可核实的会话'}），消息已扣下，未发往 ${msg.to_host}。`), { code: 'MANAGED_ROUTE' });
    if (roles) ctl.requireOrdinaryAllowed(`${msg.to}@${msg.to_host}`, msg.to_session, source_agent || msg.from, msg.from_session, !!source_verified, source_why || null, msg.body, reply_relay ? 'reply' : 'inbox');
  }
  if ((msg.to === 'codex' || msg.to === 'claude') && msg.to_session && !msg.to_host) {
    if (!checked) {
      notice ? require('./controlled').requireOrdinaryAllowed(msg.to,msg.to_session,null)
        : require('./controlled').requireOrdinaryAllowed(msg.to,msg.to_session,source_agent || msg.from,msg.from_session,!!source_verified,source_why || null,msg.body,reply_relay ? 'reply' : 'inbox');
    }
  }
  appendMessage(msg);
  // Addressed to a Codex app thread on this machine: also put it into the thread (Codex threads
  // never read the inbox). See dispatch.deliverMessageToThread.
  if (msg.to === 'codex' && msg.to_session && !msg.to_host) {
    try { msg.delivered_as = (require('./dispatch').deliverMessageToThread(msg) || {}).id || undefined; } catch {}
  }
  return msg;
}

function appendMessage(msg) {
  withLock('messages', () => fs.appendFileSync(p('messages.jsonl'), JSON.stringify(msg) + '\n'));
}

// ---------- multi-host ----------
// Single machine unless config.json has a "hub" section (agent-bridge join). Then:
//   host           this machine's name on the hub
//   sessions-hosts.json  which machine each remote session lives on (learned from traffic)
// A tool call forwarded from another machine runs inside runAs(), so messages it writes are
// stamped with the caller's machine (from_host) and replies find their way back.
const { AsyncLocalStorage } = require('async_hooks');
const originStore = new AsyncLocalStorage();
function runAs(host, fn) { return originStore.run({ host }, fn); }
function currentOrigin() { const s = originStore.getStore(); return (s && s.host) || null; }

function multiHost() { const c = readJson(p('config.json'), {}); return c.hub && c.hub.url ? c : null; }
function hostName() {
  const c = multiHost();
  return c ? String(c.host || os.hostname()).toLowerCase() : null;
}
function hostOfSession(session) {
  const map = readJson(p('sessions-hosts.json'), {});
  return (map[session] && map[session].host) || null;
}
function rememberSession(session, host) {
  if (!session || !host || host === hostName()) return;
  try {
    withLock('sessions-hosts', () => {
      const map = readJson(p('sessions-hosts.json'), {});
      if (map[session] && map[session].host === host) return;
      map[session] = { host, seen: now() };
      writeJsonAtomic(p('sessions-hosts.json'), map);
    });
  } catch {}
}

function safeSession(s) {
  if (!s) return null;
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(s)) throw new Error(`bad session id: ${s}`);
  return s;
}

function isFor(msg, agent, session, { history = false } = {}) {
  const toAgent = msg.to === agent || (msg.to === 'all' && msg.from !== agent);
  if (!toAgent) return false;
  if (msg.to_host && msg.to_host !== hostName()) return false;          // on its way to another machine
  if (msg.to_session && msg.to_session !== session) return false;      // meant for another session
  if (session && msg.from_session === session) return false;            // our own message
  if (!history && msg.acked_by && msg.acked_by.includes(session || '')) return false; // already received it
  return true;
}

// Each session keeps its own read position, so reading in one Claude conversation does not
// hide messages from another. A session seen for the first time starts at the agent-wide position.
function cursorKey(agent, session) { return session ? `${agent}@${safeSession(session)}` : agent; }
// Unread only covers recent messages; older ones stay readable via include_read / thread.
const UNREAD_WINDOW_MS = 24 * 60 * 60 * 1000;
function recent(m) { return Date.parse(m.ts) >= Date.now() - UNREAD_WINDOW_MS; }

function getCursor(agent, session) {
  const own = readJson(p('cursors', `${cursorKey(agent, session)}.json`), null);
  if (own) return own.offset || 0;
  return session ? getCursor(agent, null) : 0;
}
function setCursor(agent, session, offset) {
  ensure();
  writeJsonAtomic(p('cursors', `${cursorKey(agent, session)}.json`), { offset, updated: now() });
}

// Returns messages for `agent` (and `session`) it has not read yet; optionally advances its cursor.
// Managed channel (role mode): what may reach this Claude conversation (src/controlled.js allowedInto).
// Controlled hand-offs never pass here: the addressee's own listener takes them one by one
// (src/claude-queue.js), independent of this cursor, so an inbox read cannot skip one (P1-3).
function routeGate(agent, session) {
  if (agent !== 'claude') return () => true;
  const c = require('./controlled');
  const on = c.rolesOn();
  const memo = new Map(); // One inbox snapshot. A running listener must recheck the next one.
  return (m) => !m.controlled && (!on || c.allowedInto(agent, session, m, memo));
}
function inbox(agent, { markRead = true, includeRead = false, limit = 50, session, filter } = {}) {
  const msgs = allMessages();
  const cursor = getCursor(agent, session);
  const gate = routeGate(agent, session);
  const want = (m) => isFor(m, agent, session) && (!filter || filter(m)) && gate(m);
  const fresh = msgs.slice(cursor).filter((m) => want(m) && recent(m));
  const result = includeRead
    ? msgs.filter((m) => isFor(m, agent, session, { history: true }) && (!filter || filter(m)) && gate(m)).slice(-limit)
    : fresh.slice(0, limit);
  if (markRead && !includeRead) {
    // Only advance past what we actually returned.
    let newOffset = msgs.length;
    if (fresh.length > limit) newOffset = msgs.indexOf(fresh[limit - 1]) + 1;
    setCursor(agent, session, newOffset);
  }
  return { messages: result, unread_remaining: Math.max(0, fresh.length - result.length) };
}

// What deserves this session's attention: messages addressed to it, plus agent-wide messages
// that no listener has taken yet. (Agent-wide ones a listener already handled are not counted.)
function unreadCount(agent, session, { general = true } = {}) {
  const msgs = allMessages();
  const claimed = claimedIds(agent);
  const gate = routeGate(agent, session);
  return msgs.slice(getCursor(agent, session))
    .filter((m) => isFor(m, agent, session) && recent(m) && (m.to_session || (general && !claimed.has(m.id))) && gate(m)).length;
}

// ---------- listeners ----------
// A session running `agent-bridge wait` registers here. The most recently started live listener
// of an agent is the "primary": it alone is woken for messages addressed to the agent as a whole;
// every listener is woken for messages addressed to its own session.
function listenerFile(agent, session) { return p('listeners', `${agent}@${safeSession(session)}.json`); }
function alive(pid) { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } }

function registerListener(agent, session, info = {}) {
  fs.mkdirSync(p('listeners'), { recursive: true });
  // Re-arming after handling a message keeps the original start time, so the primary role is stable.
  const prev = readJson(listenerFile(agent, session), null);
  const keep = prev && (alive(prev.pid) || (prev.handling_until && prev.handling_until > Date.now()));
  const l = { agent, session, pid: process.pid, started: keep ? prev.started : now(), ...info };
  writeJsonAtomic(listenerFile(agent, session), l);
  return l;
}
function unregisterListener(agent, session) {
  try { fs.rmSync(listenerFile(agent, session), { force: true }); } catch {}
}
// After waking, a listener's process exits while the agent handles the message. It keeps its
// place (and primary role) for a while so another listener does not take over in that gap.
const HANDLING_GRACE_MS = 10 * 60 * 1000;
function markHandling(agent, session) {
  const f = listenerFile(agent, session);
  const l = readJson(f, null);
  if (l) writeJsonAtomic(f, { ...l, handling_until: Date.now() + HANDLING_GRACE_MS });
}
function listListeners(agent) {
  let files = [];
  try { files = fs.readdirSync(p('listeners')).filter((f) => f.startsWith(`${agent}@`) && f.endsWith('.json')); } catch { return []; }
  const out = [];
  for (const f of files) {
    const l = readJson(p('listeners', f), null);
    if (l && (alive(l.pid) || (l.handling_until && l.handling_until > Date.now()))) out.push(l);
    else { try { fs.rmSync(p('listeners', f), { force: true }); } catch {} } // stale
  }
  return out.sort((a, b) => (a.started < b.started ? 1 : -1));
}
function primaryListener(agent) { return listListeners(agent)[0] || null; }

// Agent-wide messages already handed to a listener, so no second listener acts on them.
function claimedIds(agent) {
  return new Set(readJson(p(`claims-${agent}.json`), []));
}
function claimMessages(agent, ids) {
  if (!ids.length) return;
  withLock(`claims-${agent}`, () => {
    const cur = readJson(p(`claims-${agent}.json`), []);
    writeJsonAtomic(p(`claims-${agent}.json`), [...new Set([...cur, ...ids])].slice(-5000));
  });
}

function thread(threadId) {
  return allMessages().filter((m) => m.thread === threadId || m.id === threadId || m.task_id === threadId);
}

// ---------- tasks ----------
const STATUSES = ['open', 'claimed', 'running', 'done', 'failed', 'cancelled'];

function taskFile(id) {
  if (!/^task_[a-z0-9]+$/.test(id)) throw new Error(`bad task id: ${id}`);
  return p('tasks', `${id}.json`);
}

function getTask(id) {
  const t = readJson(taskFile(id), null);
  if (!t) throw new Error(`no such task: ${id}`);
  return t;
}

function createTask({ from, from_session, to, title, details, cwd, priority, mode }) {
  if (!title) throw new Error('title is required');
  if (!AGENTS.includes(to)) throw new Error(`"to" must be one of ${AGENTS.join(', ')}`);
  ensure();
  const t = {
    id: newId('task'), created: now(), updated: now(), from, from_session: from_session || null, to,
    title: String(title), details: details ? String(details) : '',
    cwd: cwd || null, priority: priority || 'normal', mode: mode || 'inbox',
    status: 'open', assignee: null, result: null, notes: [],
  };
  writeJsonAtomic(taskFile(t.id), t);
  return t;
}

function updateTask(id, mutate, lockOptions) {
  return withLock(`task-${id}`, () => {
    const t = getTask(id);
    mutate(t);
    t.updated = now();
    writeJsonAtomic(taskFile(id), t);
    return t;
  },lockOptions);
}

// mode "session" records are internal: they track a message delivered into a peer's
// conversation, not work assigned to it. They are hidden unless includeDeliveries is set.
function listTasks({ to, from, status, limit = 30, includeDeliveries = false } = {}) {
  ensure();
  const files = fs.readdirSync(p('tasks')).filter((f) => f.endsWith('.json'));
  let tasks = files.map((f) => readJson(p('tasks', f), null)).filter(Boolean);
  if (!includeDeliveries) tasks = tasks.filter((t) => t.mode !== 'session');
  if (to) tasks = tasks.filter((t) => t.to === to);
  if (from) tasks = tasks.filter((t) => t.from === from);
  if (status) {
    const want = Array.isArray(status) ? status : String(status).split(',');
    tasks = tasks.filter((t) => want.includes(t.status));
  }
  tasks.sort((a, b) => (a.created < b.created ? 1 : -1));
  return tasks.slice(0, limit);
}

// Windows needs a shell only for .cmd/.bat shims or bare names resolved via PATH.
function needsShell(bin) {
  return process.platform === 'win32' && !(path.isAbsolute(bin) && /\.exe$/i.test(bin));
}

module.exports = {
  needsShell,
  AGENTS, HOME, STATUSES, p, ensure, now, newId, config, withLock, _releaseLock: (name, token) => releaseLock(p(`${name}.lock-v2`), token),
  sendMessage, inbox, unreadCount, routeGate, thread, allMessages, isFor, getCursor, setCursor, recent,
  registerListener, unregisterListener, listListeners, primaryListener, alive, markHandling, claimedIds, claimMessages,
  createTask, getTask, updateTask, listTasks,
  appendMessage, readJson, writeJsonAtomic,
  runAs, currentOrigin, multiHost, hostName, hostOfSession, rememberSession,
};
