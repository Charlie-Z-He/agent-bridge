'use strict';
// Watch Codex threads Claude handed work to, and wake Claude only when one of them has gone quiet
// without reporting back. Rules, per watched thread:
//   - A "burst" is the run of turns since the thread last reported to Claude.
//   - A turn counts as a report (and clears the burst) when the bridge started it (its reply is
//     returned by the delivery worker), when the thread called a bridge tool that reaches Claude
//     (bridge_send, bridge_task_update, ...), or when a bridge message from that thread exists.
//   - A turn the user typed in Codex clears the burst too (the user is right there), unless
//     include_user_turns.
//   - When the thread has no turn running and has been quiet for quiet_minutes (default 1),
//     a non-empty burst becomes ONE notification with the last reply; then the burst resets.
// So a worker that runs ten turns and stops silently wakes Claude once; one that reports, or that
// the user is chatting with, never does.
//
// Subscriptions live in <home>/watches.json. check() only reads what was appended since the last
// check, runs from every listener loop and from the prompt hook, under a lock.
const fs = require('fs');
const store = require('./store');
const transcripts = require('./transcripts');

const FILE = () => store.p('watches.json');
const DEFAULT_HOURS = 24;
const DEFAULT_QUIET_MINUTES = 1;
const DEFAULT_IDLE_MINUTES = 5; // all watched threads quiet this long → one "all idle" notice
const ACTIVE_TURN_MS = 10 * 60e3;
const MAX_FOLLOW_DEPTH = 2; // a watched thread's workers are followed, and theirs; no further
const REPORT_TOOLS =/bridge_(send|task_update|task_create|session_send)\b/;

