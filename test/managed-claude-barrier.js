'use strict';
const testTree = require('./process-tree-fixture')();
Object.assign(process.env, testTree);
// Stop barrier (controlled-barrier): a stop is committed in the control DB first, then the barrier
// takes every task lock of the stop's scope. A real listener is held inside its first-read step by a
// test pause (AGENT_BRIDGE_TEST_TAKE_PAUSE / _POINT), so both orders inside the window "stop checked,
// not printed yet" are exercised, plus a listener whose stdout pipe nobody reads, plus bad barrier calls.
const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
const assert = require('node:assert/strict');
const { spawnSync, spawn } = require('node:child_process');
const crypto = require('node:crypto');
const { setup, conversation } = require('./lib-conversation');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-claude-barrier-test-'));
const BIN = path.resolve(__dirname, '../bin/agent-bridge.js');
const CMD = path.resolve(__dirname, '../bin/claude-queue.cmd');
const S = 'dddddddd-0000-4000-8000-0000000000d4';
const LINE = `claude:${S}`;
const home = path.join(root, 'ab'); const claudeDir = path.join(root, 'claude');
const env = { ...testTree, SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, PATHEXT: process.env.PATHEXT, AGENT_BRIDGE_HOME: home, CODEX_HOME: path.join(root, 'codex'), CLAUDE_CONFIG_DIR: claudeDir, AGENT_BRIDGE_DEPTH: '0' };
Object.assign(process.env, { AGENT_BRIDGE_HOME: home, CLAUDE_CONFIG_DIR: claudeDir, CODEX_HOME: env.CODEX_HOME });
const convs = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(pred, what, ms = 90000) { const end = Date.now() + ms; while (Date.now() < end) { const v = pred(); if (v) return v; await sleep(200); } throw new Error(`timed out: ${what}`); }

