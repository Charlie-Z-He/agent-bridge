'use strict';
// Per-turn model ledger for Codex lines, and the model floor.
//
// Every turn of a Codex thread starts with event_msg task_started (turn_id, turn_attribution.
// turn_trigger: "exec" = headless resume, "queue" = codex queue / the bridge, "composer" = typed in
// the app) and has a turn_context record with the same turn_id (model, effort). The node scans the
// rollouts of the watched lines incrementally and appends one record per finished turn to
// model-ledger.jsonl (append-only), plus one alert per turn below the floor.
//
// Watched lines: every codex line in the control policy's roles (worker, hub = the main thread,
// service), plus modelPolicy.lines. Service lines (role service, plus modelPolicy.serviceLines) may use
// any model; the others need at least modelPolicy.floor (default gpt-6.2-sol at effort high): a model
// ranked higher passes, the same model needs at least that effort. Models not in modelPolicy.ranks are
// "unknown" (alerted, nothing else). Turns before modelPolicy.since (or before the audit first ran)
// are recorded without alerts; modelPolicy.exempt [{line, from, to, reason}] marks turns "exempt".
const fs = require('fs');
const crypto = require('crypto');
const store = require('./store');
const transcripts = require('./transcripts');

const LEDGER = () => store.p('model-ledger.jsonl');
const STATE = () => store.p('model-ledger-state.json');

const DEFAULTS = {
  ranks: { 'gpt-6-luna': 1, 'gpt-5.5': 2, 'gpt-5.6-sol': 2, 'gpt-6-astra': 3, 'gpt-6.1-sol': 3, 'gpt-6.2-sol': 4, 'gpt-6.2-astra': 5 },
  efforts: { none: 0, minimal: 1, low: 2, medium: 3, high: 4, xhigh: 5, max: 6, ultra: 7 },
  floor: { model: 'gpt-6.2-sol', effort: 'high' },
  serviceLines: [],
  lines: [],
  exempt: [],
  since: null,
};
const TRIGGERS = { exec: 'resume', queue: 'queue', composer: 'user', edit_user_message: 'user' };

function policy() {
  const p = store.config().modelPolicy || {};
  return { ...DEFAULTS, ...p, ranks: { ...DEFAULTS.ranks, ...(p.ranks || {}) }, efforts: { ...DEFAULTS.efforts, ...(p.efforts || {}) }, floor: { ...DEFAULTS.floor, ...(p.floor || {}) } };
}

// "openai-apikey/gpt-6.2-astra" counts as gpt-6.2-astra.
const bare = (m) => String(m || '').split('/').pop();

// ok | below | unknown, for a work line; service lines are always ok.
function judge(model, effort, pol, service) {
  if (service) return 'ok';
  const r = pol.ranks[bare(model)]; const floor = pol.ranks[pol.floor.model];
  if (r == null || floor == null) return 'unknown';
  if (r > floor) return 'ok';
  if (r < floor) return 'below';
  const e = pol.efforts[effort]; const fe = pol.efforts[pol.floor.effort];
  if (e == null) return 'unknown';
  return e >= fe ? 'ok' : 'below';
}

// The lines to watch: { 'codex:<id>': { role, service } }, from the policy bound right now (read on
// every scan, so a line added later is picked up): roles, plus lines opened through the control side
// (its openings table: workers, as the control side's own role() has it) and lines that only have specs
// (workers). An explicit role wins.
function lines(pol) {
  const out = {};
  let roles = {}; let extraWorkers = [];
  try {
    const c = require('./controlled');
    const rt = c.runtime();
    if (rt) ({ roles, extraWorkers } = c.readDbFor(rt.db, (db, p) => {
      let opened = [];
      try { opened = db.prepare("SELECT target FROM openings").all().map((r) => r.target); } catch {}
      return { roles: p.roles || {}, extraWorkers: [...opened, ...Object.keys(p.specs || {})] };
    }));
  } catch {}
  for (const [line, role] of Object.entries(roles)) if (/^codex:[\w-]+$/.test(line)) out[line] = { role, service: role === 'service' };
  for (const line of extraWorkers || []) if (/^codex:[\w-]+$/.test(line) && !out[line]) out[line] = { role: 'worker', service: false };
  for (const line of pol.lines || []) if (/^codex:[\w-]+$/.test(line) && !out[line]) out[line] = { role: 'extra', service: false };
  for (const line of pol.serviceLines || []) if (out[line]) out[line].service = true; else if (/^codex:[\w-]+$/.test(line)) out[line] = { role: 'extra', service: true };
  return out;
}

function exemptFor(pol, line, at) {
  const t = Date.parse(at);
  return (pol.exempt || []).find((x) => x.line === line && (!x.from || t >= Date.parse(x.from)) && (!x.to || t <= Date.parse(x.to))) || null;
}

