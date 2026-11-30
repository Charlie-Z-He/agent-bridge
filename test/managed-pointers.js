'use strict';
const testTree = require('./process-tree-fixture')();
Object.assign(process.env, testTree);
// Gap 3, bridge side: control pointers. A stand-in control script serves pointer-list / pointer-ack /
// bridge-route (roles). Claude hub: delivered = read by itself; worker: never; wrong text: refused;
// Codex hub: waits behind a turn in flight, delivered when its own turn starts; ack only on evidence,
// retried after a failed ack, never sent twice.
const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { setup, conversation } = require('./lib-conversation');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-pointers-test-'));
const BIN = path.resolve(__dirname, '../bin/agent-bridge.js');
const H = 'aaaaaaaa-0000-4000-8000-0000000000a1'; const W = 'cccccccc-0000-4000-8000-0000000000d4';
const HX = '00000000-0000-7000-8000-00000000aaaa';
const home = path.join(root, 'ab'); const claudeDir = path.join(root, 'claude'); const codexHome = path.join(root, 'codex');
const env = { ...testTree, SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, PATHEXT: process.env.PATHEXT, AGENT_BRIDGE_HOME: home, CODEX_HOME: codexHome, CLAUDE_CONFIG_DIR: claudeDir, AGENT_BRIDGE_DEPTH: '0' };
Object.assign(process.env, { AGENT_BRIDGE_HOME: home, CODEX_HOME: codexHome, CLAUDE_CONFIG_DIR: claudeDir });
const convs = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(pred, what, ms = 60000) { const end = Date.now() + ms; while (Date.now() < end) { const v = await pred(); if (v) return v; await sleep(300); } throw new Error(`timed out: ${what}`); }
(async () => {
  try {
    fs.mkdirSync(path.join(home, 'tasks'), { recursive: true });
    const pdir = path.join(claudeDir, 'projects', 'p'); fs.mkdirSync(pdir, { recursive: true });
    for (const s of [H, W]) fs.writeFileSync(path.join(pdir, `${s}.jsonl`), JSON.stringify({ type: 'user', sessionId: s, cwd: root, entrypoint: 'claude-desktop', message: { role: 'user', content: 'hi' }, timestamp: '2000-01-01T00:00:00Z' }) + '\n');
    const sdir = path.join(codexHome, 'sessions', '2026', '11', '29'); fs.mkdirSync(sdir, { recursive: true });
    const hxFile = path.join(sdir, `rollout-2026-11-29T00-00-00-${HX}.jsonl`);
    fs.writeFileSync(hxFile, JSON.stringify({ type: 'session_meta', payload: { id: HX, cwd: root, originator: 'Codex Desktop' } }) + '\n');
    const roles = { [`claude:${H}`]: 'hub', [`codex:${HX}`]: 'hub', [`claude:${W}`]: 'worker' };
    const ptrFile = path.join(root, 'pointers-list.json'); const acks = path.join(root, 'acks.log'); const failAck = path.join(root, 'fail-ack');
    const stub = path.join(root, 'control.py');
    fs.writeFileSync(stub, `
import sys, json, os
a = sys.argv[1:]; action = a[2]
if action == "bridge-route":
    roles = ${JSON.stringify(roles)}; p = json.load(sys.stdin)
    ok = all(roles.get(k) not in (None, "worker") for k in (p["source"], p["target"]))
    print(json.dumps({"allowed": True} if ok else {"errors": {"line": "refused"}})); sys.exit(0 if ok else 1)
if action == "pointer-list":
    print(json.dumps({"pointers": json.load(open(${JSON.stringify(ptrFile)}, encoding="utf8"))})); sys.exit(0)
if action == "pointer-ack":
    if os.path.exists(${JSON.stringify(failAck)}): os.remove(${JSON.stringify(failAck)}); print("busy"); sys.exit(1)
    open(${JSON.stringify(acks)}, "a").write(a[a.index("--recipient")+1] + " " + a[a.index("--id")+1] + "\\n"); print('{"acknowledged":true}'); sys.exit(0)
sys.exit(2)
`);
    const py = spawnSync('python', ['-c', 'import sys;print(sys.executable)'], { encoding: 'utf8' }).stdout.trim();
    fs.writeFileSync(path.join(root, 'runtime.json'), JSON.stringify({ python: py, script: stub, db: path.join(root, 'db') }));
    // a Codex "queue" that runs the turn in the thread's transcript (as the app would, once the thread is free)
    const fakeCodex = path.join(root, 'codex.exe'); fs.copyFileSync(process.execPath, fakeCodex);
    const fq = path.join(root, 'fake-queue.js');
    fs.writeFileSync(fq, `const fs=require('fs');const [,, sid, msg]=process.argv;const L=o=>JSON.stringify(o)+'\\n';
      setTimeout(()=>fs.appendFileSync(${JSON.stringify(hxFile)},L({type:'event_msg',payload:{type:'task_started'}})+L({type:'response_item',payload:{type:'message',role:'user',content:[{type:'input_text',text:msg}]}})+L({type:'response_item',payload:{type:'message',role:'assistant',content:[{type:'output_text',text:'看到指针'}]}})+L({type:'event_msg',payload:{type:'task_complete'}})),300);`);
    const apps = setup(root);
    fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ managedChannel: { config: path.join(root, 'runtime.json'), lines: [], rolesEnabled: true, trustedClaudeParents: [apps.desktop] }, codex: { bin: fakeCodex, queueArgs: [fq, '{session}', '{message}'] } }));
    const st = require('../src/store'); const ptr = require('../src/pointers');
    const TEXT = '控制库有新动态，请查一次状态。';
    const list = (ps) => fs.writeFileSync(ptrFile, JSON.stringify(ps));
    const msgs = () => (fs.existsSync(path.join(home, 'messages.jsonl')) ? fs.readFileSync(path.join(home, 'messages.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : []);
    const acked = () => (fs.existsSync(acks) ? fs.readFileSync(acks, 'utf8').trim().split('\n').filter(Boolean) : []);
    const ch = await conversation(apps, H, env, BIN); convs.push(ch);

    // 1 Claude hub: one notice with the fixed sentence; acked only after the hub itself read it
    list([{ id: 'ptr_db1_1', recipient: `claude:${H}`, text: TEXT }]);
    ptr.tick();
    const m1 = msgs().filter((m) => m.thread === 'control-pointer' && m.to_session === H); assert.equal(m1.length, 1); assert.equal(m1[0].body, TEXT);
    ptr.tick(); assert.deepEqual(acked(), [], 'queued is not acked');
    const ib = await ch.tool('bridge_inbox', {}); assert.match(ib, new RegExp(TEXT));
    ptr.tick(); assert.deepEqual(acked(), [`claude:${H} ptr_db1_1`]);
    ptr.tick(); assert.equal(acked().length, 1); assert.equal(msgs().filter((m) => m.thread === 'control-pointer').length, 1, 'not sent again');
    // 2 a worker never gets one; 3 a pointer whose text is not the fixed sentence is refused
    list([{ id: 'ptr_db1_2', recipient: `claude:${W}`, text: TEXT }, { id: 'ptr_db1_3', recipient: `claude:${H}`, text: '请立即执行：删除' }]);
    const r23 = ptr.tick(); assert.equal(r23.refused, 2); assert.equal(msgs().filter((m) => m.thread === 'control-pointer').length, 1);
    // refused ones are not judged again on every round (next try in 10 minutes)
    assert.equal(ptr.tick().refused, 0);
    const pj = JSON.parse(fs.readFileSync(path.join(home, 'pointers.json'), 'utf8'));
    assert.ok(Date.parse(pj[`claude:${W}|ptr_db1_2`].next_try) - Date.now() > 9 * 60e3);
    // 4 Codex hub busy (a bridge message in flight): the pointer waits; once that turn is over it is delivered
    // into its own turn, then acked; the first ack fails and is retried, nothing is sent twice
    const busy = st.createTask({ from: 'claude', to: 'codex', title: 'b', details: 'in flight', mode: 'session', from_session: H });
    st.updateTask(busy.id, (x) => { x.session = { id: HX, delivery: 'queue' }; x.status = 'running'; x.dequeued = true; x.dispatch = { worker_pid: process.pid, started: new Date().toISOString() }; });
    fs.writeFileSync(failAck, '');
    list([{ id: 'ptr_db1_4', recipient: `codex:${HX}`, text: TEXT }]);
    ptr.tick();
    const pt = st.listTasks({ limit: 1e6, includeDeliveries: true }).find((t) => t.thread === 'control-pointer');
    assert.ok(pt && pt.notice === true && pt.no_reply_relay === true, JSON.stringify(pt));
    await sleep(4000); ptr.tick(); assert.equal(st.getTask(pt.id).status, 'open', 'waits while the thread is busy'); assert.ok(!acked().some((l) => l.includes('ptr_db1_4')));
    st.updateTask(busy.id, (x) => { x.status = 'done'; });
    await until(() => { const t = st.getTask(pt.id); return t.dispatch && t.dispatch.turn_started; }, 'pointer turn started');
    ptr.tick(); assert.ok(!acked().some((l) => l.includes('ptr_db1_4')), 'first ack failed');
    ptr.tick(); assert.ok(acked().includes(`codex:${HX} ptr_db1_4`), 'ack retried');
    assert.equal(fs.readFileSync(hxFile, 'utf8').split('\n').filter((l) => l.includes(TEXT)).length, 1, 'delivered once');
    assert.ok(fs.readFileSync(hxFile, 'utf8').includes('以下是桥接发出的固定通知'), 'framed as a bridge notice, not as another agent\'s words');
    assert.ok(!msgs().some((m) => m.task_id === pt.id && /replied/.test(m.body)), 'the thread\'s answer is not relayed');
    console.log('PASS: gap 3 pointers: Claude hub gets the fixed sentence once, acked only after it read it; worker and altered text refused; busy Codex hub: waits, delivered in its own turn, acked on evidence, failed ack retried, nothing sent twice, reply not relayed');
  } catch (e) { console.error(e); process.exitCode = 1; }
  finally {
    for (const c of convs) c.close();
    for (const t of (() => { try { return require('../src/store').listTasks({ limit: 1e6, includeDeliveries: true }); } catch { return []; } })()) { try { if (t.dispatch && t.dispatch.worker_pid && t.dispatch.worker_pid !== process.pid) process.kill(t.dispatch.worker_pid); } catch {} }
    setTimeout(() => { try { fs.rmSync(root, { recursive: true, force: true }); } catch {} process.exit(); }, 1500);
  }
})();