(async () => {
  try {
    fs.mkdirSync(path.join(home, 'tasks'), { recursive: true });
    const pdir = path.join(claudeDir, 'projects', 'p'); fs.mkdirSync(pdir, { recursive: true });
    const tfile = path.join(pdir, `${S}.jsonl`);
    fs.writeFileSync(tfile, JSON.stringify({ type: 'user', sessionId: S, cwd: root, entrypoint: 'claude-desktop', message: { role: 'user', content: 'hi' }, timestamp: '2000-01-01T00:00:00Z' }) + '\n');
    const quiet = () => { const old = new Date(Date.now() - 3600e3); fs.utimesSync(tfile, old, old); };
    quiet();
    const key = path.join(root, 'claude-read.key'); fs.writeFileSync(key, crypto.randomBytes(32));
    const db = path.join(root, 'control.db');
    const py = spawnSync('python', ['-c', 'import sys;print(sys.executable)'], { encoding: 'utf8' }).stdout.trim();
    const ctl = path.join(root, 'control_stub.py');
    fs.writeFileSync(ctl, 'import sys, json\nprint(json.dumps({"allowed": True})); sys.exit(0)\n');
    const { DatabaseSync } = require('node:sqlite');
    const d0 = new DatabaseSync(db);
    require('./lib-conversation').pinTaskDirectory(d0,root,home);
    d0.exec('CREATE TABLE jobs (id TEXT PRIMARY KEY, line TEXT, state TEXT, bridge TEXT, token TEXT, attempt TEXT, body TEXT); CREATE TABLE controls (seq INTEGER, scope TEXT PRIMARY KEY, words TEXT, at TEXT); CREATE TABLE history (seq INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT, kind TEXT, item TEXT, detail TEXT);');
    d0.close();
    const sql = (q, ...args) => { const d = new DatabaseSync(db); try { return d.prepare(q).run(...args); } finally { d.close(); } };
    const stop = (seq, scope = LINE) => { sql('INSERT INTO controls (seq,scope,words,at) VALUES (?,?,?,?) ON CONFLICT(scope) DO UPDATE SET seq=excluded.seq', seq, scope, '停工', 'now'); sql("INSERT INTO history (at,kind,item,detail) VALUES ('now','stop',?,?)", scope, JSON.stringify([seq, '停工'])); };
    const lift = () => sql('DELETE FROM controls');
    fs.writeFileSync(path.join(root, 'runtime.json'), JSON.stringify({ python: py, script: ctl, db, claude_queue_bin: CMD, claude_read_key: key }));
    const apps = setup(root);
    fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ managedChannel: { config: path.join(root, 'runtime.json'), lines: [], rolesEnabled: true, trustedClaudeParents: [apps.desktop] } }));
    const st = require('../src/store');
    const HEADER = (id) => `[受控文件派工 ${id}]\n这是一条按已核用户授权转交的工作单。请用固定文件回报。\n`;
    const instr = (id, big) => (big ? 'x'.repeat(1500000) : `按规格完成第一节（${id}），用固定文件回报。`);
    const makeJob = (id, big = false) => {
      const token = crypto.randomBytes(12).toString('hex');
      sql("INSERT INTO jobs (id,line,state,token,body) VALUES (?,?,'bridged',?,?)", id, LINE, token, JSON.stringify({ id, instruction: instr(id, big) }));
      const t = st.createTask({ from: 'claude', to: 'claude', title: 'c', details: `Controlled file dispatch ${id}`, mode: 'session' });
      st.updateTask(t.id, (x) => { x.session = { id: S, delivery: 'listen' }; x.controlled = { id, tokenHash: crypto.createHash('sha256').update(token).digest('hex'), line: LINE }; x.no_reply_relay = true; x.queued = true; x.dequeued = true; x.merge = false; x.thread = id; });
      sql('UPDATE jobs SET bridge=? WHERE id=?', t.id, id);
      return t.id;
    };
    const intent = (id, attempt, big = false) => { sql("UPDATE jobs SET state='intent', attempt=? WHERE id=?", attempt, id); return HEADER(id) + JSON.stringify({ delivery_attempt: attempt, id, instruction: instr(id, big) }) + '\n'; };
    const adapterAsync = (taskId, body) => new Promise((res) => { const p = spawn('cmd.exe', ['/d', '/c', CMD, 'queue', '--session', S], { env: { ...env, CHANNEL_BRIDGE_TASK_ID: taskId } }); p.stdin.end(body); p.on('exit', (code) => res(code)); });
    const barrier = (seq, { timeoutMs = 10000, dbPath = db, scope = LINE } = {}) => new Promise((res) => {
      const p = spawn(process.execPath, [BIN, 'controlled-barrier', '--line', scope, '--control-seq', String(seq), '--db', dbPath, '--timeout-ms', String(timeoutMs)], { env });
      let out = ''; p.stdout.on('data', (b) => { out += b; }); p.stderr.on('data', (b) => { out += b; });
      p.on('exit', (code) => { let j = null; try { j = JSON.parse(out.trim().split('\n').pop()); } catch {} res({ code, j, out, at: Date.now() }); });
    });
    const listener = () => st.listListeners('claude').find((l) => l.session === S);
    const cs = await conversation(apps, S, env, BIN); convs.push(cs);
    const outFile = path.join(root, 'listener.out'); const out = () => (fs.existsSync(outFile) ? fs.readFileSync(outFile, 'utf8') : '');
    const startListener = async (extra) => { const l = await cs.long([BIN, 'wait', '--as', 'claude', '--session', S, '--follow'], outFile, extra); await until(() => { const x = listener(); return x && x.pid === l.pid && x.reader === S; }, 'listener'); return l; };
    const stopListener = async (l) => { l.kill(); await until(() => { const x = listener(); return !x || x.pid !== l.pid; }, 'listener gone'); };

    // 1 read first: the listener has checked the stop (none), is held before printing; the stop is
    // committed now; the barrier waits for the task lock; released, the listener prints, and only
    // then the barrier returns, listing the task as taken
    const pa = path.join(root, 'pause-a'); fs.mkdirSync(pa);
    let l = await startListener({ env: { AGENT_BRIDGE_TEST_TAKE_PAUSE: pa, AGENT_BRIDGE_TEST_TAKE_POINT: 'after-check' } });
    const ta = makeJob('B-1'); const adA = adapterAsync(ta, intent('B-1', 'b1'));
    await until(() => fs.existsSync(path.join(pa, 'at-after-check')), 'listener in the window (after the check)');
    stop(1);
    const bA = barrier(1); await sleep(2000);
    let doneA = false; bA.then(() => { doneA = true; }); await sleep(50);
    assert.equal(doneA, false, 'the barrier waits for the listener that already passed the check');
    fs.writeFileSync(path.join(pa, 'go'), '');
    const rA = await bA; const outAtA = out();
    assert.equal(rA.code, 0, rA.out); assert.equal(rA.j.complete, true); assert.deepEqual(rA.j.taken, [ta]);
    assert.match(outAtA, /受控文件派工 B-1/, 'printed in full before the barrier returned');
    await adA; lift(); await stopListener(l);
    // 2 stop first: the listener holds the task lock before its check; the stop is committed; the
    // barrier waits; released, the listener's fresh read sees the stop → nothing printed; held
    const pb = path.join(root, 'pause-b'); fs.mkdirSync(pb);
    l = await startListener({ env: { AGENT_BRIDGE_TEST_TAKE_PAUSE: pb, AGENT_BRIDGE_TEST_TAKE_POINT: 'before-check' } });
    const tb = makeJob('B-2'); const adB = adapterAsync(tb, intent('B-2', 'b2'));
    await until(() => fs.existsSync(path.join(pb, 'at-before-check')), 'listener in the window (before the check)');
    stop(2);
    const bB = barrier(2); await sleep(2000);
    let doneB = false; bB.then(() => { doneB = true; }); await sleep(50); assert.equal(doneB, false);
    fs.writeFileSync(path.join(pb, 'go'), '');
    const rB = await bB;
    assert.equal(rB.code, 0, rB.out); assert.deepEqual(rB.j.held, [tb]); assert.deepEqual(rB.j.taken, [ta]); assert.deepEqual(rB.j.unknown, []);
    await sleep(3000); assert.ok(!/受控文件派工 B-2/.test(out()), 'not printed after the stop');
    await adB; await stopListener(l);
    // 3 a listener whose output pipe nobody reads: its write blocks inside the task lock; the barrier
    // runs out of its budget → exit 1, complete false (the stop stays; nothing is killed); once the
    // pipe is drained the print completes and the barrier passes, taken
    lift();
    l = await startListener({ pipe: true });
    const tc = makeJob('B-3', true); const adC = adapterAsync(tc, intent('B-3', 'b3', true));
    await until(() => { const t = st.getTask(tc); return t.dispatch && t.dispatch.read_event; }, 'taken, writing');
    await sleep(1000); assert.equal(st.getTask(tc).dispatch.read_event.printed, false, 'the write is blocked');
    stop(3);
    const rC1 = await barrier(3, { timeoutMs: 3000 });
    assert.equal(rC1.code, 1); assert.equal(rC1.j.complete, false); assert.match(rC1.j.error, /not obtained within the budget/);
    l.drain();
    await until(() => st.getTask(tc).dispatch.read_event.printed, 'print completed after draining');
    const rC2 = await barrier(3);
    assert.equal(rC2.code, 0, rC2.out); assert.ok(rC2.j.taken.includes(tc));
    await adC; await stopListener(l);
    // 3b the listener dies after taking, while its write is blocked (no "printed" record): its lock
    // is recovered (holder gone) and the barrier completes with the task as unknown
    lift();
    l = await startListener({ pipe: true });
    const te = makeJob('B-5', true); const adE = adapterAsync(te, intent('B-5', 'b5', true));
    await until(() => { const t = st.getTask(te); return t.dispatch && t.dispatch.read_event; }, 'taken, writing (B-5)');
    stop(4); l.kill();
    await until(() => { const x = listener(); return !x || x.pid !== l.pid; }, 'listener dead');
    const rE = await barrier(4);
    assert.equal(rE.code, 0, rE.out); assert.equal(rE.j.complete, true); assert.ok(rE.j.unknown.includes(te), JSON.stringify(rE.j));
    assert.equal(st.getTask(te).dispatch.read_event.printed, false);
    await adE;
    // 4 bad calls never report complete: another database, a stop number not recorded, a stop no
    // longer in force; a task taken without evidence of a complete print is "unknown"
    const other = path.join(root, 'other.db'); fs.copyFileSync(db, other);
    assert.equal((await barrier(3, { dbPath: other })).code, 1);
    const otherHome=path.join(root,'other-bridge');
    fs.mkdirSync(path.join(otherHome,'tasks'),{recursive:true});
    fs.copyFileSync(path.join(home,'config.json'),path.join(otherHome,'config.json'));
    const foreign=spawnSync(process.execPath,[BIN,'controlled-barrier','--line',LINE,'--control-seq','3','--db',db],
      {env:{...env,AGENT_BRIDGE_HOME:otherHome},encoding:'utf8'});
    assert.equal(foreign.status,1);
    assert.equal(JSON.parse(foreign.stdout).complete,false);
    assert.match(foreign.stdout,/another bridge tasks directory/);
    // The task records may be shared by junction while the lock directories remain separate.
    fs.rmdirSync(path.join(otherHome,'tasks'));
    fs.symlinkSync(path.join(home,'tasks'),path.join(otherHome,'tasks'),'junction');
    try {
      const shared=spawnSync(process.execPath,[BIN,'controlled-barrier','--line',LINE,'--control-seq','3','--db',db],
        {env:{...env,AGENT_BRIDGE_HOME:otherHome},encoding:'utf8'});
      assert.equal(shared.status,1); assert.match(shared.stdout,/another bridge tasks directory/);
    } finally {fs.unlinkSync(path.join(otherHome,'tasks'));}
    assert.match((await barrier(99)).j.error, /no stop 99/);
    const td = makeJob('B-4'); st.updateTask(td, (x) => { x.dispatch = { ...(x.dispatch || {}), read_event: { msg_id: 'm', attempt: 'a', reader: S, reader_pid: 1, reader_birth: '1', read_at: 'now', printed: false } }; });
    const rD = await barrier(3); assert.equal(rD.code, 0); assert.ok(rD.j.unknown.includes(td), JSON.stringify(rD.j));
    st.updateTask(td,x=>{x.dispatch.read_event.printed=true;});
    assert.ok((await barrier(3)).j.unknown.includes(td),'a bare printed flag is not complete evidence');
    lift(); assert.match((await barrier(3)).j.error, /no longer in force/);
    console.log('PASS: stop barrier: read-then-stop -> printed in full before the barrier returns (taken); stop-then-read -> nothing printed (held); blocked output pipe -> barrier out of budget, exit 1, then taken once drained; other DB / unrecorded stop / lifted stop -> not complete; taken without a complete print (also a listener killed mid-write; its lock recovered) -> unknown');
  } catch (e) { console.error(e); process.exitCode = 1; }
  finally {
    for (const c of convs) c.close();
    setTimeout(() => { try { fs.rmSync(root, { recursive: true, force: true }); } catch {} process.exit(); }, 1500);
  }
})();