const readState = () => store.readJson(STATE(), { since: null, threads: {}, alerted: {} });

// Read the thread's rollout from where the last scan stopped. A turn still running is read again next
// time (its start offset is kept), so each finished turn is recorded once.
function scanThread(id, st) {
  const file = transcripts.findFile('codex', id);
  if (!file) return { turns: [], open: null };
  let s = st.threads[id] || {};
  if (s.file !== file) s = { file, offset: 0 };
  let size = 0; try { size = fs.statSync(file).size; } catch { return { turns: [], open: null }; }
  if (size < (s.offset || 0)) s = { file, offset: 0 };
  const turns = []; let cur = null; let prev = s.offset || 0; let resumeAt = null;
  const contexts = {};
  const endOff = transcripts.eachRecord(file, (r, lineEnd) => {
    const startOfLine = prev; prev = lineEnd;
    const pl = r.payload || {};
    if (r.type === 'event_msg' && pl.type === 'task_started') {
      const a = pl.turn_attribution || {};
      // a start without an end before the next start (steered into, app crash): keep it as unfinished
      if (cur) { if (!cur.model && cur.turn_id && contexts[cur.turn_id]) Object.assign(cur, contexts[cur.turn_id]); turns.push({ ...cur, ended: null, outcome: 'unfinished' }); }
      cur = { turn_id: pl.turn_id || a.turn_id || null, started: r.timestamp || null, trigger: a.turn_trigger || null, task: null, startOff: startOfLine };
      return;
    }
    if (r.type === 'turn_context') {
      const c = { cwd: pl.cwd || null, model: pl.model || (pl.collaboration_mode && pl.collaboration_mode.settings && pl.collaboration_mode.settings.model) || null,
        effort: pl.effort || (pl.collaboration_mode && pl.collaboration_mode.settings && pl.collaboration_mode.settings.reasoning_effort) || null };
      if (pl.turn_id) contexts[pl.turn_id] = c;
      if (cur && (!pl.turn_id || pl.turn_id === cur.turn_id) && !cur.model) Object.assign(cur, c);
      return;
    }
    if (!cur) return;
    if (r.type === 'response_item' && pl.type === 'message' && pl.role === 'user' && (!cur.task || !cur.redo_of)) {
      const text = (pl.content || []).map((c) => c.text || '').join('\n');
      const m = text.match(/\[agent-bridge:(task_[\w]+)\]/);
      if (m) cur.task = m[1];
      const redo = text.match(/\[model-redo:([\w-]+)\]/);
      if (redo) cur.redo_of = redo[1];
      return;
    }
    if (r.type === 'event_msg' && (pl.type === 'task_complete' || pl.type === 'turn_aborted')) {
      if (!cur.model && cur.turn_id && contexts[cur.turn_id]) Object.assign(cur, contexts[cur.turn_id]);
      turns.push({ ...cur, ended: r.timestamp || null, outcome: pl.type === 'turn_aborted' ? 'aborted' : 'complete' });
      cur = null;
    }
  }, { start: s.offset || 0, filter: (l) => l.includes('"task_started"') || l.includes('"turn_context"') || l.includes('"task_complete"') || l.includes('"turn_aborted"') || l.includes('[agent-bridge:task_') || l.includes('[model-redo:') });
  resumeAt = cur ? cur.startOff : endOff;
  st.threads[id] = { file, offset: resumeAt };
  return { turns, open: cur };
}

// A headless resume carries no task marker: match the bridge task for this thread whose worker
// started within two minutes before the turn did (the closest one).
function taskByTime(index, thread, started) {
  const t0 = Date.parse(started); let best = null;
  for (const t of index()) {
    if (t.thread !== thread) continue;
    const d = t0 - t.started;
    if (d >= -5000 && d <= 120000 && (!best || Math.abs(d) < Math.abs(best.d))) best = { id: t.id, d };
  }
  return best && best.id;
}
function taskIndex() {
  let cache = null;
  return () => {
    if (cache) return cache;
    cache = [];
    let names = []; try { names = fs.readdirSync(store.p('tasks')).filter((n) => /^task_\w+\.json$/.test(n)); } catch {}
    for (const n of names) {
      try {
        const t = JSON.parse(fs.readFileSync(store.p('tasks', n), 'utf8'));
        const started = Date.parse((t.dispatch && t.dispatch.started) || t.created);
        if (t.mode === 'session' && t.to === 'codex' && t.session && t.session.id && started) cache.push({ id: t.id, thread: t.session.id, started });
      } catch {}
    }
    return cache;
  };
}

// The controlled job a bridge task belongs to, if any.
function jobOf(task) {
  if (!task) return null;
  try { const t = store.getTask(task); return (t && t.controlled && t.controlled.id) || null; } catch { return null; }
}

