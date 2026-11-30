'use strict';
const testTree = require('./process-tree-fixture')();
Object.assign(process.env, testTree);
// S2 / P1-5 / P1-7 / P1-8 (managed channel, role mode): every way a message reaches a Claude
// conversation is checked against the CURRENT roles. Roles come from roles.json (the route stub reads
// it on every call, so a test can change them): hubs claude:H, claude:H2, claude:A (queue admin),
// codex:HX; worker claude:W. Both ends must be registered and neither may be a worker.
const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { setup, conversation } = require('./lib-conversation');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-claude-route-test-'));
const BIN = path.resolve(__dirname, '../bin/agent-bridge.js');
const H = 'aaaaaaaa-0000-4000-8000-0000000000a1'; const H2 = 'aaaaaaaa-0000-4000-8000-0000000000b2';
const A = 'aaaaaaaa-0000-4000-8000-0000000000c3'; const W = 'cccccccc-0000-4000-8000-0000000000d4';
const HX = '00000000-0000-4000-8000-0000000000e5';
const home = path.join(root, 'ab'); const claudeDir = path.join(root, 'claude'); const codexHome = path.join(root, 'codex');
const env = { ...testTree, SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, PATHEXT: process.env.PATHEXT, AGENT_BRIDGE_HOME: home, CODEX_HOME: codexHome, CLAUDE_CONFIG_DIR: claudeDir, AGENT_BRIDGE_DEPTH: '0' };
Object.assign(process.env, { AGENT_BRIDGE_HOME: home, CODEX_HOME: codexHome, CLAUDE_CONFIG_DIR: claudeDir });
const convs = [];
(async () => {
  try {
    fs.mkdirSync(path.join(home, 'tasks'), { recursive: true });
    const pdir = path.join(claudeDir, 'projects', 'p'); fs.mkdirSync(pdir, { recursive: true });
    for (const s of [H, H2, A, W]) fs.writeFileSync(path.join(pdir, `${s}.jsonl`), JSON.stringify({ type: 'user', sessionId: s, cwd: root, entrypoint: 'claude-desktop', message: { role: 'user', content: 'hi' }, timestamp: '2000-01-01T00:00:00Z' }) + '\n');
    const sdir = path.join(codexHome, 'sessions', '2000', '01', '01'); fs.mkdirSync(sdir, { recursive: true });
    fs.writeFileSync(path.join(sdir, `rollout-x-${HX}.jsonl`), JSON.stringify({ type: 'session_meta', payload: { id: HX, cwd: root, originator: 'Codex Desktop' } }) + '\n');
    const rolesFile = path.join(root, 'roles.json');
    const roles = (r) => fs.writeFileSync(rolesFile, JSON.stringify(r));
    const base = { [`claude:${H}`]: 'hub', [`claude:${H2}`]: 'hub', [`claude:${A}`]: 'hub', [`codex:${HX}`]: 'hub', [`claude:${W}`]: 'worker' };
    roles(base);
    const stub = path.join(root, 'route.py'); const calls = path.join(root, 'calls.log');
    fs.writeFileSync(stub, [
      'import sys, json',
      `roles = json.load(open(${JSON.stringify(rolesFile)}))`,
      `p = json.load(sys.stdin); open(${JSON.stringify(calls)}, "a").write(p["source"] + " " + p["target"] + "\\n")`,
      'ok = all(roles.get(k) not in (None, "worker") for k in (p["source"], p["target"]))',
      'print(json.dumps({"allowed": True} if ok else {"errors": {"line": "refused"}})); sys.exit(0 if ok else 1)',
    ].join('\n'));
    const py = spawnSync('python', ['-c', 'import sys;print(sys.executable)'], { encoding: 'utf8' }).stdout.trim();
    fs.writeFileSync(path.join(root, 'runtime.json'), JSON.stringify({ python: py, script: stub, db: path.join(root, 'db') }));
    const apps = setup(root);
    const cfgFile = path.join(home, 'config.json');
    const rolesOn = (on) => fs.writeFileSync(cfgFile, JSON.stringify(on ? { managedChannel: { config: path.join(root, 'runtime.json'), lines: [], rolesEnabled: true, trustedClaudeParents: [apps.desktop], queueAdmins: [`claude:${A}`], monitorAdmins: [`claude:${A}`] } } : {}));
    const msgs = () => (fs.existsSync(path.join(home, 'messages.jsonl')) ? fs.readFileSync(path.join(home, 'messages.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : []);
    const tasks = () => fs.readdirSync(path.join(home, 'tasks')).length;
    const ok = (out) => { assert.match(out, /^OK /, out); return JSON.parse(out.slice(3)); };
    const st = require('../src/store');

    // Written before the role mode was on: into W from H, agent-wide, and an old queued delivery into W.
    rolesOn(false);
    st.sendMessage({ from: 'claude', from_session: H, to: 'claude', to_session: W, body: 'old: hub to worker', source_verified: true });
    st.sendMessage({ from: 'codex', to: 'claude', body: 'old: to every claude conversation', notice: true });
    const oldTask = st.createTask({ from: 'claude', to: 'claude', title: 't', details: 'old queued delivery into the worker', mode: 'session', from_session: H });
    st.updateTask(oldTask.id, (x) => { x.session = { id: W, delivery: 'listen' }; });
    assert.ok(!msgs().some((m) => 'source_verified' in m || 'notice' in m || 'routed' in m), 'switched off: no role-mode marks are written (P2-2)');
    rolesOn(true);
    const ch = await conversation(apps, H, env, BIN); const ch2 = await conversation(apps, H2, env, BIN);
    const ca = await conversation(apps, A, env, BIN); const cw = await conversation(apps, W, env, BIN);
    convs.push(ch, ch2, ca, cw);
    const n0 = msgs().length; const t0 = tasks();

    // 1 hub -> worker: session send and bridge_send refused, nothing written
    assert.match(await ch.tool('bridge_session_send', { agent: 'claude', session: W, message: 'work please', headless: true }), /REFUSED [\s\S]*refused/);
    assert.match(await ch.tool('bridge_send', { to: 'claude', to_session: W, body: 'direct' }), /REFUSED/);
    assert.equal(tasks(), t0); assert.equal(msgs().length, n0);
    // 2 hub -> hub: allowed, as from the verified sender; no stored permit on the message
    ok(await ch.tool('bridge_send', { to: 'claude', to_session: H2, body: 'hub to hub' }));
    const hh = msgs().pop(); assert.equal(hh.body, 'hub to hub'); assert.equal(hh.source_verified, true); assert.ok(!('routed' in hh));
    // 3 the worker's exits (bridge_inbox, wait, hook) show none of the old messages
    assert.deepEqual(ok(await cw.tool('bridge_inbox', { peek: true })).messages, []);
    const wt = spawnSync(process.execPath, [BIN, 'wait', '--as', 'claude', '--session', W, '--timeout', '2'], { env, encoding: 'utf8', timeout: 60000 });
    assert.ok(!/old:/.test(wt.stdout), wt.stdout);
    const hk = spawnSync(process.execPath, [BIN, 'hook', '--as', 'claude'], { env, input: JSON.stringify({ session_id: W }), encoding: 'utf8' });
    assert.ok(!/unread message/.test(hk.stdout), hk.stdout);
    assert.ok(JSON.parse(fs.readFileSync(path.join(home, 'route-held.json'), 'utf8')).some((x) => x.to === `claude:${W}`));
    // 4 a bridge notice reaches a hub; an unverified message without sender does not (P1-5: "no
    // sender" is not a notice); a caller cannot read another conversation's inbox
    st.sendMessage({ notice: true, from: 'codex', to: 'claude', to_session: H, body: 'notice: a thread stopped' });
    st.sendMessage({ from: 'codex', to: 'claude', body: 'anonymous: to every claude conversation' });
    const ih = ok(await ch.tool('bridge_inbox', { peek: true })).messages.map((m) => m.body);
    assert.ok(ih.includes('notice: a thread stopped'), ih); assert.ok(!ih.some((b) => /anonymous|old: to every/.test(b)), ih);
    assert.match(await ch.tool('bridge_inbox', { peek: true, my_session: H2 }), /REFUSED 无法确认调用方身份/);
    // 5 the old queued delivery into the worker: refused before posting anything
    spawnSync(process.execPath, [BIN, 'run-task', oldTask.id], { env, encoding: 'utf8', timeout: 60000 });
    assert.equal(st.getTask(oldTask.id).status, 'failed'); assert.equal(msgs().filter((m) => m.task_id === oldTask.id).length, 0);
    // 6 reply relay: a Claude hub asked the Codex hub; the reply goes back as from that thread
    const d = require('../src/dispatch');
    const ask = (from) => { const t = st.createTask({ from: 'claude', to: 'codex', title: 'q', details: 'question', mode: 'session', from_session: from }); return st.updateTask(t.id, (x) => { x.session = { id: HX, delivery: 'queue' }; x.status = 'running'; }); };
    const q1 = ask(H); d.finishSession(q1, true, 'the hub answers');
    assert.ok(ok(await ch.tool('bridge_inbox', { peek: true })).messages.some((m) => m.task_id === q1.id), 'the asking hub gets the reply');
    const q2 = ask(W); d.finishSession(q2, true, 'an answer into a worker');
    assert.equal(msgs().filter((m) => m.task_id === q2.id).length, 0); assert.match(st.getTask(q2.id).reply_refused, /refused/);
    // a merged delivery: each recipient checked on its own
    const q3 = ask(H); const q4 = ask(W);
    const carrier = ask(H2); st.updateTask(carrier.id, (x) => { x.parts = [{ task_id: q3.id, from: 'claude', from_session: H }, { task_id: q4.id, from: 'claude', from_session: W }]; });
    d.finishSession(st.getTask(carrier.id), true, 'merged answer');
    assert.equal(msgs().filter((m) => m.task_id === q3.id).length, 1); assert.equal(msgs().filter((m) => m.task_id === q4.id).length, 0);
    // 7 roles change while a message waits: H -> H2 allowed when sent; H2 becomes a worker → not shown any more
    ok(await ch.tool('bridge_send', { to: 'claude', to_session: H2, body: 'sent while H2 was a hub' }));
    roles({ ...base, [`claude:${H2}`]: 'worker' });
    assert.ok(!st.inbox('claude',{session:H2,includeRead:true}).messages.some(m=>m.id===hh.id));
    assert.ok(!ok(await ch2.tool('bridge_inbox', { peek: true, include_read: true })).messages.some((m) => /while H2 was a hub|hub to hub/.test(m.body)), 'current roles decide at display time');
    roles(base);
    assert.ok(st.inbox('claude',{session:H2,includeRead:true}).messages.some(m=>m.id===hh.id));
    assert.ok(ok(await ch2.tool('bridge_inbox', { peek: true, include_read: true })).messages.some((m) => /while H2 was a hub/.test(m.body)), 'and back once H2 is a hub again');
    // 8 tasks: a worker cannot create one; a hub's task notice is sent as from the hub
    assert.match(await cw.tool('bridge_task_create', { title: 'do it', to: 'claude' }), /REFUSED/);
    const tk = ok(await ch.tool('bridge_task_create', { title: 'review section 1', to: 'codex' }));
    const note = msgs().find((m) => m.task_id === tk.id && /New task/.test(m.body)); assert.equal(note.from_session, H); assert.ok(!note.notice);
    // CLI writers in role mode: refused (send), log needs a verified caller
    assert.match((await ch.run([BIN, 'send', '--to', 'claude', 'hello'])).out, /受控通道开启时请改用 bridge_send/);
    const lg = spawnSync(process.execPath, [BIN, 'log'], { env, encoding: 'utf8' });
    assert.notEqual(lg.status, 0); assert.equal(lg.stdout, ''); assert.match(lg.stderr, /bridge_thread/);
    const hubLog = await ch.run([BIN, 'log']);
    assert.notEqual(hubLog.code, 0); assert.match(hubLog.out, /bridge_thread/);
    assert.ok(!hubLog.out.includes(hh.body));
    // 9 bridge_thread: a worker cannot read hub-to-hub history
    assert.deepEqual(ok(await cw.tool('bridge_thread', { thread: hh.id })), []);
    // 10 queue management: H2 cannot change H's waiting message; all_senders needs queueAdmins
    const waiting = st.createTask({ from: 'claude', to: 'codex', title: 'w', details: 'waiting message', mode: 'session', from_session: H });
    st.updateTask(waiting.id, (x) => { x.session = { id: HX, delivery: 'queue' }; x.queued = true; x.queue_pos = Date.now(); });
    for (const action of ['withdraw', 'move', 'edit']) assert.match(await ch2.tool('bridge_queue', { action, task_id: waiting.id, text: 'changed' }), /REFUSED [\s\S]*only its sender can change it/);
    assert.match(await ch2.tool('bridge_queue', { action: 'withdraw', task_id: waiting.id, my_session: H }), /REFUSED 无法确认调用方身份/);
    assert.match(await ch2.tool('bridge_queue', { action: 'clear', session: HX, all_senders: true }), /REFUSED all_senders 需要清队权限/);
    assert.equal(st.getTask(waiting.id).status, 'open');
    assert.deepEqual(ok(await ca.tool('bridge_queue', { action: 'clear', session: HX, all_senders: true })).cleared, [waiting.id]);
    // 11 watch / expect: verified hub and service lines only; own entries only; alert destinations
    // and others' entries need monitorAdmins (A); workers refused
    assert.match(await cw.tool('bridge_watch', { action: 'add', thread: HX }), /REFUSED/);
    assert.match(await cw.tool('bridge_expect', { action: 'set', thread: HX, state: 'working' }), /REFUSED/);
    ok(await ch.tool('bridge_expect', { action: 'set', thread: HX, state: 'working', note: 'H expects' }));
    assert.match(await ch2.tool('bridge_expect', { action: 'set', thread: HX, state: 'idle' }), /REFUSED 需要监测管理权限/);
    assert.match(await ch2.tool('bridge_expect', { action: 'clear', thread: HX }), /REFUSED 需要监测管理权限/);
    assert.match((await ch2.run([BIN,'expect','set',HX,'--state','working','--session',H])).out,/需要监测管理权限/);
    assert.match(await ch2.tool('bridge_expect',{action:'await',task_id:waiting.id}),/REFUSED 需要监测管理权限/);
    assert.match(await ch.tool('bridge_expect', { action: 'notify', notify_session: H }), /REFUSED 需要监测管理权限/);
    ok(await ch2.tool('bridge_expect', { action: 'status' }));
    ok(await ca.tool('bridge_expect', { action: 'notify', notify_session: A }));
    ok(await ca.tool('bridge_expect', { action: 'set', thread: HX, state: 'idle' }));
    ok(await ch.tool('bridge_watch', { action: 'add', thread: HX }));
    assert.equal(ok(await ch2.tool('bridge_watch', { action: 'remove', thread: HX })).removed, 0, 'H2 cannot remove H\'s watch');
    assert.deepEqual(ok(await ch2.tool('bridge_watch', { action: 'list' })), [], 'H2 sees only its own watches');
    assert.match(await ch2.tool('bridge_watch', { action: 'status', mine: false }), /REFUSED 需要监测管理权限/);
    assert.equal(ok(await ca.tool('bridge_watch', { action: 'list' })).length, 1, 'the admin sees all');
    // the same through the CLI
    assert.match((await ch2.run([BIN, 'expect', 'notify', H2])).out, /需要监测管理权限/);
    assert.match((await ch2.run([BIN, 'watch', 'remove', HX])).out, /removed 0 watch/);
    assert.match((await cw.run([BIN, 'expect', 'set', HX, '--state', 'working'])).out, /refused|无法确认/);
    assert.match((await ca.run([BIN, 'expect', 'notify', A])).out, new RegExp(`notify session: ${A}`));
    console.log('PASS: P1 monitor: watch/expect only for verified hub/service lines, own entries only, notify/secretary and others\' entries need monitorAdmins, workers refused (MCP and CLI)');
    console.log('PASS: S2/P1-5/P1-7/P1-8: hub->worker refused (zero tasks/messages); old, agent-wide and unverified messages held; notices pass, senderless messages do not; own inbox only; old queued task refused; replies routed per recipient (single and merged); role change while waiting takes effect at display; workers cannot create tasks, task notices carry the caller; CLI writers refused; thread history filtered; queue changes only by the verified sender, all_senders only by a queue admin; switched off writes no role-mode marks');
  } catch (e) { console.error(e); process.exitCode = 1; }
  finally {
    for (const c of convs) c.close();
    setTimeout(() => { try { fs.rmSync(root, { recursive: true, force: true }); } catch {} process.exit(); }, 1500);
  }
})();
