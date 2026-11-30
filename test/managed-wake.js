'use strict';
const testTree = require('./process-tree-fixture')();
Object.assign(process.env, testTree);
// Waking a Claude worker before a hand-off: bridge_wake registration (secretary only, one valid waiting
// job, not stopped, no own listener, 3 per job 10 minutes apart, idempotent request id, unreadable
// ledger -> alarm + no new registrations), the wait watcher (secretary reminder after 5 minutes,
// liaison escalation 5 minutes after the third registration, re-checked, once each) and listen-status.
const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const { setup, conversation } = require('./lib-conversation');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-wake-test-'));
const BIN = path.resolve(__dirname, '../bin/agent-bridge.js');
const SEC = 'eeeeeeee-0000-4000-8000-0000000000e5'; const H = 'aaaaaaaa-0000-4000-8000-0000000000a1';
const LIA = 'aaaaaaaa-0000-4000-8000-0000000000b2'; const W = 'dddddddd-0000-4000-8000-0000000000d4';
const home = path.join(root, 'ab'); const claudeDir = path.join(root, 'claude');
const env = { ...testTree, SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, PATHEXT: process.env.PATHEXT, AGENT_BRIDGE_HOME: home, CODEX_HOME: path.join(root, 'codex'), CLAUDE_CONFIG_DIR: claudeDir, AGENT_BRIDGE_DEPTH: '0' };
Object.assign(process.env, { AGENT_BRIDGE_HOME: home, CLAUDE_CONFIG_DIR: claudeDir, CODEX_HOME: env.CODEX_HOME });
const convs = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(pred, what, ms = 60000) { const end = Date.now() + ms; while (Date.now() < end) { const v = pred(); if (v) return v; await sleep(300); } throw new Error(`timed out: ${what}`); }
(async () => {
  try {
    fs.mkdirSync(path.join(home, 'tasks'), { recursive: true });
    const pdir = path.join(claudeDir, 'projects', 'p'); fs.mkdirSync(pdir, { recursive: true });
    for (const s of [SEC, H, LIA, W]) { const f = path.join(pdir, `${s}.jsonl`); fs.writeFileSync(f, JSON.stringify({ type: 'user', sessionId: s, cwd: root, entrypoint: 'claude-desktop', message: { role: 'user', content: 'hi' }, timestamp: '2000-01-01T00:00:00Z' }) + '\n'); const old = new Date(Date.now() - 3600e3); fs.utimesSync(f, old, old); }
    // control DB + pinned policy (collaboration, bridge_tasks), as the control script keeps them
    const policy = path.join(root, 'policy.json');
    const roles = { [`claude:${SEC}`]: 'service', [`claude:${H}`]: 'hub', [`claude:${LIA}`]: 'hub', [`claude:${W}`]: 'worker' };
    fs.writeFileSync(path.join(home,'wakes.json'),JSON.stringify({schema:1,registrations:[]}));
    fs.writeFileSync(policy, JSON.stringify({ roles, logs:{[`claude:${SEC}`]:path.join(pdir,SEC+'.jsonl')}, wake_audit_since:new Date().toISOString(), bridge_tasks: path.join(home, 'tasks'), collaboration: { main: 'codex:00000000-0000-7000-8000-00000000aaaa', liaison: `claude:${LIA}`, secretary: `claude:${SEC}` } }));
    const db = path.join(root, 'control.db');
    const { DatabaseSync } = require('node:sqlite');
    const d0 = new DatabaseSync(db);
    d0.exec('CREATE TABLE meta (k TEXT PRIMARY KEY, v TEXT); CREATE TABLE jobs (id TEXT PRIMARY KEY, line TEXT, state TEXT, bridge TEXT, token TEXT, attempt TEXT, body TEXT); CREATE TABLE controls (seq INTEGER, scope TEXT PRIMARY KEY, words TEXT, at TEXT); CREATE TABLE history (seq INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT, kind TEXT, item TEXT, detail TEXT);');
    d0.prepare('INSERT INTO meta VALUES (?,?),(?,?)').run('policy', policy, 'digest', crypto.createHash('sha256').update(fs.readFileSync(policy)).digest('hex'));
    d0.close();
    const sql = (q, ...a) => { const d = new DatabaseSync(db); try { return d.prepare(q).run(...a); } finally { d.close(); } };
    const stub = path.join(root, 'route.py');
    fs.writeFileSync(stub, ['import sys, json', "if 'audit-direct' in sys.argv: print(json.dumps({'secretary_wakes':{'configured':True}})); sys.exit(0)", `roles = ${JSON.stringify(roles)}`, 'p = json.load(sys.stdin)',
      'ok = all(roles.get(k) not in (None, "worker") for k in (p["source"], p["target"]))',
      'print(json.dumps({"allowed": True} if ok else {"errors": {"line": "refused"}})); sys.exit(0 if ok else 1)'].join('\n'));
    const py = spawnSync('python', ['-c', 'import sys;print(sys.executable)'], { encoding: 'utf8' }).stdout.trim();
    fs.writeFileSync(path.join(root, 'runtime.json'), JSON.stringify({ python: py, script: stub, db }));
    const apps = setup(root);
    fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ managedChannel: { config: path.join(root, 'runtime.json'), lines: [], rolesEnabled: true, trustedClaudeParents: [apps.desktop] } }));
    const st = require('../src/store'); const wake = require('../src/wake');
    assert.equal(wake.observedStep(true,120000,90000),60000,'a slow active sweep advances the timer');
    assert.equal(wake.observedStep(true,180000,90000),0,'unobserved downtime does not count');
    assert.equal(wake.observedStep(false,30000,90000),0,'restart does not count the gap');
    const BODY = '请在本会话启动常驻监听，等待桥接受控派工，无需回复。';
    const msgs = () => (fs.existsSync(path.join(home, 'messages.jsonl')) ? fs.readFileSync(path.join(home, 'messages.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : []);
    const ledger = () => JSON.parse(fs.readFileSync(path.join(home, 'wakes.json'), 'utf8'));
    const makeJob = (id) => {
      sql("INSERT INTO jobs (id,line,state,token,body) VALUES (?,?,'bridged','t','{}')", id, `claude:${W}`);
      const t = st.createTask({ from: 'claude', to: 'claude', title: 'c', details: `Controlled file dispatch ${id}`, mode: 'session' });
      st.updateTask(t.id, (x) => { x.session = { id: W, delivery: 'listen' }; x.controlled = { id, tokenHash: crypto.createHash('sha256').update('t').digest('hex'), line: `claude:${W}` }; x.queued = true; x.dequeued = true; x.merge = false; });
      sql('UPDATE jobs SET bridge=? WHERE id=?', t.id, id);
      return t.id;
    };
    const ok = (out) => { assert.match(out, /^OK /, out); return JSON.parse(out.slice(3)); };
    const cs = await conversation(apps, SEC, env, BIN); const ch = await conversation(apps, H, env, BIN); const cw = await conversation(apps, W, env, BIN);
    convs.push(cs, ch, cw);
    const back = (ms) => new Date(Date.now() - ms).toISOString();

    // 1 the secretary registers a wake for a waiting job: id, attempt 1, 5-minute validity, the fixed sentence; ledger format
    const t1 = makeJob('J-1');
    const r1 = ok(await cs.tool('bridge_wake', { target: `claude:${W}`, job: 'J-1', request_id: 'req-00000001' }));
    assert.equal(r1.attempt, 1); assert.equal(r1.body, BODY); assert.match(r1.id, /^wake_/);
    const L = ledger(); assert.equal(L.schema, 1);
    const reg = L.registrations[0];
    for (const k of ['id', 'job', 'task_id', 'secretary', 'target', 'at', 'attempt', 'body_sha256']) assert.ok(k in reg, k);
    assert.equal(reg.task_id, t1); assert.equal(reg.secretary, `claude:${SEC}`); assert.equal(reg.body_sha256, crypto.createHash('sha256').update(BODY).digest('hex'));
    assert.equal(Date.parse(r1.expires_at) - Date.parse(reg.at), 5 * 60e3);
    // 2 the same request id: same registration, validity not extended
    const r1b = ok(await cs.tool('bridge_wake', { target: `claude:${W}`, job: 'J-1', request_id: 'req-00000001' }));
    assert.equal(r1b.id, r1.id); assert.equal(r1b.expires_at, r1.expires_at); assert.equal(ledger().registrations.length, 1);
    // 3 within 10 minutes: refused; after 10 minutes: attempt 2, then 3; a fourth: refused
    assert.match(await cs.tool('bridge_wake', { target: `claude:${W}`, job: 'J-1', request_id: 'req-00000002' }), /REFUSED 距上次登记不足 10 分钟/);
    const age = (ms) => { const d = ledger(); for (const r of d.registrations) { r.at = new Date(Date.parse(r.at) - ms).toISOString(); r.expires_at = new Date(Date.parse(r.at)+300000).toISOString(); } fs.writeFileSync(path.join(home, 'wakes.json'), JSON.stringify(d)); };
    age(11 * 60e3); assert.equal(ok(await cs.tool('bridge_wake', { target: `claude:${W}`, job: 'J-1', request_id: 'req-00000002' })).attempt, 2);
    age(11 * 60e3); assert.equal(ok(await cs.tool('bridge_wake', { target: `claude:${W}`, job: 'J-1', request_id: 'req-00000003' })).attempt, 3);
    age(11 * 60e3); assert.match(await cs.tool('bridge_wake', { target: `claude:${W}`, job: 'J-1', request_id: 'req-00000004' }), /REFUSED 这件派工单已登记 3 次唤醒/);
    // 4 not the secretary (a hub; the worker itself): refused; a job that is not waiting: refused; stopped line: refused
    assert.match(await ch.tool('bridge_wake', { target: `claude:${W}`, job: 'J-1', request_id: 'req-hub-0001' }), /REFUSED 只有登记的秘书/);
    assert.match(await cw.tool('bridge_wake', { target: `claude:${W}`, job: 'J-1', request_id: 'req-wk-00001' }), /REFUSED/);
    assert.match(await cs.tool('bridge_wake', { target: `claude:${W}`, job: 'NOPE', request_id: 'req-00000005' }), /REFUSED 目标没有这件在等的派工单/);
    const t2 = makeJob('J-2');
    sql("INSERT INTO controls VALUES (1,?,'停工','now')", `claude:${W}`);
    assert.match(await cs.tool('bridge_wake', { target: `claude:${W}`, job: 'J-2', request_id: 'req-00000006' }), /REFUSED 该线或全线已停工/);
    sql('DELETE FROM controls');
    // 5 an unreadable ledger: alarm to the liaison (once), no new registrations
    const good = fs.readFileSync(path.join(home, 'wakes.json'));
    fs.writeFileSync(path.join(home, 'wakes.json'), '{broken');
    assert.match(await cs.tool('bridge_wake', { target: `claude:${W}`, job: 'J-2', request_id: 'req-00000007' }), /REFUSED 唤醒登记无法读取/);
    await cs.tool('bridge_wake', { target: `claude:${W}`, job: 'J-2', request_id: 'req-00000008' });
    assert.equal(msgs().filter((m) => m.thread === 'wake' && m.to_session === LIA && /无法读取/.test(m.body)).length, 1);
    fs.writeFileSync(path.join(home, 'wakes.json'), good);
    // 6 the watcher: J-2 waits; after 5 minutes the secretary is reminded once; J-1's third registration
    // 5 minutes old and still waiting: the liaison is told once; a cancelled job is not mentioned
    wake.tick();
    const wf = path.join(home, 'wake-watch.json');
    const w0 = JSON.parse(fs.readFileSync(wf, 'utf8')); assert.ok(w0.jobs[t2].since && w0.jobs[t1].since);
    // An unobserved offline interval does not advance the five-minute reminder.
    w0.jobs[t2].last_sample=Date.now()-360000; w0.jobs[t2].boot='previous-process';
    fs.writeFileSync(wf, JSON.stringify(w0)); assert.equal(wake.tick().reminded,0);
    for (const id of [t1,t2]) w0.jobs[id].elapsed_ms=6*60e3;
    fs.writeFileSync(wf, JSON.stringify(w0));
    const t3 = makeJob('J-3'); wake.tick(); const w3 = JSON.parse(fs.readFileSync(wf, 'utf8')); w3.jobs[t3].elapsed_ms = 6 * 60e3; fs.writeFileSync(wf, JSON.stringify(w3));
    st.updateTask(t3, (x) => { x.status = 'cancelled'; });
    wake.tick(); wake.tick();
    const toSec = msgs().filter((m) => m.thread === 'wake' && m.to_session === SEC);
    assert.equal(toSec.filter((m) => m.body.includes('J-2')).length, 1); assert.equal(toSec.filter((m) => m.body.includes('J-3')).length, 0);
    wake.tick();
    assert.equal(msgs().filter((m) => m.thread === 'wake' && m.to_session === LIA && m.body.includes('J-1') && /3 次唤醒/.test(m.body)).length, 1);
    // 7 listen-status: none (with the jobs waiting) -> proxy (the secretary listens for W) -> own (W listens itself); the worker may not ask
    let s = ok(await ch.tool('bridge_listen_status', { target: `claude:${W}` }));
    assert.equal(s.listener, 'none'); assert.equal(s.listening, false); assert.deepEqual(s.waiting_jobs.map((j) => j.job).sort(), ['J-1', 'J-2']);
    const proxy = await cs.long([BIN, 'wait', '--as', 'claude', '--session', W, '--follow'], path.join(root, 'proxy.out'));
    await until(() => (st.listListeners('claude').find((l) => l.session === W) || {}).reader === SEC, 'proxy listener');
    s = ok(await ch.tool('bridge_listen_status', { target: `claude:${W}` })); assert.equal(s.listener, 'proxy'); assert.equal(s.own, false);
    proxy.kill(); await until(() => !st.listListeners('claude').find((l) => l.session === W), 'proxy gone');
    const own = await cw.long([BIN, 'wait', '--as', 'claude', '--session', W, '--follow'], path.join(root, 'own.out'));
    await until(() => (st.listListeners('claude').find((l) => l.session === W) || {}).reader === W, 'own listener');
    s = ok(await ch.tool('bridge_listen_status', { target: `claude:${W}` })); assert.equal(s.listener, 'own'); assert.equal(s.own, true);
    // with its own listener a wake is refused
    assert.match(await cs.tool('bridge_wake', { target: `claude:${W}`, job: 'J-2', request_id: 'req-00000009' }), /REFUSED 目标已有自己的常驻监听/);
    own.kill();
    assert.match(await cw.tool('bridge_listen_status', { target: `claude:${W}` }), /REFUSED/);
    // CLI: the secretary can register; listen-status for a hub
    const cli = await cs.run([BIN, 'wake', '--target', `claude:${W}`, '--job', 'J-2', '--request', 'req-cli-0001']);
    assert.match(cli.out, /"attempt": 1/); assert.match(cli.out, new RegExp(BODY));
    assert.match((await ch.run([BIN, 'listen-status', `claude:${W}`])).out, /"listener": "(none|own|proxy)"/);
    console.log('PASS: wake: secretary-only registration with the fixed sentence, ledger format, idempotent request id (validity not extended), 10-minute gap, 3 per job, not-waiting / stopped / own-listener refused, unreadable ledger -> one alarm, no registration; watcher reminds the secretary once after 5 minutes, escalates to the liaison once 5 minutes after the third, skips cancelled jobs; listen-status none / proxy / own, workers refused; CLI wake and listen-status');
  } catch (e) { console.error(e); process.exitCode = 1; }
  finally {
    for (const c of convs) c.close();
    setTimeout(() => { try { fs.rmSync(root, { recursive: true, force: true }); } catch {} process.exit(); }, 1500);
  }
})();