function load() { try { return JSON.parse(fs.readFileSync(FILE(), 'utf8')); } catch { return []; } }
function save(list) {
  const tmp = `${FILE()}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(list, null, 2));
  fs.renameSync(tmp, FILE());
}

function list({ subscriber, subscriber_session } = {}) {
  const now = Date.now();
  return load().filter((w) => w.expires > now &&
    (!subscriber || w.subscriber === subscriber) &&
    (subscriber_session === undefined || w.subscriber_session === subscriber_session));
}

// Subscribe (or update the subscription for the same thread + session).
function add({ thread, subscriber = 'claude', subscriber_session = null, hours = DEFAULT_HOURS, label, include_user_turns, quiet_minutes, idle_minutes }) {
  const info = transcripts.sessionInfo('codex', { id: thread });
  return store.withLock('watches', () => {
    const all = load().filter((w) => w.expires > Date.now());
    let w = all.find((x) => x.thread === info.id && x.subscriber === subscriber && x.subscriber_session === subscriber_session);
    const expires = Date.now() + Math.min(Math.max(hours, 0.1), 24 * 30) * 3600e3;
    if (w) {
      w.expires = Math.max(w.expires, expires); if (label) w.label = label;
      if (include_user_turns !== undefined) w.include_user_turns = !!include_user_turns;
    } else {
      let size = 0; try { size = fs.statSync(info.file).size; } catch {}
      w = {
        id: store.newId('watch'), thread: info.id, subscriber, subscriber_session,
        created: store.now(), expires, last_ts: store.now(), file: info.file, offset: size,
        label: label || null, cwd: info.cwd || null, include_user_turns: !!include_user_turns,
        quiet_minutes: DEFAULT_QUIET_MINUTES, burst: null,
      };
      all.push(w);
    }
    if (typeof quiet_minutes === 'number' && quiet_minutes >= 0) w.quiet_minutes = quiet_minutes;
    if (typeof idle_minutes === 'number' && idle_minutes > 0) w.idle_minutes = idle_minutes;
    save(all);
    return w;
  });
}

function remove({ thread, id, subscriber_session }) {
  return store.withLock('watches', () => {
    const all = load();
    const hit = (w) => (id && w.id === id) || (thread && (w.thread === thread || w.thread.startsWith(thread)) &&
      (subscriber_session === undefined || w.subscriber_session === subscriber_session));
    // Removing a watch also removes the threads it was following on your behalf (and theirs).
    const gone = all.filter(hit);
    for (let changed = true; changed;) {
      changed = false;
      for (const w of all) {
        if (!gone.includes(w) && gone.some((g) => w.parent === g.thread && w.subscriber_session === g.subscriber_session)) { gone.push(w); changed = true; }
      }
    }
    const keep = all.filter((w) => !gone.includes(w));
    save(keep);
    return all.length - keep.length;
  });
}

// Scan one watched thread for turns completed since the last check.
function scan(w) {
  let file = transcripts.findFile('codex', w.thread) || w.file;
  let offset = w.offset || 0; let rolled = false;
  if (file !== w.file) { offset = 0; rolled = true; } // the thread rolled over to a new transcript file
  let size = 0; try { size = fs.statSync(file).size; } catch { return { turns: [], file, offset }; }
  if (size < offset) { offset = 0; rolled = true; } // truncated / rewritten
  const turns = []; let cur = null; let prevEnd = offset;
  const end = transcripts.eachRecord(file, (r, lineEnd) => {
    const startOfLine = prevEnd; prevEnd = lineEnd;
    const pl = r.payload || {};
    if (r.type === 'event_msg' && pl.type === 'task_started') {
      // turn_trigger says who started the turn: "composer" (typed in the app), "queue" (codex queue,
      // used by the bridge), "app_tool_send_message" / "app_tool_create_thread" (another thread).
      const trigger = (pl.turn_attribution && pl.turn_attribution.turn_trigger) || null;
      cur = { started: r.timestamp, startOff: startOfLine, trigger, bridge: false, reported: false, user: '', replies: [], delegates: [], titles: [], lastTool: null }; return;
    }
    if (!cur) return;
    if (r.type === 'response_item' && pl.type === 'message') {
      const text = (pl.content || []).filter((c) => c.text).map((c) => c.text).join('\n');
      if (pl.role === 'user') {
        if (text.includes('[agent-bridge:task_')) cur.bridge = true; // reported by the delivery worker
        // Codex prepends harness context as user-role items; only a real typed message counts.
        if (!cur.user && !transcripts.isInjected(text)) cur.user = transcripts.clean(text);
      } else if (pl.role === 'assistant' && text.trim()) cur.replies.push({ ts: r.timestamp || null, text: text.trim() });
    } else if (r.type === 'event_msg' && pl.type === 'item_completed' && pl.item && pl.item.type !== 'AgentMessage' && pl.item.type !== 'McpToolCall') {
      if (r.timestamp) cur.lastTool = r.timestamp; // command runs, file edits, …
    } else if (r.type === 'event_msg' && pl.type === 'item_completed' && pl.item && pl.item.type === 'McpToolCall') {
      if (r.timestamp) cur.lastTool = r.timestamp;
      // Codex logs every MCP call it made; one to a bridge tool that reaches Claude is a report.
      if (pl.item.server === 'agent_bridge' && REPORT_TOOLS.test(`bridge_${String(pl.item.tool || '').replace(/^bridge_/, '')}`)) cur.reported = true;
      // The thread handed work to another Codex thread (Codex app tools): follow that thread too.
      if (pl.item.server === 'codex_app' && pl.item.status !== 'failed') {
        const args = pl.item.arguments || {};
        let thread = null;
        if (pl.item.tool === 'set_thread_title' && args.threadId) cur.titles.push({ thread: String(args.threadId).toLowerCase(), title: args.title });
        if (pl.item.tool === 'send_message_to_thread') thread = args.threadId;
        else if (pl.item.tool === 'create_thread') {
          const txt = ((pl.item.result || {}).content || []).map((c) => c.text || '').join('');
          const m = txt.match(/"threadId"\s*:\s*"([0-9a-f-]{36})"/i); thread = m && m[1];
        }
        if (thread) cur.delegates.push({ thread: thread.toLowerCase(), title: args.title || null, ts: r.timestamp || cur.started });
      }
    } else if (r.type === 'response_item' && (pl.type === 'function_call' || pl.type === 'custom_tool_call')) {
      if (r.timestamp) cur.lastTool = r.timestamp;
      if (REPORT_TOOLS.test(`${pl.name || ''} ${typeof pl.input === 'string' ? pl.input : ''} ${pl.arguments || ''}`)) cur.reported = true;
    } else if (r.type === 'event_msg' && (pl.type === 'task_complete' || pl.type === 'turn_aborted')) {
      cur.ended = r.timestamp; cur.how = pl.type === 'task_complete' ? 'complete' : 'aborted';
      // A message from another thread can look typed; trust the trigger when Codex recorded one.
      if (cur.trigger && /^app_tool/.test(cur.trigger)) cur.user = '';
      turns.push(cur); cur = null;
    }
  }, { start: offset });
  // A turn still in progress is re-read from its start next time, so nothing in it is missed.
  return { turns, file, offset: cur ? cur.startOff : end, openTurn: !!cur, rolled };
}

// The thread's title, whitespace collapsed, up to 80 chars ("JOB-37 · B 线 · 第二轮复核").
function shortLabel(title) {
  const t = title && String(title).replace(/\s+/g, ' ').trim();
  return t ? (t.length > 80 ? `${t.slice(0, 79)}…` : t) : null;
}

// Watch a thread that a watched thread handed work to, for the same Claude conversation and as long
// as the parent watch lasts. Called inside check(), which already holds the lock. The new watch reads
// the thread from its start and ignores turns that ended before the hand-off, so the turn the hand-off
// started is not missed even if it began before this check ran.
function follow(live, parent, d) {
  if (d.thread === parent.thread) return;
  const existing = live.find((x) => x.thread === d.thread && x.subscriber === parent.subscriber && x.subscriber_session === parent.subscriber_session);
  if (existing) { existing.expires = Math.max(existing.expires, parent.expires); return; }
  live.push({
    id: store.newId('watch'), thread: d.thread, subscriber: parent.subscriber, subscriber_session: parent.subscriber_session,
    created: store.now(), expires: parent.expires, last_ts: d.ts, since: d.ts, file: null, offset: 0,
    label: shortLabel(d.title), cwd: parent.cwd, include_user_turns: parent.include_user_turns,
    quiet_minutes: parent.quiet_minutes, burst: null, parent: parent.thread, depth: (parent.depth || 0) + 1, via: 'codex_app',
  });
}

// A watched Codex thread X sent a bridge message into Codex thread Y (bridge_session_send):
// every conversation watching X now also watches Y (same expiry, labelled "由 X 派出"), and is
// returned so the delivery can tell it when Y answers. Watchers that already watch Y themselves
// are returned too (they are told once), but get no second watch. X not watched → nothing.
function propagate(fromThread, toThread, { taskId, toLabel } = {}) {
  if (!fromThread || !toThread || fromThread === toThread) return [];
  try {
    return store.withLock('watches', () => {
      const now = Date.now();
      const all = load().filter((w) => w.expires > now);
      const parents = all.filter((w) => w.thread === fromThread);
      const out = [];
      for (const p of parents) {
        const key = `${p.subscriber}@${p.subscriber_session || ''}`;
        if (out.some((o) => o.key === key)) continue;
        out.push({ key, subscriber: p.subscriber, subscriber_session: p.subscriber_session || null, parent_label: p.label || null });
        if ((p.depth || 0) >= MAX_FOLLOW_DEPTH) continue; // tell, but do not follow deeper
        const existing = all.find((x) => x.thread === toThread && x.subscriber === p.subscriber && x.subscriber_session === p.subscriber_session);
        if (existing) { if (existing.parent) existing.expires = Math.max(existing.expires, p.expires); continue; }
        let size = 0; let file = null; let cwd = p.cwd;
        try { const info = transcripts.sessionInfo('codex', { id: toThread }); file = info.file; cwd = info.cwd || cwd; size = fs.statSync(file).size; } catch {}
        all.push({
          id: store.newId('watch'), thread: toThread, subscriber: p.subscriber, subscriber_session: p.subscriber_session,
          created: store.now(), expires: p.expires, last_ts: store.now(), file, offset: size,
          label: `${toLabel ? `${toLabel} · ` : ''}由 ${p.label || fromThread.slice(0, 8)} 派出`, cwd, include_user_turns: p.include_user_turns,
          quiet_minutes: p.quiet_minutes, burst: null, parent: fromThread, depth: (p.depth || 0) + 1, via: 'bridge', via_task: taskId || null,
        });
      }
      save(all);
      return out.map(({ key, ...o }) => o);
    });
  } catch { return []; }
}

// Did the thread send Claude anything through the bridge since `sinceIso`?
function reportedSince(w, sinceIso) {
  const since = Date.parse(sinceIso) || 0;
  return store.allMessages().some((m) => m.from === 'codex' && m.from_session === w.thread &&
    Date.parse(m.ts) >= since && !String(m.thread || '').startsWith('watch:'));
}

const hhmm = (iso) => (iso ? String(iso).slice(11, 19) + 'Z' : '?');
const MAX_KEPT_REPLIES = 40;
const HOLD_MS = 90e3; // how long a due notification may wait for a sibling that is about to be due

// One thread's part of a notification. All replies of the unreported run, oldest first; when they do
// not fit in `budget` chars, the longest (usually the hand-in summary) and the last stay in full and
// the others shrink to a preview, so a long report followed by a short "re-ran, all good" is not lost.
function renderOne(w, b, now, budget) {
  const who = `${w.label ? `"${w.label}" ` : ''}(${w.thread})`;
  const quiet = Math.round((now - Date.parse(b.ended)) / 60e3);
  const replies = b.replies || [];
  const head = [
    `🔔 Codex thread ${who} has stopped: quiet since ${hhmm(b.ended)}${quiet ? ` (${quiet} min)` : ''}, after ${b.turns} turn(s) it ran on its own, without reporting back to you through the bridge.`,
    `It wrote ${replies.length}${b.dropped ? ` (+${b.dropped} older)` : ''} message(s) in this run${b.last_tool ? `; last tool call ${hhmm(b.last_tool)}` : ''}${b.how === 'aborted' ? '; its last turn was interrupted' : ''}.`,
    b.user ? `Last user message: ${b.user}` : null,
  ].filter(Boolean).join('\n');
  // Managed channel: a bridge notice carries no text written by the watched thread or its user (that
  // would be a way around the route); read it with bridge_session_read where allowed (P1-5/P1-7).
  if (require('./controlled').rolesOn()) return `Codex 线程 ${w.thread} 已空闲 ${quiet} 分钟，请核对状态。`;
  if (!replies.length) return `${head}\n(no text reply)`;
  const total = replies.reduce((n, r) => n + r.text.length, 0);
  let longest = 0; replies.forEach((r, i) => { if (r.text.length > replies[longest].text.length) longest = i; });
  const last = replies.length - 1;
  const cut = (t, n) => (t.length > n ? `${t.slice(0, n)} … [+${t.length - n} chars]` : t);
  const parts = replies.map((r, i) => {
    let text = r.text;
    if (total > budget) {
      if (i === longest) text = cut(text, Math.floor(budget * 0.6));
      else if (i === last) text = cut(text, Math.floor(budget * 0.25));
      else text = cut(text.replace(/\s+/g, ' '), 160);
    }
    return `[${i + 1}/${replies.length}] ${hhmm(r.ts)}${i === last ? ' (last)' : ''}\n${text}`;
  });
  const more = total > budget || b.capped || b.dropped ? `\n(shortened; full text: bridge_session_read id=${w.thread} last=${Math.min(replies.length + 2, 20)})` : '';
  return `${head}\n\n${parts.join('\n\n')}${more}`;
}

// Fold newly finished turns into each subscription's burst; notify for bursts that went quiet
// without a report. Bursts of one Claude session that come due within a short time of each other
// are sent as one message (one wake instead of several). Returns the number of messages posted.
function check({ now = Date.now() } = {}) {
  let posted = 0;
  try {
    store.withLock('watches', () => {
      const live = load().filter((w) => w.expires > now);
      const state = new Map(); // watch -> 'ready' | 'settling' | 'working'
      for (const w of live) {
        let res;
        try { res = scan(w); } catch { continue; }
        for (const t of res.turns) {
          // After a rollover the file is read from the top; skip turns already handled.
          if (res.rolled && t.ended && Date.parse(t.ended) <= Date.parse(w.last_ts)) continue;
          // A followed thread is read from its start; only turns after the hand-off matter.
          if (w.since && t.ended && Date.parse(t.ended) < Date.parse(w.since)) continue;
          if (t.ended) w.last_ts = t.ended;
          // Follow hand-offs made for Claude: in the watched thread itself, only from turns Claude
          // started through the bridge (the user's own instructions there are not Claude's business);
          // in a followed worker, from any turn the user did not type.
          const forClaude = w.parent ? !t.user : t.bridge;
          if (forClaude && w.follow !== false && (w.depth || 0) < MAX_FOLLOW_DEPTH) {
            for (const d of t.delegates) follow(live, w, d);
          }
          for (const x of t.titles) {
            const label = shortLabel(x.title);
            for (const o of live) if (o.thread === x.thread && o.parent && label) o.label = label;
          }
          if (t.bridge || t.reported) { w.burst = null; continue; }            // Claude has heard up to here
          if (t.user && !w.include_user_turns) { w.burst = null; continue; }   // the user is in Codex, watching
          const b = w.burst || (w.burst = { started: t.started, turns: 0, replies: [], dropped: 0 });
          if (!Array.isArray(b.replies)) { b.replies = b.reply ? [{ ts: b.ended, text: b.reply }] : []; b.dropped = 0; } // older format
          b.turns++; b.ended = t.ended; b.how = t.how;
          if (t.lastTool) b.last_tool = t.lastTool;
          for (const r of t.replies) {
            if (r.text.length > 6000) b.capped = true;
            b.replies.push({ ts: r.ts || t.ended, text: r.text.length > 6000 ? `${r.text.slice(0, 6000)} … [+${r.text.length - 6000} chars]` : r.text });
          }
          if (b.replies.length > MAX_KEPT_REPLIES) { b.dropped += b.replies.length - MAX_KEPT_REPLIES; b.replies = b.replies.slice(-MAX_KEPT_REPLIES); }
          delete b.reply; // older format
          if (t.user) b.user = t.user.replace(/\s+/g, ' ').slice(0, 160);
        }
        w.file = res.file; w.offset = res.offset;
        // Busy/idle, for the all-idle notice and status(). A turn left open for 10+ minutes
        // without any write was most likely interrupted, not still running.
        const mtime = transcripts.lastActivityMs(res.file); // not the raw mtime: it lags on Windows
        w.running = !!res.openTurn && now - mtime < ACTIVE_TURN_MS;
        if (mtime) w.activity = new Date(mtime).toISOString();
        const lastT = [...res.turns].reverse().find((t) => t.replies.length);
        if (lastT) { const r = lastT.replies[lastT.replies.length - 1]; w.last_reply = { ts: r.ts || lastT.ended, text: r.text.replace(/\s+/g, ' ').slice(0, 300) }; }
        const b = w.burst;
        if (!b) continue;
        const quietMs = (typeof w.quiet_minutes === 'number' ? w.quiet_minutes : DEFAULT_QUIET_MINUTES) * 60e3;
        if (res.openTurn) state.set(w, 'working');
        else if (now - Date.parse(b.ended) < quietMs) state.set(w, 'settling');
        else { state.set(w, 'ready'); if (!b.ready_at) b.ready_at = new Date(now).toISOString(); }
      }

      // Group by recipient; hold a group briefly while a sibling is about to come due.
      const groups = new Map();
      for (const [w, st] of state) {
        const key = `${w.subscriber}@${w.subscriber_session || ''}`;
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push([w, st]);
      }
      for (const members of groups.values()) {
        const ready = members.filter(([, st]) => st === 'ready').map(([w]) => w);
        if (!ready.length) continue;
        const waiting = members.some(([, st]) => st === 'settling');
        const oldest = Math.min(...ready.map((w) => Date.parse(w.burst.ready_at)));
        if (waiting && now - oldest < HOLD_MS) continue;
        const items = [];
        for (const w of ready) {
          const b = w.burst; w.burst = null;
          if (!reportedSince(w, b.started)) items.push([w, b]);
        }
        if (!items.length) continue;
        const budget = items.length === 1 ? 7000 : Math.max(2500, Math.floor(10000 / items.length));
        const body = items.length === 1
          ? renderOne(items[0][0], items[0][1], now, budget)
          : `🔔 ${items.length} watched Codex threads have stopped without reporting back to you:\n\n` +
            items.map(([w, b], i) => `━━ ${i + 1}/${items.length} ━━\n${renderOne(w, b, now, budget)}`).join('\n\n');
        const w0 = items[0][0];
        store.sendMessage({
          notice: true, from: 'codex', to: w0.subscriber, to_session: w0.subscriber_session || undefined,
          thread: `watch:${items.map(([w]) => w.thread).join(',')}`,
          body,
        });
        posted++;
      }
      posted += checkAllIdle(live, now);
      save(live); // also drops expired subscriptions
    }, { wait: 0 });
  } catch { /* lock busy: another process is checking right now */ }
  return posted;
}

// Bridge deliveries into a thread that have not been answered yet (a second send would be refused).
function inFlight() {
  const m = new Map();
  for (const t of store.listTasks({ status: 'open,running', limit: 1e6, includeDeliveries: true })) {
    if (t.mode === 'session' && t.session && t.session.id) m.set(t.session.id, t.id);
  }
  return m;
}

const quietOf = (w, now) => (w.activity ? Math.round((now - Date.parse(w.activity)) / 60e3) : null);
function lastText(w) {
  if (w.last_reply) return w.last_reply;
  try {
    const r = transcripts.readSession('codex', { id: w.thread, last: 1, maxChars: 300 });
    const m = r.messages[r.messages.length - 1];
    return m ? { ts: m.ts || null, role: m.role, text: String(m.text).replace(/\s+/g, ' ').slice(0, 300) } : null;
  } catch { return null; }
}

// All threads one Claude session watches have no turn running and have been quiet for
// idle_minutes: tell it once ("nobody is working on anything now"). Fires again only after at
// least one of them has run again. Groups seen for the first time only record their state.
function checkAllIdle(live, now) {
  if (idleDefault() <= 0) return 0; // config watchIdleMinutes: 0 turns the notice off
  const groups = new Map();
  for (const w of live) {
    if (!w.activity) continue;
    const key = `${w.subscriber}@${w.subscriber_session || ''}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(w);
  }
  const file = store.p('watch-idle.json');
  const prev = store.readJson(file, {});
  const next = {};
  let posted = 0;
  const flights = inFlight();
  for (const [key, ws] of groups) {
    const idleMs = Math.max(...ws.map((w) => (typeof w.idle_minutes === 'number' ? w.idle_minutes : idleDefault()))) * 60e3;
    const idle = ws.every((w) => !w.running && now - Date.parse(w.activity) >= idleMs);
    next[key] = { idle, at: idle && prev[key] && prev[key].idle ? prev[key].at : new Date(now).toISOString() };
    if (!idle || !prev[key] || prev[key].idle) continue;
    const lines = ws.map((w) => {
      if (require('./controlled').rolesOn()) return `- ${w.thread}：空闲 ${quietOf(w, now)} 分钟`;
      const lt = lastText(w);
      const f = flights.get(w.thread);
      return `- ${w.label ? `"${w.label}" ` : ''}(${w.thread})${w.parent ? '' : ' [watched directly]'}: quiet ${quietOf(w, now)} min since ${hhmm(w.activity)}` +
        `${f ? `; ⏳ a bridge message to it is still unanswered (${f})` : ''}` +
        `${lt && !require('./controlled').rolesOn() ? `\n  last: ${lt.text.length >= 300 ? `${lt.text.slice(0, 297)}…` : lt.text}` : ''}`;
    });
    const w0 = ws[0];
    store.sendMessage({
      notice: true, from: 'codex', to: w0.subscriber, to_session: w0.subscriber_session || undefined,
      thread: `watch-idle:${w0.subscriber_session || w0.subscriber}`,
      body: `🛑 All ${ws.length} Codex thread(s) you are watching are idle: no turn running, each quiet for at least ${Math.round(idleMs / 60e3)} min. Nothing is being worked on right now.\n\n${lines.join('\n')}\n\n` +
        `If the work should go on, hand out the next step (or tell the user). This notice comes once, until one of these threads runs again.`,
    });
    posted++;
  }
  try { store.writeJsonAtomic(file, next); } catch {}
  return posted;
}
function idleDefault() { const c = store.readJson(store.p('config.json'), {}); return typeof c.watchIdleMinutes === 'number' ? c.watchIdleMinutes : DEFAULT_IDLE_MINUTES; }

