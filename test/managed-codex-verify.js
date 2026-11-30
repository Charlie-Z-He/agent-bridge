'use strict';
// Gap 1: a Codex thread's bridge_send / bridge_session_send is held, and runs only once the app's own
// record of that call (item_completed / McpToolCall, measured format) is found in the transcript of
// the thread the caller named. Isolated homes; route stub with roles; records written as the app does.
const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const crypto = require('node:crypto');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-codex-verify-test-'));
const home = path.join(root, 'ab'); const codexHome = path.join(root, 'codex');
Object.assign(process.env, { AGENT_BRIDGE_HOME: home, CODEX_HOME: codexHome, CLAUDE_CONFIG_DIR: path.join(root, 'claude'), AGENT_BRIDGE_DEPTH: '0' });
delete process.env.CLAUDE_CODE_SESSION_ID; delete process.env.CODEX_THREAD_ID;
const HUBX = '00000000-0000-7000-8000-00000000aaaa';   // Codex hub (the main line)
const HUB2 = '00000000-0000-7000-8000-00000000bbbb';   // another Codex hub
const W = '00000000-0000-7000-8000-00000000cccc';      // a Codex worker
const H = 'aaaaaaaa-0000-4000-8000-0000000000a1';      // Claude hub
const LIA = 'aaaaaaaa-0000-4000-8000-0000000000b2';    // liaison
const SEC = 'aaaaaaaa-0000-4000-8000-0000000000c3';    // Claude-side secretary
(async () => {
  try {
    fs.mkdirSync(path.join(home, 'tasks'), { recursive: true });
    const sdir = path.join(codexHome, 'sessions', '2026', '11', '29'); fs.mkdirSync(sdir, { recursive: true });
    const tfile = (t) => path.join(sdir, `rollout-2026-11-29T00-00-00-${t}.jsonl`);
    for (const t of [HUBX, HUB2, W]) fs.writeFileSync(tfile(t), JSON.stringify({ type: 'session_meta', payload: { id: t, cwd: root, originator: 'Codex Desktop' } }) + '\n');
    const rolesFile = path.join(root, 'roles.json');
    fs.writeFileSync(rolesFile, JSON.stringify({ [`codex:${HUBX}`]: 'hub', [`codex:${HUB2}`]: 'hub', [`codex:${W}`]: 'worker', [`claude:${H}`]: 'hub', [`claude:${LIA}`]: 'hub', [`claude:${SEC}`]: 'service' }));
    const stub = path.join(root, 'route.py');
    fs.writeFileSync(stub, ['import sys, json', `roles = json.load(open(${JSON.stringify(rolesFile)}))`, 'p = json.load(sys.stdin)',
      'ok = all(roles.get(k) not in (None, "worker") for k in (p["source"], p["target"]))',
      'print(json.dumps({"allowed": True} if ok else {"errors": {"line": "refused"}})); sys.exit(0 if ok else 1)'].join('\n'));
    const py = spawnSync('python', ['-c', 'import sys;print(sys.executable)'], { encoding: 'utf8' }).stdout.trim();
    fs.writeFileSync(path.join(root, 'runtime.json'), JSON.stringify({ python: py, script: stub, db: path.join(root, 'db') }));
    const fakeCodex = path.join(root, 'codex.exe'); fs.copyFileSync(process.execPath, fakeCodex); fs.writeFileSync(path.join(root, 'noop.js'), '');
    const cfg = (extra = {}) => fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ managedChannel: { config: path.join(root, 'runtime.json'), lines: [], rolesEnabled: true, ...extra }, codex: { bin: fakeCodex, queueArgs: [path.join(root, 'noop.js')] } }));
    cfg();
    fs.writeFileSync(path.join(home, 'expectations.json'), JSON.stringify({ notify_session: LIA, also: [], secretary: SEC, threads: {} }));
    const st = require('../src/store'); const cv = require('../src/codex-verify');
    const tool = (name) => require('../src/mcp').tools('codex', 'claude').find((t) => t.name === name);
    const msgs = () => (fs.existsSync(path.join(home, 'messages.jsonl')) ? fs.readFileSync(path.join(home, 'messages.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : []);
    // what the Codex app writes when the call returns (format measured from real transcripts)
    const appRecord = (thread, name, args, result, { status = 'completed' } = {}) => fs.appendFileSync(tfile(thread), JSON.stringify({
      timestamp: new Date().toISOString(), type: 'event_msg',
      payload: { type: 'item_completed', thread_id: thread, turn_id: 'turn-1', item: { type: 'McpToolCall', id: `exec-${crypto.randomUUID()}`, server: 'agent_bridge', tool: name, arguments: args, status, result: { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] } }, completed_at_ms: Date.now() },
    }) + '\n');
    const pendingState = (id) => JSON.parse(fs.readFileSync(path.join(home, 'codex-pending.json'), 'utf8')).find((x) => x.id === id).state;

    // 1 the hub sends: held (nothing delivered), verified once the app's record is there, then delivered as from that thread
    const a1 = { to: 'claude', to_session: H, body: '主线对枢纽的答复', my_session: HUBX };
    const r1 = await tool('bridge_send').run(a1);
    assert.equal(r1.status, 'held_for_verification'); assert.match(r1.pending_id, /^pend_/);
    const n0 = msgs().length;
    await cv.tick(); assert.equal(msgs().length, n0, 'nothing before the record exists');
    appRecord(HUBX, 'bridge_send', a1, r1);
    assert.equal((await cv.tick()).verified, 1);
    const m1 = msgs().pop(); assert.equal(m1.body, '主线对枢纽的答复'); assert.equal(m1.from_session, HUBX); assert.equal(m1.source_verified, true);
    await cv.tick(); assert.equal(msgs().length, n0 + 1, 'checked and run once');
    // 2 a worker claims to be the hub: the app records the call in the worker's OWN transcript → not found → kept back, liaison and secretary told
    cfg({ codexVerifySeconds: 1 });
    const a2 = { to: 'claude', to_session: H, body: '冒充主线', my_session: HUBX };
    const r2 = await tool('bridge_send').run(a2);
    appRecord(W, 'bridge_send', a2, r2);
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal((await cv.tick()).expired, 1); assert.equal(pendingState(r2.pending_id), 'expired');
    assert.ok(!msgs().some((m) => m.body === '冒充主线'));
    const held = JSON.parse(fs.readFileSync(path.join(home, 'route-held.json'), 'utf8')); assert.ok(held.some((h) => h.pending === r2.pending_id));
    const told = msgs().filter((m) => m.thread === 'codex-verify' && m.body.includes(r2.pending_id)).map((m) => m.to_session).sort();
    assert.deepEqual(told, [LIA, SEC].sort());
    // 3 a record whose arguments differ, a failed call, or only model text mentioning the id → not accepted
    cfg({ codexVerifySeconds: 30 });
    const a3 = { to: 'claude', to_session: H, body: '原文', my_session: HUBX };
    const r3 = await tool('bridge_send').run(a3);
    appRecord(HUBX, 'bridge_send', { ...a3, body: '改过的' }, r3);
    appRecord(HUBX, 'bridge_send', a3, r3, { status: 'failed' });
    fs.appendFileSync(tfile(HUBX), JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: `我发了 ${r3.pending_id}` }] } }) + '\n');
    assert.equal((await cv.tick()).verified, 0); assert.equal(pendingState(r3.pending_id), 'pending');
    // 4 a genuine worker is verified as itself and then refused by the role check (nothing delivered)
    const a4 = { to: 'claude', to_session: H, body: '工作线直发', my_session: W };
    const r4 = await tool('bridge_send').run(a4); appRecord(W, 'bridge_send', a4, r4);
    const t4 = await cv.tick(); assert.equal(t4.refused, 1); assert.equal(pendingState(r4.pending_id), 'refused');
    assert.ok(!msgs().some((m) => m.body === '工作线直发'));
    // 5 bridge_session_send from the hub to another Codex hub: after verification a delivery task exists, sent as from the hub
    const a5 = { agent: 'codex', session: HUB2, message: '请复核第一节', watch: false, queue: true, wait_seconds: 30, my_session: HUBX };
    const r5 = await tool('bridge_session_send').run(a5);
    assert.equal(r5.status, 'held_for_verification');
    appRecord(HUBX, 'bridge_session_send', a5, r5);
    assert.equal((await cv.tick()).verified, 1);
    const t5 = st.listTasks({ limit: 1e6, includeDeliveries: true }).find((t) => t.session && t.session.id === HUB2);
    assert.ok(t5 && t5.from_session === HUBX && t5.source_verified === true, JSON.stringify(t5));
    try { if (t5.dispatch && t5.dispatch.worker_pid) process.kill(t5.dispatch.worker_pid); } catch {}
    // 6 without my_session: refused at once
    await assert.rejects(async () => tool('bridge_send').run({ to: 'claude', to_session: H, body: 'x' }), /my_session/);
    console.log('PASS: gap 1: Codex sends held, verified by the app record in the named thread (thread, tool, arguments, status, pending id), run once; a worker claiming the hub -> kept back, liaison and secretary told; changed arguments / failed call / model text not accepted; genuine worker verified as itself then refused; session send verified; my_session required');
  } catch (e) { console.error(e); process.exitCode = 1; }
  finally { setTimeout(() => { try { fs.rmSync(root, { recursive: true, force: true }); } catch {} process.exit(); }, 1000); }
})();
