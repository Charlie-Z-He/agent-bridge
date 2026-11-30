'use strict';
// S3 — controlled hand-off into a Claude conversation (managed channel). Only the conversation's
// OWN live listener may take it: a `wait --follow` running inside that conversation (verified through
// the process tree, src/identity.js), not one the secretary runs for it, and only while the
// conversation is not busy. No headless resume, no parking in the inbox.
//
//   adapter   `claude_queue_bin queue --session <id>` (bin/claude-queue.cmd → `agent-bridge claude-queue`),
//             body on stdin, CHANNEL_BRIDGE_TASK_ID locates the task (authorises nothing).
//             Before writing anything it checks the control DB: the job is in state "intent" for this
//             bridge task, the attempt is the persisted one, the body is exactly the authorised text plus
//             that attempt (P1-1). The write is one message with a deterministic id, under the task's
//             lock, so a crash or a concurrent second call cannot leave two copies or an orphan (P1-2).
//             Exit 75: not deliverable now, nothing written. 0: written, read by the conversation's own
//             listener, signed receipt stored. 2: written, no receipt within 15 s (the same message is
//             taken later). 1: refused or failed before writing.
//   listener  takes controlled messages per message, not by the inbox cursor (P1-3). Taking one is a
//             single step under the task's lock: not withdrawn, line not stopped → mark taken; then
//             print; then mark printed (P1-4). Withdrawal (queue clear) takes the same lock and refuses
//             once a message is taken, so "withdrawn" and "shown" can never both be reported.
//   signer    signPending(): read_event must be printed by the listener process the adapter attested
//             at hand-off (pid + OS start time), or that the node attested while it was alive — the
//             listener does not have to be alive any more. read_mac = HMAC-SHA256 over claude-read-v1.
//             The key is read here only, never by the listener (a code convention, not access control:
//             everything runs as one Windows account by decision of the user). A receipt shows that the
//             listener read the message as required; it is no defence against forgery by a process of
//             the same account.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const store = require('./store');

const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');
const HEADER = (id) => `[受控文件派工 ${id}]\n这是一条按已核用户授权转交的工作单。请用固定文件回报。\n`;
const msgIdFor = (taskId, attempt) => `msg_ctl_${sha256(`${taskId}|${attempt}`).slice(0, 24)}`;
const lockFor = (taskId) => `controlled-${taskId}`;
const testCrash = (point) => { if (process.env.AGENT_BRIDGE_TEST_CRASH === point) process.exit(9); };

// The conversation's own live listener (follow mode, reader = itself, process verified): { listener, proc } or { why }.
function ownListener(session) {
  const l = store.listListeners('claude').find((x) => x.session === session);
  if (!l) return { why: '目标会话没有在监听' };
  if (l.mode !== 'follow') return { why: '目标会话的监听不是常驻（--follow）模式' };
  if (l.reader !== session) return { why: '这个监听不是目标会话自己的（例如秘书代听）' };
  const v = require('./identity').sessionOfProcess(l.pid);
  if (v.session !== session) return { why: `监听进程不属于目标会话（${v.why || v.session}）` };
  if (l.reader_birth && v.proc.birth !== l.reader_birth) return { why: '监听登记与实际进程不符' };
  return { listener: l, proc: v.proc };
}
function ready(session) {
  const o = ownListener(session);
  if (!o.listener) return { ok: false, why: o.why };
  try { if (require('./transcripts').sessionInfo('claude', { id: session }).busy) return { ok: false, why: '目标会话正忙' }; } catch (e) { return { ok: false, why: `读不到目标会话：${e.message}` }; }
  return { ok: true, listener: o.listener, proc: o.proc };
}

function readKey() {
  const c = require('./controlled').runtime();
  if (!c || !c.claude_read_key || !path.isAbsolute(c.claude_read_key)) throw new Error('缺 claude_read_key（受控通道运行配置里的绝对路径）');
  const k = fs.readFileSync(c.claude_read_key);
  if (k.length !== 32) throw new Error('claude_read_key 须为 32 字节');
  return k;
}
function findMsg(id) { return store.allMessages().find((m) => m.id === id) || null; }