function alert(key, text) {
  let collab = {};
  try { collab = require('./controlled').collaboration(); } catch {}
  const sess = (q) => { const m = /^claude:([\w.-]+)$/.exec(String(q || '')); return m ? m[1] : null; };
  const to = [...new Set([sess(collab.liaison), sess(collab.secretary)].filter(Boolean))];
  for (const s of to) {
    const id = 'msg_model_' + crypto.createHash('sha256').update(JSON.stringify([key, s])).digest('hex').slice(0, 32);
    store.withLock('model-alert', () => {
      if (!store.allMessages().some((m) => m.id === id))
        store.sendMessage({ id, notice: true, from: 'codex', to: 'claude', to_session: s, thread: 'model-audit', body: text });
    });
  }
  return to;
}

// One pass over all watched lines. Returns the new ledger records.
function tick({ now = new Date() } = {}) {
  const pol = policy();
  return store.withLock('model-ledger', () => {
    const st = readState();
    if (!st.since) st.since = pol.since || now.toISOString();
    const since = Date.parse(pol.since || st.since);
    const recs = []; const index = taskIndex();
    for (const [line, info] of Object.entries(lines(pol))) {
      const id = line.slice('codex:'.length);
      let r; try { r = scanThread(id, st); } catch { continue; }
      const seen = [...r.turns.map((t) => ({ ...t, open: false })), ...(r.open && r.open.model ? [{ ...r.open, open: true }] : [])];
      for (const t of seen) {
        if (!t.task && t.trigger === 'exec' && t.started) t.task = taskByTime(index, id, t.started);
        let verdict = judge(t.model, t.effort, pol, info.service);
        const ex = verdict !== 'ok' ? exemptFor(pol, line, t.started) : null;
        if (ex) verdict = 'exempt';
        const rec = { kind: 'turn', at: now.toISOString(), line, thread: id, role: info.role, service: info.service, turn_id: t.turn_id, started: t.started, ended: t.ended || null,
          outcome: t.open ? 'running' : t.outcome, model: t.model || null, effort: t.effort || null, trigger: TRIGGERS[t.trigger] || t.trigger || null,
          task: t.task || null, job: jobOf(t.task), cwd: t.cwd || null, ...(t.redo_of ? { redo_of: t.redo_of } : {}), verdict, ...(ex ? { exempt: ex.reason || true } : {}) };
        const key = `${id}:${t.turn_id || t.started}`;
        // A running turn gets a record when first seen (outcome "running", no end yet); the finished
        // turn is recorded again with its end. Queries show the latest record of each turn.
        st.running = st.running || {};
        if (t.open) { if (!st.running[key]) { fs.appendFileSync(LEDGER(), JSON.stringify(rec) + '\n'); st.running[key] = now.toISOString(); } }
        else { fs.appendFileSync(LEDGER(), JSON.stringify(rec) + '\n'); recs.push(rec); delete st.running[key]; }
        // Alert for turns active at or after "since": also a turn that started earlier and is still running
        // (or ended) after it.
        const active = t.open ? now.getTime() : Date.parse(t.ended || t.started);
        if ((verdict === 'below' || verdict === 'unknown') && active >= since && !st.alerted[key]) {
          st.alerted[key] = now.toISOString();
          const floor = `${pol.floor.model} ${pol.floor.effort}`;
          alert(key, `⚠ 模型低于门槛：${line}（${info.role}）一轮用了 ${t.model || '?'} ${t.effort || '?'}（${verdict === 'unknown' ? '不在档位表里' : `门槛 ${floor}`}）。\n` +
            `轮次 ${t.turn_id || '?'}，开始 ${t.started}${t.open ? '，仍在进行' : `，${t.outcome === 'aborted' ? '已中止' : '已结束'} ${t.ended}`}；来源 ${rec.trigger || '?'}` +
            `${t.task ? `；桥接任务 ${t.task}` : ''}${rec.job ? `；受控单 ${rec.job}` : ''}。\n查账：agent-bridge models ${id} --below`);
        }
      }
    }
    store.writeJsonAtomic(STATE(), st);
    return recs;
  });
}

