'use strict';
// Expected vs. observed state of Codex threads.
//
// A coordinating Claude conversation (the "liaison") records what it believes each thread is doing
// (working on X / waiting for Y / idle / blocked). A script check reads the thread's transcript and
// the bridge queue and compares. When they disagree, the notify session is told once, in one
// message per check that lists every thread with a new disagreement.
//
// Rules (minutes configurable in config.json):
//   working, but no turn running for expectIdleMinutes (10) and nothing queued for it → ⚠ stalled
//   waiting / idle / blocked, but a turn is running                                   → ℹ (shown only)
//   a turn is running and a bridge message for it waited expectQueueMinutes (30)       → ⚠ queue_stuck
//   past the expectation's "until"                                                    → ⚠ overdue
// Codex threads on this machine only.
const store = require('./store');
const transcripts = require('./transcripts');

const STATES = ['working', 'waiting', 'idle', 'blocked'];
const FILE = () => store.p('expectations.json');
const SEEN = () => store.p('expect-notified.json');

function load() {
  const d = store.readJson(FILE(), {});
  return { notify_session: d.notify_session || null, also: d.also || [], secretary: d.secretary || null, threads: d.threads || {} };
}
function save(d) { store.writeJsonAtomic(FILE(), d); }
function cfgNum(k, def) { const c = store.readJson(store.p('config.json'), {}); return typeof c[k] === 'number' ? c[k] : def; }

// "3h", "90m", "2d", a plain number (hours) or an ISO time → ISO time, or null.
function parseUntil(v, now = Date.now()) {
  if (v == null || v === '' || v === true) return null;
  const m = String(v).trim().match(/^(\d+(?:\.\d+)?)\s*([mhd]?)$/i);
  if (m) {
    const n = parseFloat(m[1]); const u = (m[2] || 'h').toLowerCase();
    return new Date(now + n * (u === 'm' ? 60e3 : u === 'd' ? 864e5 : 36e5)).toISOString();
  }
  const t = Date.parse(v);
  if (Number.isNaN(t)) throw new Error(`cannot read until "${v}" (use e.g. 90m, 3h, 2d or an ISO time)`);
  return new Date(t).toISOString();
}