// Listener attestations by the node (trusted observer): pid → { birth, session, at }.
const ATTEST = () => store.p('listener-attest.json');
function attestListeners() {
  let n = 0;
  for (const l of store.listListeners('claude')) {
    if (!l.reader || l.mode !== 'follow') continue;
    const v = require('./identity').sessionOfProcess(l.pid);
    if (v.session !== l.reader) continue;
    store.withLock('listener-attest', () => {
      const a = store.readJson(ATTEST(), {});
      const k = String(l.pid);
      if (!a[k] || a[k].birth !== v.proc.birth) { a[k] = { birth: v.proc.birth, session: v.session, at: store.now() }; store.writeJsonAtomic(ATTEST(), a); n++; }
    });
  }
  return n;
}
function attested(t, pid, birth, session) {
  const at = (t.dispatch || {}).listener_attest;
  if (at && at.pid === pid && at.birth === birth && at.session === session) return true;
  const a = store.readJson(ATTEST(), {})[String(pid)];
  return !!a && a.birth === birth && a.session === session;
}

// Sign the read event of task `id` if it is genuine. True when the task carries a receipt.
function signPending(id) {
  const t = store.getTask(id);
  const d = (t && t.dispatch) || {};
  if (!t || !t.controlled || t.to !== 'claude') return false;
  if (d.read_mac) return true;
  const ev = d.read_event;
  if (!ev || !ev.printed || ev.reader !== t.session.id || !Number.isInteger(ev.reader_pid) || ev.reader_pid <= 0 || !ev.reader_birth) return false;
  const m = findMsg(ev.msg_id);
  if (!m || !m.controlled || m.controlled.task_id !== t.id || m.controlled.attempt !== ev.attempt || m.id !== msgIdFor(t.id, ev.attempt) || m.to_session !== t.session.id) return false;
  if (sha256(Buffer.from(m.body, 'utf8')) !== m.controlled.body_sha256) return false;
  if (!attested(t, ev.reader_pid, ev.reader_birth, t.session.id)) return false;
  let key; try { key = readKey(); } catch { return false; }
  const fields = ['claude-read-v1', t.id, t.controlled.id, t.controlled.line, ev.attempt, m.controlled.body_sha256, ev.reader, ev.reader_pid, ev.read_at];
  const mac = crypto.createHmac('sha256', key).update(Buffer.from(JSON.stringify(fields), 'utf8')).digest('hex');
  store.updateTask(id, (x) => { x.dispatch = { ...x.dispatch, reader: ev.reader, reader_pid: ev.reader_pid, read_at: ev.read_at, read_mac: mac }; });
  return true;
}
// For the node: attest live listeners, then sign late reads (also tasks the worker gave up on, P2-1).
function signAll() {
  try { attestListeners(); } catch {}
  let n = 0;
  for (const t of store.listTasks({ status: 'open,running,uncertain,awaiting_report,failed', limit: 1e6, includeDeliveries: true })) {
    const d = t.dispatch || {};
    if (t.to === 'claude' && t.controlled && d.read_event && d.read_event.printed && !d.read_mac && signPending(t.id)) n++;
  }
  return n;
}