// After a scan: carry out the model-floor redo (src/remedy.js) for newly finished below-floor turns of
// work lines (after "since", not exempt), unless modelPolicy.autoRollback is false; link redo turns to
// the turn they redo (ledger and control). Each turn is handled once; the outcome goes to the ledger and
// to the liaison and the secretary.
async function remedyAll(recs, { now = new Date() } = {}) {
  const pol = policy();
  const out = [];
  for (const rec of recs) if (rec.redo_of) out.push(linkRedo(rec, now));
  if (pol.autoRollback === false) return out;
  // New below-floor turns join the pending list; a turn whose line is only not idle yet (its transcript
  // was just written) stays there and is tried again on later scans, for up to 30 minutes after it ended.
  const pending = store.withLock('model-ledger', () => {
    const st = readState(); st.pending = st.pending || {}; st.remedied = st.remedied || {};
    for (const rec of recs) {
      const key = `${rec.thread}:${rec.turn_id}`;
      if (rec.redo_of || rec.verdict !== 'below' || rec.service || st.remedied[key] || st.pending[key]) continue;
      if (rec.outcome === 'running' || Date.parse(rec.ended || rec.started) < Date.parse(pol.since || st.since)) continue;
      st.pending[key] = rec;
    }
    store.writeJsonAtomic(STATE(), st);
    return Object.entries(st.pending);
  });
  for (const [key, rec] of pending) {
    const p = require('./remedy').plan(rec);
    if (p.transient && now - Date.parse(rec.ended) < 30 * 60000) continue;
    const fresh = store.withLock('model-ledger', () => {
      const st = readState();
      if (!st.pending || !st.pending[key] || (st.remedied || {})[key]) return false;
      delete st.pending[key]; st.remedied = { ...(st.remedied || {}), [key]: now.toISOString() };
      store.writeJsonAtomic(STATE(), st);
      return true;
    });
    if (!fresh) continue;
    const r = await require('./remedy').run(rec, p);
    const entry = { kind: 'remedy', at: new Date().toISOString(), line: rec.line, thread: rec.thread, turn_id: rec.turn_id, steps: r.steps, done: r.done, blocked: r.blocked, error: r.error };
    fs.appendFileSync(LEDGER(), JSON.stringify(entry) + '\n');
    const said = r.done.map((d) => d.step === 'void' ? `已作废回报 ${d.voided.join('、') || '（无）'}，派工 ${d.jobs.join('、')} 回到待回报`
      : d.step === 'rollback' ? `分支 ${d.branch} 已从 ${d.from.slice(0, 10)} 回到 ${d.to.slice(0, 10)}（${d.commits} 个提交；留档 ${d.ref}，存档 ${d.archive}）`
      : `已重投原${d.job ? `单 ${d.job}` : '输入'}${d.woken ? '并后台唤醒' : ''}`);
    alert(`remedy:${key}`, `${r.error || r.blocked.length ? '⚠' : '↺'} 模型门槛重做 ${rec.line} 轮次 ${rec.turn_id}（${rec.model} ${rec.effort}）：\n` +
      (said.length ? said.map((x) => `- ${x}`).join('\n') + '\n' : '') +
      (r.blocked.length ? `未自动处理：${r.blocked.join('；')}\n` : '') + (r.error ? `中途停止：${r.error}\n` : '') +
      `查账：agent-bridge models ${rec.thread}`);
    out.push(entry);
  }
  return out;
}

function linkRedo(rec, now) {
  const entry = { kind: 'redo-link', at: now.toISOString(), line: rec.line, thread: rec.thread, turn_id: rec.redo_of, redo_turn: rec.turn_id, redo_verdict: rec.verdict };
  try {
    const c = require('./controlled');
    const r = c.call(c.runtime(), 'model-void', { line: rec.line, turn_id: rec.redo_of, redo_turn_id: rec.turn_id }, ['--mode', 'link']);
    entry.control = r.errors ? { error: r.errors } : 'linked';
  } catch (e) { entry.control = { error: e.message.slice(0, 300) }; }
  fs.appendFileSync(LEDGER(), JSON.stringify(entry) + '\n');
  return entry;
}

// Query the ledger: by thread id / prefix / line, only below-floor turns, since a time.
function query({ thread, below = false, since } = {}) {
  let rows = [];
  try { rows = fs.readFileSync(LEDGER(), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch {}
  const id = thread ? String(thread).replace(/^codex:/, '').toLowerCase() : null;
  // the ledger is in UTC: a time given without a zone (2026-12-03T19:00) counts as UTC, not local time
  const t0 = since ? Date.parse(/T\d\d:\d\d(:\d\d(\.\d+)?)?$/.test(since) ? `${since}Z` : since) : null;
  // the latest record of each turn (a running turn is recorded again when it ends)
  const last = new Map();
  rows.forEach((r, i) => { if (r.kind === 'turn') last.set(`${r.thread}:${r.turn_id || r.started}`, i); });
  return rows.filter((r, i) => r.kind === 'turn' && last.get(`${r.thread}:${r.turn_id || r.started}`) === i && (!id || r.thread.startsWith(id)) && (!below || r.verdict === 'below' || r.verdict === 'unknown') && (!t0 || Date.parse(r.started) >= t0));
}

// Every ledger entry about a turn (the turn itself, remedy outcome, redo link).
function history(turnId) {
  let rows = [];
  try { rows = fs.readFileSync(LEDGER(), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch {}
  return rows.filter((r) => r.turn_id === turnId || r.redo_turn === turnId);
}

module.exports = { tick, query, history, remedyAll, judge, policy, lines, DEFAULTS };