// Read-only: what each watched thread is doing now.
function status(filter = {}) {
  const now = Date.now();
  const flights = inFlight();
  return list(filter).map((w) => {
    let running = !!w.running; let activity = w.activity || null;
    try {
      const info = transcripts.sessionInfo('codex', { id: w.thread });
      running = info.busy_reasons.some((r) => /has not completed/.test(r));
      activity = info.updated;
    } catch {}
    const lt = lastText(w);
    return {
      thread: w.thread, label: w.label, for_session: w.subscriber_session, followed_from: w.parent || undefined,
      added_by: w.parent ? (w.via === 'bridge' ? `bridge hand-off from ${w.parent}${w.via_task ? ` (${w.via_task})` : ''}` : `Codex hand-off from ${w.parent}`) : 'direct',
      until: new Date(w.expires).toISOString(),
      running, last_activity: activity, quiet_minutes: activity ? Math.round((now - Date.parse(activity)) / 60e3) : null,
      last_message: lt ? lt.text.slice(0, 200) : null,
      in_flight: flights.get(w.thread) || null,
      unreported_turns: w.burst ? w.burst.turns : 0,
    };
  });
}

module.exports = { add, remove, list, status, check, scan, propagate, DEFAULT_HOURS, DEFAULT_QUIET_MINUTES, DEFAULT_IDLE_MINUTES };