function resolveThread(thread) {
  if (!thread) throw new Error('thread is required');
  const id = String(thread).replace(/^codex:\/\/threads\//, '').trim();
  try { return transcripts.sessionInfo('codex', { id }).id; } catch { return id; }
}

let titleCache = null; let titleAt = 0;
function titleOf(id) {
  if (!titleCache || Date.now() - titleAt > 60e3) {
    titleCache = new Map(); titleAt = Date.now();
    try {
      const raw = require('fs').readFileSync(require('path').join(process.env.CODEX_HOME || require('path').join(require('os').homedir(), '.codex'), 'session_index.jsonl'), 'utf8');
      for (const l of raw.split('\n')) { try { const r = JSON.parse(l); if (r.id && r.thread_name) titleCache.set(r.id, r.thread_name); } catch {} }
    } catch {}
  }
  return titleCache.get(id) || null;
}

// A task that may be gone (deleted by hand, copied data): null instead of throwing, so one broken
// entry cannot silence every other await / expectation.
function taskOrNull(id) { try { return store.getTask(id); } catch { return null; } }
function requireOwner(actor,owner) {
  if (require('./controlled').rolesOn() && actor!==owner && !require('./controlled').isMonitorAdmin('claude:'+actor))
    throw Error('需要监测管理权限：该条目不属于调用方');
}
// by is the registered secretary (expect secretary, or collaboration.secretary of the control policy)
// and owner is one of the sessions it serves (notify_session, also).
function servedBySecretary(by, owner) {
  if (!by || !owner) return false;
  const d = load();
  if (!liaisonSessions(d).includes(owner)) return false;
  try { return require('./controlled').collaboration().secretary === `claude:${by}`; } catch { return false; }
}
function set({ thread, state, note, waiting_for, until, by_session, actor=by_session, auto = false, task_id = null, now = Date.now() }) {
  if (!STATES.includes(state)) throw new Error(`state must be one of ${STATES.join(', ')}`);
  const id = resolveThread(thread);
  return store.withLock('expectations',()=>{
    const d=load();
    if (d.threads[id]) requireOwner(actor,d.threads[id].set_by);
    requireOwner(actor,by_session);
    const e = { thread: id, state, note: note || null, waiting_for: waiting_for || null, until: parseUntil(until, now), set_by: by_session || null, set_at: new Date(now).toISOString(), auto: !!auto };
    if (task_id) {
      const previous = d.threads[id];
      e.auto_tasks = {};
      for (const [id,note] of Object.entries(previous?.auto_tasks || {})) {
        if (['open','running'].includes(taskOrNull(id)?.status)) e.auto_tasks[id]=note;
      }
      e.auto_tasks[task_id]=e.note;
      const current=taskOrNull(task_id);
      if (!current || current.status === 'cancelled') return previous;
    }
    d.threads[id] = e; save(d);
    return e;
  });
}
function clear(thread,actor) {
  const id = resolveThread(thread);
  return store.withLock('expectations',()=>{
    const d = load(); const had = !!d.threads[id];
    if (had) requireOwner(actor,d.threads[id].set_by);
    delete d.threads[id]; save(d);
    const seen = store.readJson(SEEN(), {}); delete seen[id]; try { store.writeJsonAtomic(SEEN(), seen); } catch {}
    return { thread: id, cleared: had };
  });
}
function setNotify(session, also) { return store.withLock('expectations',()=>{ const d = load(); d.notify_session = session || null; if (also !== undefined) d.also = (also || []).filter(Boolean); save(d); return d.notify_session; }); }
function setSecretary(session) { return store.withLock('expectations',()=>{ const d = load(); d.secretary = session || null; save(d); return d.secretary; }); }
// The liaison's conversations: the notify session and its other ids (an older conversation it took over from).
function liaisonSessions(d = load()) { return [d.notify_session, ...(d.also || [])].filter(Boolean); }
function list() { return Object.values(load().threads); }

// A conversation that uses expectations (it set one, or is the notify target).
function usesExpect(session) {
  if (!session) return false;
  const d = load();
  return liaisonSessions(d).includes(session) || Object.values(d.threads).some((e) => e.set_by === session);
}
// Called when a Claude conversation sends a bridge message into a Codex thread.
function autoWorking({ thread, from_session, message, task_id }) {
  if (!usesExpect(from_session)) return null;
  const first = String(message || '').replace(/\s+/g, ' ').trim().slice(0, 60);
  const prev = load().threads[thread];
  return set({ thread, state: 'working', note: `投件：${first}${String(message || '').length > 60 ? '…' : ''}`, until: prev && prev.state === 'working' ? prev.until : null, by_session: from_session, auto: true, task_id });
}

// What the thread is doing now (script check: transcript + bridge queue).
function observe(id, now = Date.now()) {
  const o = { running: false, open_turn: false, last_activity: null, quiet_minutes: null, queued: 0, queued_oldest_minutes: null, delivering: null, error: null };
  try {
    const info = transcripts.sessionInfo('codex', { id });
    o.last_activity = info.updated;
    o.quiet_minutes = Math.round((now - Date.parse(info.updated)) / 60e3);
    o.open_turn = !!info.open_turn;
    // An unfinished turn untouched for a long time was most likely interrupted.
    o.running = o.open_turn && o.quiet_minutes < cfgNum('expectStaleTurnMinutes', 60);
  } catch (e) { o.error = e.message; }
  let oldest = null;
  const items = store.listTasks({ status: 'open,running,awaiting_report', limit: 1e6, includeDeliveries: true })
    .filter(t=>t.mode==='session' && t.session?.id===id && !t.merged_into);
  for (const t of require('./controlled').views(items)) {
    if (t.status === 'report_received') continue;
    if (t.status === 'awaiting_report') { o.awaiting_report=t.id; o.report_order=(t.controlled && t.controlled.id) || t.id; o.handed_off_at=(t.dispatch && t.dispatch.handed_off_at) || null; continue; }
    const d = t.dispatch || {};
    let since = null;
    if (t.status === 'open') since = t.created;                          // waiting in the bridge queue
    else if (d.queued && !d.turn_started) since = d.queued;               // in Codex's own queue, not started
    else { o.delivering = t.id; continue; }                               // being delivered / its turn runs
    o.queued++;
    if (since && (!oldest || since < oldest)) oldest = since;
  }
  if (oldest) o.queued_oldest_minutes = Math.round((now - Date.parse(oldest)) / 60e3);
  return o;
}

// aw: the awaited questions into this thread asked since the expectation was set (with reply/delivery).
function compare(e, o, now = Date.now(), aw = []) {
  const out = [];
  const idleMin = cfgNum('expectIdleMinutes', 10); const queueMin = cfgNum('expectQueueMinutes', 30);
  const finMin = cfgNum('expectFinishedMinutes', 1);
  if (o.error) { out.push({ level: 'alert', code: 'unreadable', text: `读不到线程记录：${o.error}` }); return out; }
  // Expected working, but the thread has finished a turn since then and stopped: it answered (or
  // gave up). Reported after expectFinishedMinutes (1), not the long idle threshold.
  const finished = !o.awaiting_report && e.state === 'working' && !o.running && !o.open_turn && !o.queued && !o.delivering &&
    o.last_activity && o.last_activity > e.set_at && o.quiet_minutes >= finMin;
  if (finished) {
    const replied = aw.filter((x) => x.reply);
    const undelivered = replied.filter((x) => !x.delivered);
    if (replied.length && !undelivered.length) {
      out.push({ level: 'info', code: 'finished_delivered', text: `预期在办，线程已答完转空闲（静默 ${o.quiet_minutes} 分钟）；答复已送达联络线` + (e.auto ? '，预期将自动改为 idle' : '，请更新预期') });
    } else {
      out.push({ level: 'alert', code: 'finished', undelivered: undelivered.map((x) => x.reply.msg_id),
        text: `预期在办，但线程已答完转空闲（静默 ${o.quiet_minutes} 分钟）` + (undelivered.length ? `；答复 ${undelivered.map((x) => x.reply.msg_id).join('、')} 还没送达联络线` : replied.length ? '' : '；没有找到给联络线的答复') });
    }
  } else if (!o.awaiting_report && e.state === 'working' && !o.running && !o.queued && o.quiet_minutes >= idleMin) {
    out.push({ level: 'alert', code: 'stalled', text: `预期在办，但已 ${o.quiet_minutes} 分钟没有在跑的轮次，队列也是空的${o.open_turn ? '（有一轮未结束，但很久没动，可能已中断）' : ''}` });
  }
  // A controlled order was handed over and the thread has since finished a turn and stopped, but the
  // control DB has no final report yet. The worker cannot say so by message, so this is the only
  // signal that a report file is ready to collect, or that the thread stopped without filing one.
  // Whatever the registered expectation says; keyed by the order, so every order is told once.
  if (o.awaiting_report && !o.running && !o.open_turn && !o.delivering && o.last_activity &&
      (!o.handed_off_at || o.last_activity > o.handed_off_at) && o.quiet_minutes >= finMin) {
    out.push({ level: 'alert', code: `report_due:${o.report_order}`, report_due: o.report_order,
      text: `已派受控单 ${o.report_order} 的线程已停（静默 ${o.quiet_minutes} 分钟），控制库尚未收到最终回报；请到该线登记的证据目录收件，没有回报文件则按未交回报处理` });
  }
  if (e.state !== 'working' && o.running) out.push({ level: 'info', code: 'running', text: `预期${e.state}，实际有一轮在跑` });
  if (o.running && o.queued && o.queued_oldest_minutes >= queueMin) {
    out.push({ level: 'alert', code: 'queue_stuck', text: `线程一直在跑，发给它的 ${o.queued} 条消息最久已排队 ${o.queued_oldest_minutes} 分钟；可考虑推入原生队列（agent-bridge queue push / bridge_queue push_native）` });
  }
  if (e.until && now >= Date.parse(e.until)) out.push({ level: 'alert', code: 'overdue', text: `已过预期复查时间 ${e.until.slice(0, 16).replace('T', ' ')}（UTC），请复查` });
  return out;
}

function status({ now = Date.now() } = {}) {
  const d = load();
  let awaits = [];
  try { awaits = refreshAwaits(now); } catch {}
  // A thread holding a handed-over controlled order is checked even when nobody registered an
  // expectation for it: the order itself is the expectation.
  const entries = Object.values(d.threads);
  try {
    for (const t of store.listTasks({ status: 'awaiting_report', limit: 1e6, includeDeliveries: true })) {
      const id = t.mode === 'session' && t.controlled && t.session && t.session.id;
      if (!id || entries.some((e) => e.thread === id)) continue;
      const at = (t.dispatch && t.dispatch.handed_off_at) || t.created;
      entries.push({ thread: id, state: 'working', note: `受控派工 ${t.controlled.id}`, set_at: at, set_by: null, auto: true, until: null });
    }
  } catch {}
  return entries.map((e) => {
    const o = observe(e.thread, now);
    const aw = awaits.filter((x) => x.thread === e.thread && (e.auto_tasks ? Object.hasOwn(e.auto_tasks,x.task_id) : x.asked_at >= e.set_at));
    return { thread: e.thread, title: titleOf(e.thread), expected: e, observed: o, awaits: aw.map(x=>({task_id:x.task_id,state:x.queue_state})), findings: compare(e, o, now, aw.filter(x=>!x.invalid && x.queue_state!=='已撤回')) };
  });
}

// Run the check; notify about new disagreements. Returns { checked, notified: [threads], to }.
function check({ now = Date.now(), send = true } = {}) {
  const d = load();
  const rows = status({ now });
  // An automatic "working" (set when the liaison sent the question) whose answer reached the
  // liaison: the thread is done, so the expectation becomes idle by itself.
  if (send) {
    for (const r of rows) {
      if (r.expected.auto && r.findings.some((f) => f.code === 'finished_delivered')) {
        try { set({ thread: r.thread, state: 'idle', note: '答复已送达联络线，自动改为空闲', by_session: r.expected.set_by, auto: true, now }); } catch {}
      }
    }
  }
  const seen = store.readJson(SEEN(), {});
  const next = {}; const fresh = [];
  for (const r of rows) {
    const alerts = r.findings.filter((f) => f.level === 'alert');
    if (!alerts.length) continue;
    const key = `${r.expected.set_at}|${alerts.map((a) => a.code).sort().join(',')}`;
    next[r.thread] = seen[r.thread] && seen[r.thread].key === key ? seen[r.thread] : { key, at: new Date(now).toISOString(), notified: false };
    if (!next[r.thread].notified) fresh.push(r);
  }
  // A "finished" whose only news is an undelivered reply that the await reminder sends now anyway:
  // leave it to that reminder (one message instead of two).
  let dueReplies = new Set();
  try { dueReplies = new Set(awaitFindings(now).filter((f) => f.code === 'undelivered' && f.due && !(f.reminded && f.reminded.undelivered)).map((f) => f.reply.msg_id)); } catch {}
  for (let i = fresh.length - 1; i >= 0; i--) {
    const al = fresh[i].findings.filter((f) => f.level === 'alert');
    if (al.every((f) => f.code === 'finished' && f.undelivered && f.undelivered.length && f.undelivered.every((m) => dueReplies.has(m)))) {
      next[fresh[i].thread].notified = send; fresh.splice(i, 1);
    }
  }
  // Group by who is told: the notify session, else whoever set the expectation.
  const groups = new Map();
  for (const r of fresh) {
    const to = d.notify_session || r.expected.set_by || null;
    if (!groups.has(to)) groups.set(to, []);
    groups.get(to).push(r);
  }
  if (send) {
    for (const [to, rs] of groups) {
      const lines = rs.map((r) => {
        const due = r.findings.filter((f) => f.report_due).map((f) => f.report_due);
        if (require('./controlled').rolesOn()) return due.length
          ? `- ${r.thread}：已派受控单 ${due.join('、')} 的线程已停，尚未收到最终回报，请收件。`
          : `- ${r.thread}：实测与登记预期不符，请查看状态。`;
        const e = r.expected; const o = r.observed;
        return `- ${r.title ? `「${r.title}」` : ''}(${r.thread})\n` +
          `  联络线预期：${e.state}${e.waiting_for ? `（等 ${e.waiting_for}）` : ''}${e.note ? ` — ${e.note}` : ''}${e.auto ? '（投件时自动登记）' : ''}，登记于 ${e.set_at.slice(0, 16).replace('T', ' ')}\n` +
          `  实测：${o.running ? '在跑' : '空闲'}，静默 ${o.quiet_minutes ?? '?'} 分钟${o.queued ? `，队列 ${o.queued} 条（最久 ${o.queued_oldest_minutes} 分钟）` : ''}\n` +
          r.findings.filter((f) => f.level === 'alert').map((f) => `  ⚠ ${f.text}`).join('\n');
      });
      store.sendMessage({ notice: true,
        from: 'codex', to: 'claude', to_session: to || undefined, thread: 'expect-check',
        body: `⚠ 线程状态与联络线预期不一致（${rs.length} 个线程）：\n\n${lines.join('\n')}\n\n` +
          `核实后请更新预期（agent-bridge expect set <线程> --state … / bridge_expect），或清除（expect clear）。同一不一致只通知一次，预期或检查结果变化后才会再通知。`,
      });
      // The liaison may not see its inbox: the secretary is asked to wake it.
      if (d.secretary) {
        store.sendMessage({ notice: true, from: 'codex', to: 'claude', to_session: d.secretary, thread: 'expect-remind',
          body: `[agent-bridge 提醒→联络线 ${to}] 线程状态与联络线预期不一致，请用 Claude 会话消息（SendMessage）转告联络线：\n\n${lines.join('\n')}` });
      }
      for (const r of rs) next[r.thread].notified = true;
    }
  }
  try { store.writeJsonAtomic(SEEN(), next); } catch {}
  let reminded = [];
  if (send) { try { reminded = remindAwaits(now); } catch (e) { if (process.env.AB_DEBUG) console.error(e); } }
  return { checked: rows.length, notified: send ? fresh.map((r) => r.thread) : [], would_notify: send ? undefined : fresh.map((r) => r.thread), reminded };
}

function render(rows, awaitsF) {
  if (!awaitsF) {
    const open = refreshAwaits().filter(x => !x.delivered && x.queue_state!=='已撤回');
    const findings = new Map(awaitFindings(Date.now(),open).map(f=>[f.task_id,f]));
    awaitsF = open.map(x=>findings.get(x.task_id) || x);
  }
  const aw = (f) => `${f.code === 'undelivered' ? '📭' : '⏳'} ${f.text || f.queue_state}；问题「${f.question}」 [${f.queue_state}] ${f.task_id}`;
  const onThreads = new Set(rows.map((r) => r.thread));
  const loose = awaitsF.filter((f) => !onThreads.has(f.thread));
  const tail = loose.length ? `\n\n等答复（不在预期里的线程）：\n${loose.map((f) => `  ${f.thread}  ${aw(f)}`).join('\n')}` : '';
  if (!rows.length) return '(no expectations recorded; agent-bridge expect set <thread> --state working|waiting|idle|blocked)' + tail;
  return rows.map((r) => {
    const e = r.expected; const o = r.observed;
    const mine = awaitsF.filter((f) => f.thread === r.thread);
    const mark = r.findings.some((f) => f.level === 'alert') ? '⚠' : r.findings.length ? 'ℹ' : '✓';
    return `${mark} ${r.title ? `${r.title}  ` : ''}${r.thread}\n` +
      `    联络线预期 | ${e.state}${e.waiting_for ? ` (等 ${e.waiting_for})` : ''}${e.note ? ` — ${e.note}` : ''}${e.until ? `  复查 ${e.until.slice(0, 16).replace('T', ' ')}Z` : ''}${e.auto ? '  [自动]' : ''}  @${e.set_at.slice(5, 16).replace('T', ' ')}Z\n` +
      `    实测       | ${o.error ? `读不到：${o.error}` : `${o.running ? '在跑' : o.open_turn ? '有未结束的一轮（久未动）' : '空闲'}，静默 ${o.quiet_minutes} 分钟${o.queued ? `，队列 ${o.queued} 条（最久 ${o.queued_oldest_minutes} 分钟）` : ''}${o.delivering ? `，投递中 ${o.delivering}` : ''}${o.awaiting_report ? `，已交接、等文件回报 ${o.awaiting_report}` : ''}`}\n` +
      (r.findings.length ? r.findings.map((f) => `    判定       | ${f.level === 'alert' ? '⚠' : 'ℹ'} ${f.text}`).join('\n') : '    判定       | 一致') + '\n' +
      `    未送达答复 | ${mine.length ? mine.map(aw).join('\n               | ') : '无'}`;
  }).join('\n') + tail;
}

// ---------------------------------------------------------------------------------------------
// Awaited replies: a question the liaison sent into a thread and marked "expect a reply".
// The reply is matched (same task id, or a later message from that thread to one of the liaison's
// sessions), and then must be confirmed as having reached the liaison itself — not just read by a
// listener the secretary runs on its behalf. Only these count as delivered:
//   inbox     the liaison's own conversation read it with bridge_inbox (judged by the session of the
//             process making the call, not the session it reads for)
//   listen    a listener running inside the liaison's own conversation showed it
//   tool      the question waited for the reply and got it as the tool result
//   hook      the UserPromptSubmit hook put the reply into the liaison's prompt
//   handed    someone (the secretary) passed it on and recorded that: agent-bridge handed <msg> --to <s>
//   manual    the liaison recorded it: agent-bridge expect got <msg|task>
// Reminders (once each): reply here but not delivered after expectReplyDeliverMinutes (10); the
// thread stopped expectReplyStopMinutes (15) ago and no reply. They go to the secretary (to wake
// the liaison with a session message) and show in the liaison's prompt through the hook.
const AWAITS = () => store.p('expect-awaits.json');
const RECEIPTS = () => store.p('expect-receipts.json');
const loadAwaits = () => store.readJson(AWAITS(), []);
const saveAwaits = (a) => store.writeJsonAtomic(AWAITS(), a);

// remote = { host, to }: the question was sent into a session on another machine (the task lives
// there, not here). The reply still arrives in this machine's messages, so it is matched by task id
// and the sending host; the other machine's thread cannot be observed from here.
function awaitReply({ task_id, thread, asked_by, question, remote = null, now = Date.now() }) {
  if (remote && !remote.host) throw new Error('remote await needs a host');
  const t = remote ? { from_session: asked_by, created: new Date(now).toISOString(), details: question } : store.getTask(task_id);
  if (!t) throw new Error(`unknown task ${task_id}`);
  return store.withLock('expect-awaits',()=>{
    const prev=loadAwaits();
    const existing=prev.find(x=>x.task_id===task_id);
    if(existing) requireOwner(asked_by,existing.asked_by);
    const a = prev.filter((x) => x.task_id !== task_id);
    if (!remote && require('./controlled').rolesOn()) requireOwner(asked_by,t.from_session);
    const q = String(question || t.details || t.title || '').replace(/\s+/g, ' ').trim();
    const rec = { task_id, thread: thread || (t.session && t.session.id) || null, asked_by: asked_by || t.from_session || null, asked_at: t.created || new Date(now).toISOString(), question: q.length > 80 ? `${q.slice(0, 80)}…` : q, reply: null, delivered: null, reminded: {} };
    if (remote) rec.remote = { host: String(remote.host).toLowerCase(), to: remote.to || null };
    a.push(rec); saveAwaits(a);
    return rec;
  });

}

// Record that messages reached a conversation (how: inbox/listen/hook/handed/manual/tool).
function noteDelivered(msgIds, { how, by, to }) {
  if (!msgIds || !msgIds.length) return 0;
  return store.withLock('expect-receipts',()=>{
    const r = store.readJson(RECEIPTS(), {});
    let n = 0;
    for (const id of msgIds) { if (!r[id]) { r[id] = { how, by: by || null, to: to || null, at: store.now() }; n++; } }
    if (n) {
      // keep the file small: drop receipts older than 7 days
      const cut = Date.now() - 7 * 864e5;
      for (const [k, v] of Object.entries(r)) if (Date.parse(v.at) < cut) delete r[k];
      store.writeJsonAtomic(RECEIPTS(), r);
    }
    return n;
  });

}
// A read by `reader` (the session of the process doing the reading) of messages addressed to other
// sessions counts only when the reader IS the addressee (or another id of the liaison).
function noteRead(msgs, reader, how) {
  if (!reader) return 0;
  const lia = liaisonSessions();
  const mine = msgs.filter((m) => m.to_session && (m.to_session === reader || (lia.includes(reader) && lia.includes(m.to_session))));
  return noteDelivered(mine.map((m) => m.id), { how, by: reader, to: reader });
}

// Fill in replies and delivery for the open awaits. Returns the awaits.
function refreshAwaits(now = Date.now()) {
  return store.withLock('expect-awaits',()=>refreshAwaitsLocked(now));
}
function refreshAwaitsLocked(now) {
  const a = loadAwaits();
  if (!a.length) return a;
  const receipts = store.readJson(RECEIPTS(), {});
  const msgs = store.allMessages();
  for (const x of a) {
    if (x.remote) {
      delete x.invalid; // an older process (no remote awaits) marks these "task missing"
      const exactR = (m) => m.task_id === x.task_id && String(m.from_host || '').toLowerCase() === x.remote.host &&
        (!m.from_session || !x.thread || m.from_session === x.thread) && m.to_session === x.asked_by;
      if (x.reply && !msgs.some((m) => m.id === x.reply.msg_id && exactR(m))) { x.reply = null; x.delivered = null; x.reminded = {}; }
      if (!x.reply) {
        const m = msgs.find(exactR);
        if (m) x.reply = { msg_id: m.id, at: m.ts, to_session: m.to_session || null, preview: m.body.replace(/\s+/g, ' ').slice(0, 120) };
      }
      x.queue_state = x.reply ? '已答' : `跨机等待（${x.remote.host}）`;
      if (x.reply && !x.delivered && receipts[x.reply.msg_id]) x.delivered = receipts[x.reply.msg_id];
      continue;
    }
    const task = taskOrNull(x.task_id);
    // Its task is gone: this entry cannot be matched any more; mark it, keep going with the others.
    if (!task) { x.invalid = 'task missing'; x.queue_state = '任务记录缺失'; continue; }
    delete x.invalid;
    const exact = (m) => m.task_id === x.task_id && m.from === task.to && m.to === task.from &&
      (!m.from_session || m.from_session === x.thread) && m.to_session === x.asked_by;
    if (x.reply && !msgs.some((m) => m.id === x.reply.msg_id && exact(m))) {
      x.reply = null; x.delivered = null; x.reminded = {};
    }
    if (!x.reply) {
      const m = msgs.find(exact);
      if (m) {
        x.reply = { msg_id: m.id, at: m.ts, to_session: m.to_session || null, preview: m.body.replace(/\s+/g, ' ').slice(0, 120) };
        // The sender waited and got it as the tool result.
        if (m.acked_by && m.acked_by.includes(x.asked_by || '')) x.delivered = { how: 'tool', by: x.asked_by, at: m.ts };
      }
    }
    x.queue_state = task.status==='cancelled' ? '已撤回' : x.reply ? '已答' : taskStage(task);
    if (x.reply && !x.delivered && receipts[x.reply.msg_id]) x.delivered = receipts[x.reply.msg_id];
  }
  // Drop settled ones after a day, unsettled after a week.
  const keep = a.filter((x) => now - Date.parse(x.delivered ? x.delivered.at : x.asked_at) < (x.delivered ? 864e5 : 7 * 864e5));
  saveAwaits(keep);
  return keep;
}

function taskStage(t) {
  if (t?.status === 'cancelled') return '已撤回';
  if (t?.status === 'failed') return '失败';
  return t && ((t.queued && !t.dequeued) || (t.dispatch?.queued && !t.dispatch.turn_started)) ? '排队中' : '处理中';
}
function otherPending(t) {
  return store.listTasks({ status:'open,running', limit:1e6, includeDeliveries:true })
    .filter(x => x.id !== t.id && x.mode === 'session' && x.from === t.from && x.from_session === t.from_session &&
                 x.to === t.to && x.session?.id === t.session?.id && !x.no_reply_relay)
    .map(x => ({task_id:x.id, state:taskStage(x)}));
}
function listenedFor(sessions) {
  const ss = sessions.filter(Boolean);
  try { return store.listListeners('claude').some((l) => ss.includes(l.session)); } catch { return true; }
}

// What is wrong with each open await now: reply undelivered / thread stopped without a reply.
function awaitFindings(now = Date.now(), rows = refreshAwaits(now)) {
  const deliverMin = cfgNum('expectReplyDeliverMinutes', 10); const stopMin = cfgNum('expectReplyStopMinutes', 15);
  const out = [];
  for (const x of rows) {
    if (x.delivered || x.invalid) continue;
    // A withdrawn (cancelled) question stays in the history only: no reminder, also not for an answer cached earlier.
    if (taskOrNull(x.task_id)?.status === 'cancelled') continue;
    if (x.reply) {
      const ageMs = now - Date.parse(x.reply.at); const age = Math.round(ageMs / 60e3);
      // Nobody listens for the liaison (no listener of its own, none the secretary runs for it):
      // the reply just sits in the inbox, so remind after expectReplyNoListenerMinutes (1).
      const listened = listenedFor([x.reply.to_session, x.asked_by, ...liaisonSessions()]);
      const grace = listened ? deliverMin : Math.min(deliverMin, cfgNum('expectReplyNoListenerMinutes', 1));
      out.push({ ...x, code: 'undelivered', due: ageMs >= grace * 60e3, text: `答复已到 ${age} 分钟仍未送达联络线（${x.reply.msg_id}${listened ? '' : '，联络线没有监听'}）` });
      continue;
    }
    if (x.remote) {
      // The other machine's thread cannot be observed from here: remind once when nothing came back in time.
      const waited = Math.round((now - Date.parse(x.asked_at)) / 60e3);
      if (waited >= cfgNum('expectRemoteNoReplyMinutes', 30)) out.push({ ...x, code: 'no_reply', due: true, text: `发往 ${x.remote.host} 已 ${waited} 分钟，没有对应答复（问题任务 ${x.task_id}；可用 bridge_task_get 带 host 查看）` });
      continue;
    }
    const t = taskOrNull(x.task_id);
    if (t && ['open', 'running'].includes(t.status)) continue; // still being delivered / answered
    const o = x.thread ? observe(x.thread, now) : null;
    if (o && !o.running && !o.queued && o.quiet_minutes >= stopMin) {
      out.push({ ...x, code: 'no_reply', due: true, text: `线程已停 ${o.quiet_minutes} 分钟，没有对应答复（问题任务 ${x.task_id}${t ? `，${t.status}` : ''}）` });
    }
  }
  return out;
}

const FU_REMINDED = () => store.p('expect-followups-reminded.json');
function remindAwaits(now = Date.now()) {
  const d = load();
  const due = awaitFindings(now).filter((f) => f.due && !(f.reminded && f.reminded[f.code]));
  // Follow-ups to the liaison still unseen after expectReplyDeliverMinutes: remind once each.
  const lia0 = liaisonSessions(d)[0];
  const fuRem = store.readJson(FU_REMINDED(), {});
  const fuDue = lia0 ? followups(lia0, now).filter((m) => !fuRem[m.id] && now - Date.parse(m.ts) >= cfgNum('expectReplyDeliverMinutes', 10) * 60e3) : [];
  if (!due.length && !fuDue.length) return [];
  const to = lia0 || due[0].asked_by;
  const lines = due.map((f) => require('./controlled').rolesOn()
    ? `- ${f.task_id}：请核对派工回执。`
    : `- 问题「${f.question}」（${f.task_id}，线程 ${f.thread}）\n  ${f.code === 'undelivered' ? `答复 ${f.reply.msg_id}：${f.reply.preview}` : f.text}`);
  for (const m of fuDue) lines.push(`- 追加消息 ${m.id}（${m.task_id || m.thread || ''}${m.from_host ? `，来自 ${m.from_host}` : ''}）：对方在第一次答复后又发来消息，联络线还没看到。`);
  if (fuDue.length) {
    for (const m of fuDue) fuRem[m.id] = new Date(now).toISOString();
    const cut = now - 7 * 864e5;
    for (const [k, v] of Object.entries(fuRem)) if (Date.parse(v) < cut) delete fuRem[k];
    store.writeJsonAtomic(FU_REMINDED(), fuRem);
  }
  if (d.secretary) {
    store.sendMessage({ notice: true,
      from: 'codex', to: 'claude', to_session: d.secretary, thread: 'expect-remind',
      body: `[agent-bridge 提醒→联络线 ${to}] 下面的答复联络线还没收到（或线程停了没答复）。请用 Claude 会话消息（SendMessage）把内容转给联络线，转完对每条答复运行：agent-bridge handed <msg_id> --to ${to}\n\n${lines.join('\n')}`,
    });
  }
  // Also into the liaison's inbox: its prompt hook shows these even if nobody wakes it.
  store.sendMessage({ notice: true, from: 'codex', to: 'claude', to_session: to || undefined, thread: 'expect-remind', body: `⏳ 等答复提醒：\n\n${lines.join('\n')}` });
  store.withLock('expect-awaits',()=>{
    const a = loadAwaits();
    for (const f of due) { const x = a.find((y) => y.task_id === f.task_id); if (x) { x.reminded = { ...(x.reminded || {}), [f.code]: new Date(now).toISOString() }; } }
    saveAwaits(a);
  });
  return [...due.map((f) => f.task_id), ...fuDue.map((m) => m.id)];
}

// Follow-ups: after the first answer, the asked conversation (also on another machine) may send more
// ("sent a follow-up", e.g. the finished work). No await covers them, so they used to sit silently in
// the inbox. Undelivered follow-ups to `session` (or, for a liaison id, to any liaison id) from the
// last two days, newest last.
const FOLLOWUP = /^💬 \S+ sent a follow-up in its session /;
function followups(session, now = Date.now()) {
  if (!session) return [];
  const lia = liaisonSessions();
  const receipts = store.readJson(RECEIPTS(), {});
  const mine = (to) => to === session || (lia.includes(session) && lia.includes(to));
  return store.allMessages().filter((m) => m.reply_relay && m.to_session && mine(m.to_session) &&
    FOLLOWUP.test(String(m.body || '')) && !receipts[m.id] && now - Date.parse(m.ts) < 2 * 864e5);
}
// For the UserPromptSubmit hook of `session`: the undelivered replies, in full (cut), and the
// threads that stopped without answering. Showing a reply here delivers it.
function hookText(session, now = Date.now()) {
  if (!session) return '';
  const lia = liaisonSessions();
  const mineAwait = (f) => f.asked_by === session || lia.includes(session);
  const fs_ = awaitFindings(now).filter(mineAwait);
  const fu = followups(session, now).filter((m) => require('./controlled').allowedInto('claude', session, m));
  if (!fs_.length && !fu.length) return '';
  const cut = (m) => (m.body.length > 1500 ? `${m.body.slice(0, 600)}\n…[${m.body.length - 1500} chars omitted; bridge_thread ${m.id}]…\n${m.body.slice(-900)}` : m.body);
  const fuText = fu.slice(-5).map((m) => `--- 追加消息 ${m.id}（${m.task_id || m.thread || ''}，${m.ts}${m.from_host ? `，来自 ${m.from_host}` : ''}）\n${cut(m)}`);
  const fuShown = fu.slice(-5).map((m) => m.id);
  const fuMore = fu.length > 5 ? `\n\n…还有 ${fu.length - 5} 条追加消息：bridge_inbox` : '';
  if (!fs_.length) {
    noteDelivered(fuShown, { how: 'hook', by: session, to: session });
    return `[agent-bridge] 新到的追加消息（对方在第一次答复之后又发来的）：\n\n${fuText.join('\n\n')}${fuMore}`;
  }
  const byId = new Map(store.allMessages().map((m) => [m.id, m]));
  const parts = []; const shown = [...fuShown];
  parts.push(...fuText);
  for (const f of fs_.slice(0, 5)) {
    if (f.code === 'undelivered') {
      const m = byId.get(f.reply.msg_id);
      // Managed channel: a reply this conversation may not receive is not shown here either.
      if (m && !require('./controlled').allowedInto('claude', session, m)) continue;
      const body = m ? (m.body.length > 1500 ? `${m.body.slice(0, 600)}\n…[${m.body.length - 1500} chars omitted; bridge_thread ${m.id}]…\n${m.body.slice(-900)}` : m.body) : f.reply.preview;
      parts.push(`--- 答复 ${f.reply.msg_id}（问题「${f.question}」，${f.task_id}，${f.reply.at}）\n${body}`);
      shown.push(f.reply.msg_id);
    } else parts.push(`--- ⏳ ${f.text}；问题「${f.question}」`);
  }
  noteDelivered(shown, { how: 'hook', by: session, to: session });
  return `[agent-bridge] 你在等的答复（之前没有送到你这里）：\n\n${parts.join('\n\n')}${fs_.length > 5 ? `\n\n…还有 ${fs_.length - 5} 条：agent-bridge expect status` : ''}${fuMore}`;
}

function handed(msgId, toSession, by) {
  const m = store.allMessages().find((x) => x.id === msgId);
  if (!m) throw new Error(`unknown message ${msgId}`);
  // The secretary's own step: after passing an item on, it records the hand-over for the sessions it
  // serves (notify_session and also). Only handed - not expectations, not where reminders go.
  if (!(servedBySecretary(by,m.to_session) && (!toSession || servedBySecretary(by,toSession)))) {
    requireOwner(by,m.to_session);
    if (toSession) requireOwner(by,toSession);
  }
  noteDelivered([msgId], { how: 'handed', by: by || null, to: toSession || m.to_session || null });
  return { msg_id: msgId, delivered: 'handed', to: toSession || m.to_session || null };
}
function got(idOrTask, by) {
  return store.withLock('expect-awaits',()=>{
    const a = refreshAwaitsLocked(Date.now());
    const x = a.find((y) => y.task_id === idOrTask || (y.reply && y.reply.msg_id === idOrTask));
    if (require('./controlled').rolesOn()) {
      const owner=x ? x.asked_by : store.allMessages().find(m=>m.id===idOrTask)?.to_session;
      requireOwner(by,owner);
    }
    if (x && x.reply) return handedAs(x.reply.msg_id, 'manual', by);
    if (x) { x.delivered = { how: 'manual', by: by || null, at: store.now(), note: 'closed without a reply' }; saveAwaits(a); return { task_id: x.task_id, closed: true }; }
    return handedAs(idOrTask, 'manual', by);
  });
}
// Close open awaits for these tasks (the question was cleared / withdrawn: no reply will come).
function closeAwaits(taskIds) {
  const ids = new Set(taskIds);
  store.withLock('expectations', () => {
    const d = load();
    for (const [thread,e] of Object.entries(d.threads)) {
      if (!e.auto_tasks || !taskIds.some(id => Object.hasOwn(e.auto_tasks,id))) continue;
      for (const id of ids) delete e.auto_tasks[id];
      const latest = Object.values(e.auto_tasks).at(-1);
      if (latest) e.note = latest;
      else delete d.threads[thread];
    }
    save(d);
  });
  return store.withLock('expect-awaits',()=>{
    const a = loadAwaits(); const keep = a.filter((x) => !ids.has(x.task_id));
    if (keep.length !== a.length) saveAwaits(keep);
    return a.length - keep.length;
  });

}
function handedAs(msgId, how, by) { noteDelivered([msgId], { how, by: by || null, to: by || null }); refreshAwaitsLocked(Date.now()); return { msg_id: msgId, delivered: how }; }

module.exports = {
  STATES, set, clear, list, closeAwaits, resolveThread, setNotify, setSecretary, liaisonSessions, load, observe, compare, status, check, render, autoWorking, usesExpect, parseUntil,
  otherPending, awaitReply, noteDelivered, noteRead, refreshAwaits, awaitFindings, remindAwaits, hookText, handed, got,
};