// Controlled messages for `session` that its listener has not taken yet (per message, any age: P1-3).
function pendingFor(session) {
  const out = [];
  for (const m of store.allMessages()) {
    if (!m.controlled || m.to_session !== session) continue;
    const t = store.getTask(m.controlled.task_id);
    const ev = t && t.dispatch && t.dispatch.read_event;
    if (!t || t.status === 'cancelled' || (ev && ev.msg_id === m.id)) continue;
    out.push(m);
  }
  return out;
}
// A first read is ONE step under the task's lock (P1-4, stop barrier): not withdrawn; a fresh short
// read of the control DB says the line is not stopped (any error = not now); record "taken"; write
// the whole text to stdout (synchronously, every byte); record "printed". Withdrawal (queue clear) and
// the stop barrier (controlled-barrier) take the same lock, so once a stop is committed and the
// barrier has passed a task, nothing more of it is printed; a print that had passed the check before
// the stop is complete before the barrier gets the lock. Returns true if printed.
// write(text): writes everything or throws. Test hook: AGENT_BRIDGE_TEST_TAKE_PAUSE=<dir> with
// AGENT_BRIDGE_TEST_TAKE_POINT=before-check|after-check holds the step there until <dir>/go exists.
function takeAndPrint(m, session, reader, readerBirth, text, write) {
  if (!m.controlled || reader !== session || m.to_session !== session || !readerBirth) return false;
  // A lock left by a crashed writer is taken over only once its holder is gone: not now = next round.
  try { return store.withLock(lockFor(m.controlled.task_id), () => takeLocked(m, reader, readerBirth, text, write), { wait: 2000 }); } catch { return false; }
}
function testPause(point) {
  const dir = process.env.AGENT_BRIDGE_TEST_TAKE_PAUSE;
  if (!dir || process.env.AGENT_BRIDGE_TEST_TAKE_POINT !== point) return;
  try { fs.writeFileSync(path.join(dir, `at-${point}`), String(Date.now())); } catch {}
  while (!fs.existsSync(path.join(dir, 'go'))) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50); }
}
function takeLocked(m, reader, readerBirth, text, write) {
  const t = store.getTask(m.controlled.task_id);
  if (!t || t.status === 'cancelled' || (t.dispatch && t.dispatch.read_event)) return false;
  testPause('before-check');
  let stopped = true;
  try { stopped = require('./controlled').stoppedLine(t.controlled.line); } catch { stopped = true; }
  if (stopped) return false;
  testPause('after-check');
  store.updateTask(t.id, (x) => { x.dispatch = { ...(x.dispatch || {}), read_event: { msg_id: m.id, attempt: m.controlled.attempt, reader, reader_pid: process.pid, reader_birth: readerBirth, read_at: new Date().toISOString(), printed: false } }; });
  write(text);   // a failure leaves printed:false → the barrier lists it as unknown
  store.updateTask(t.id, (x) => { if (x.dispatch && x.dispatch.read_event && x.dispatch.read_event.msg_id === m.id) x.dispatch = { ...x.dispatch, read_event: { ...x.dispatch.read_event, printed: true } }; });
  return true;
}
// Write every byte to fd (pipes may take less per call).
function writeAll(fd, text) {
  const buf = Buffer.from(text, 'utf8'); let off = 0;
  while (off < buf.length) {
    try {
      const n=fs.writeSync(fd,buf,off,buf.length-off);
      if (!n) throw Error('no output progress');
      off+=n;
    }
    catch (e) { if (e.code === 'EAGAIN') { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10); continue; } throw e; }
  }
}

// controlled-barrier (called by the control script right after a stop was committed): for every
// controlled Claude task in the stop's scope, take and release its lock within one overall budget.
// taken = printed in full (persistent evidence); held = not taken (cannot be shown while stopped);
// unknown = taken but no evidence of a complete print (crash, partial write). complete only if every
// task was examined under its lock and the stop and database check out; otherwise exit code 1.
function barrier({ scope, controlSeq, db, timeoutMs }) {
  const out = { scope, control_seq: controlSeq, complete: false, taken: [], held: [], unknown: [] };
  const fail = (why) => ({ ...out, error: why });
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs<=0) return fail('invalid barrier budget');
  const end = performance.now() + timeoutMs;
  const c = require('./controlled');
  if (!(scope === '*' || /^claude:[\w.-]+$/.test(scope))) return fail('bad scope');
  if (!Number.isInteger(controlSeq) || controlSeq <= 0) return fail('bad control seq');
  const rt = c.runtime();
  if (!rt) return fail('managed channel runtime not available');
  try {
    if (!db || !path.isAbsolute(db) || fs.realpathSync.native(db)!==fs.realpathSync.native(rt.db))
      return fail('not the control DB this bridge is bound to');
  } catch(e) {return fail('cannot resolve the registered control DB: '+e.message);}
  // the stop record N for exactly this scope, and the scope still stopped
  let stop;
  try { stop = c.stopRecord(rt.db, scope, controlSeq); } catch (e) { return fail(`cannot read the control DB: ${e.message}`); }
  if (!stop.recorded) return fail(`no stop ${controlSeq} for ${scope} in the control DB`);
  if (!stop.active) return fail(`stop for ${scope} is no longer in force`);
  // enumerate after the commit: every controlled Claude task of the scope, whatever its state
  const dir = store.p('tasks'); let files;
  try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.json')); } catch (e) { return fail(`cannot list tasks: ${e.message}`); }
  const ids = [];
  for (const f of files) {
    if (performance.now()>=end) return fail('budget exhausted during enumeration');
    let t; try { t = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch (e) { return fail(`unreadable task file ${f}: ${e.message}`); }
    if (!t || !/^task_[a-zA-Z0-9]+$/.test(t.id) || f!==t.id+'.json') return fail('inconsistent task identity '+f);
    if (!t.controlled) continue;
    const line = t.controlled.line;
    if(t.to==='codex' && (!line || line==='codex:'+t.session?.id)) continue;
    if(t.to!=='claude' || typeof t.session?.id!=='string' || line!=='claude:'+t.session.id)
      return fail(`task ${t.id} has no valid line`);
    if (scope === '*' || line === scope) ids.push(t.id);
  }
  for (const id of ids.sort()) {
    const left = Math.floor(end - performance.now());
    if (left <= 0) return fail(`budget exhausted before ${id}`);
    let cls;
    try {
      cls = store.withLock(lockFor(id), () => {
        const t = store.getTask(id);
        if(t.id!==id || t.to!=='claude' || t.controlled?.line!=='claude:'+t.session?.id ||
           (scope!=='*' && t.controlled.line!==scope)) throw Error('task changed scope');
        const ev = t.dispatch && t.dispatch.read_event;
        if (!ev) return t.dispatch?.read_mac ? 'unknown' : 'held';
        return ev.printed===true && ev.reader===t.session.id && Number.isSafeInteger(ev.reader_pid) &&
          ev.reader_pid>0 && ev.reader_birth && typeof ev.attempt==='string' && ev.attempt &&
          ev.msg_id===msgIdFor(id,ev.attempt) ? 'taken' : 'unknown';
      }, { wait: left });
    } catch (e) { return fail(`lock of ${id} not obtained within the budget`); }
    out[cls].push(id);
  }
  try {
    if(c.runtime()?.db!==rt.db) return fail('control DB changed during barrier');
    const final=c.stopRecord(rt.db,scope,controlSeq);
    if (!final.recorded || !final.active) return fail('stop changed during barrier');
  } catch(e) {return fail(e.message);}
  if (performance.now()>=end) return fail('budget exhausted during barrier');
  return { ...out, complete: true };
}
// For queue clear / withdraw: may this controlled task still be withdrawn? Called under its lock.
function withdrawable(t) { return !(t.dispatch && t.dispatch.read_event); }

// The control DB's view of this hand-off (read-only): the job must be in "intent" for this task and attempt.
function checkIntent(t, attempt, bodyBuf) {
  const c = require('./controlled').runtime();
  if (!c) throw new Error('受控通道运行配置不可用');
  const row = require('./controlled').readJob(c.db, t.controlled.id);
  if (!row) throw new Error('控制库里没有这件派工');
  if (row.line !== t.controlled.line || row.bridge !== t.id) throw new Error('控制库记录与桥接任务不符');
  if (row.state !== 'intent') throw new Error(`控制库状态为 ${row.state}，不是本次交接意图`);
  if (row.attempt !== attempt) throw new Error('交接尝试号与控制库不符');
  let authorised; try { authorised = JSON.parse(row.body); } catch { throw new Error('控制库正文不可读'); }
  const want = { ...authorised, delivery_attempt: attempt };
  // The control script signs delivery_text(), including the sorted JSON and trailing LF.
  const expected = Buffer.from(HEADER(t.controlled.id) + JSON.stringify(canon(want)) + '\n', 'utf8');
  if (!expected.equals(bodyBuf)) throw new Error('正文与已授权派工的完整字节不符');
}
function canon(v) { if (Array.isArray(v)) return v.map(canon); if (v && typeof v === 'object') return Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon(v[k])])); return v; }

// The adapter. Returns the exit code.
async function adapter(argv, stdin) {
  const i = argv.indexOf('--session'); const session = i >= 0 ? argv[i + 1] : null;
  const taskId = process.env.CHANNEL_BRIDGE_TASK_ID;
  let written = false;
  try {
    if (!session || !/^[\w.-]+$/.test(session) || !taskId) throw new Error('usage: claude-queue queue --session <id>, body on stdin, CHANNEL_BRIDGE_TASK_ID set');
    const body = stdin.toString('utf8');
    const t0 = store.getTask(taskId);
    if (t0.mode !== 'session' || t0.to !== 'claude' || !t0.session || t0.session.id !== session || !t0.controlled ||
        t0.controlled.line !== `claude:${session}` || !t0.dequeued) throw new Error('task does not match this hand-off');
    let e; try { e = JSON.parse(body.slice(HEADER(t0.controlled.id).length)); } catch { throw new Error('body is not a controlled delivery text'); }
    if (e.id !== t0.controlled.id || typeof e.delivery_attempt !== 'string' || !e.delivery_attempt) throw new Error('body does not belong to this task');
    const attempt = e.delivery_attempt;
    checkIntent(t0, attempt, stdin); // P1-1: before any side effect
    const id = msgIdFor(taskId, attempt); const bodySha = sha256(stdin);
    // readiness is checked right before the write (process checks take a moment; kept out of the lock)
    const r = findMsg(id) ? null : ready(session);
    const out = store.withLock(lockFor(taskId), () => {
      const t = store.getTask(taskId);
      if (findMsg(id)) return { code: null };            // already written (crash or concurrent call): no second copy
      if (t.status !== 'open') return { code: 1, why: `任务状态为 ${t.status}` };
      if (!r || !r.ok) return { code: 75, why: r ? r.why : '目标未就绪' };
      // the listener this hand-off is meant for, attested now by this (trusted) process
      store.updateTask(taskId, (x) => { x.dispatch = { ...(x.dispatch || {}), listener_attest: { pid: r.proc.pid, birth: r.proc.birth, session, at: store.now() } }; });
      testCrash('before-append');
      written = true;
      store.sendMessage({ id, checked: true, from: 'claude', to: 'claude', to_session: session, task_id: taskId, thread: t.thread || taskId, body, controlled: { task_id: taskId, attempt, body_sha256: bodySha } });
      testCrash('after-append');
      store.updateTask(taskId, (x) => { x.dispatch = { ...(x.dispatch || {}), controlled_msg: { id, attempt, body_sha256: bodySha } }; });
      return { code: null };
    }, { wait: 30000 });
    if (out.code === 75) { process.stderr.write(`not deliverable now: ${out.why}\n`); return 75; }
    if (out.code === 1) throw new Error(out.why);
    written = true;
    for (let k = 0; k < 60; k++) {
      if (signPending(taskId)) return 0;
      await new Promise((res) => setTimeout(res, 250));
    }
    return 2;
  } catch (err) {
    process.stderr.write(`${err.message}\n`);
    return written ? 2 : 1;
  }
}

module.exports = { adapter, ready, ownListener, signPending, signAll, attestListeners, pendingFor, takeAndPrint, writeAll, barrier, withdrawable, lockFor, msgIdFor, HEADER };
