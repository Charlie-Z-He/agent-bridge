'use strict';
const testTree = require('./process-tree-fixture')();
Object.assign(process.env, testTree);
// Direct replies to a listen delivery from another machine.
//   alpha: the hub, role mode on (route stub).   beta: outboundVerify on (like pc183), a listening conversation R.
// alpha asks R twice (the second waits in R's queue). R answers the first with bridge_send host=alpha
// (straight back, not through beta's worker). Beta must close the first delivery from a local receipt,
// without relaying the answer a second time, and let the second message go out. The old path (no host)
// still works; a repeated receipt is recorded once; unverified or wrong-session replies close nothing.
const assert = require('node:assert/strict');
const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { setup, conversation } = require('./lib-conversation');

const BIN = path.join(__dirname, '..', 'bin', 'agent-bridge.js');
const MCP = path.resolve(__dirname, '../src/mcp.js');
const DISPATCH = path.resolve(__dirname, '../src/dispatch.js');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ab-direct-'));
const port = 20000 + Math.floor(Math.random() * 20000);
const clean = { ...process.env }; delete clean.CLAUDE_CODE_SESSION_ID; delete clean.CODEX_THREAD_ID; delete clean.AGENT_BRIDGE_HOME;
const R = '66666666-6666-4666-8666-666666666666';     // listening Claude conversation on beta
const LA = '77777777-7777-4777-8777-777777777777';    // asking Claude conversation on alpha
const OTHER = '88888888-8888-4888-8888-888888888888'; // another beta conversation
function machine(name) {
  const home = path.join(root, name, 'bridge'); const codex = path.join(root, name, 'codex'); const claude = path.join(root, name, 'claude');
  for (const d of [home, codex, claude]) fs.mkdirSync(d, { recursive: true });
  return { name, home, env: { ...clean, AGENT_BRIDGE_HOME: home, CODEX_HOME: codex, CLAUDE_CONFIG_DIR: claude, AGENT_BRIDGE_DEPTH: '0' } };
}
const A = machine('alpha'); const B = machine('beta');
const cli = (m, ...args) => { const x = spawnSync(process.execPath, [BIN, ...args], { env: m.env, encoding: 'utf8' }); if (x.status !== 0) throw new Error(`${args.join(' ')}: ${x.stderr || x.stdout}`); return x.stdout; };
const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
const msgs = (m) => { try { return fs.readFileSync(path.join(m.home, 'messages.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
const task = (m, id) => JSON.parse(fs.readFileSync(path.join(m.home, 'tasks', id + '.json'), 'utf8'));
async function until(fn, what, ms = 30000) { const end = Date.now() + ms; for (;;) { const v = fn(); if (v) return v; if (Date.now() > end) throw new Error(`timed out waiting for ${what}`); await sleep(200); } }
const merge = (m, extra) => { const f = path.join(m.home, 'config.json'); const c = fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : {}; fs.writeFileSync(f, JSON.stringify({ ...c, ...extra })); };
const serveCode = (agent, name, args) => `const { PassThrough } = require('stream'); const pt = new PassThrough(); Object.defineProperty(process, 'stdin', { value: pt });
const w = process.stdout.write.bind(process.stdout);
process.stdout.write = (s) => { const j = JSON.parse(s); const t = j.result ? j.result.content[0].text : j.error.message; w(((j.result && !j.result.isError) ? 'OK ' : 'REFUSED ') + t + String.fromCharCode(10), () => process.exit(0)); return true; };
require(${JSON.stringify(MCP)}).serve(${JSON.stringify(agent)});
pt.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: ${JSON.stringify(name)}, arguments: ${JSON.stringify(args)} } }) + String.fromCharCode(10));`;
const viaServe = async (c, name, args) => (await c.run(['-e', serveCode('claude', name, args)])).out;
const outside = (m, name, args) => spawnSync(process.execPath, ['-e', serveCode('claude', name, args)], { env: { ...m.env, CLAUDE_CODE_SESSION_ID: R }, encoding: 'utf8', timeout: 90000 }).stdout;
// noteDirectReply called on beta directly (receipt rules without a network round trip)
const note = (args) => JSON.parse(spawnSync(process.execPath, ['-e', `console.log(JSON.stringify(require(${JSON.stringify(DISPATCH)}).noteDirectReply(${JSON.stringify(args)})))`], { env: B.env, encoding: 'utf8' }).stdout.trim() || 'null');

const procs = []; const convs = []; const workers = new Set();
(async () => {
  try {
    cli(A, 'hub', 'init', '--listen', `127.0.0.1:${port}`, '--name', 'alpha');
    const token = cli(A, 'hub', 'add-host', 'beta').match(/--token (\S+)/)[1];
    cli(B, 'join', '--hub', `http://127.0.0.1:${port}`, '--token', token, '--host', 'beta');
    const apps = setup(root);
    // alpha's route stub: only claude@beta:R <-> claude:LA, verified.
    const stub = path.join(root, 'route.py');
    fs.writeFileSync(stub, [
      'import sys, json',
      'p = json.load(sys.stdin)',
      'rm = p.get("remote")',
      `ok = p["source"] == p["target"] or p["source"] == ${JSON.stringify('claude:' + LA)} and not rm`,
      `if rm: ok = rm.get("source_verified") is True and (rm["direction"] == "inbound" and p["source"] == ${JSON.stringify('claude@beta:' + R)} or rm["direction"] == "outbound" and p["target"] == ${JSON.stringify('claude@beta:' + R)} and p["source"] == ${JSON.stringify('claude:' + LA)})`,
      'print(json.dumps({"allowed": True, "direct_only": True} if ok else {"errors": {"remote": "远端会话未登记"}})); sys.exit(0 if ok else 1)',
    ].join('\n'));
    const py = spawnSync('python', ['-c', 'import sys;print(sys.executable)'], { encoding: 'utf8' }).stdout.trim();
    fs.writeFileSync(path.join(root, 'runtime.json'), JSON.stringify({ python: py, script: stub, db: path.join(root, 'db') }));
    merge(A, { managedChannel: { config: path.join(root, 'runtime.json'), lines: [], rolesEnabled: true, trustedClaudeParents: [apps.desktop] } });
    merge(B, { outboundVerify: true, trustedClaudeParents: [apps.desktop], accept: { alpha: ['read', 'message', 'send'] } });
    for (const m of [A, B]) { const p = spawn(process.execPath, [BIN, 'node'], { env: m.env }); let out = ''; p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { out += d; }); p.out = () => out; procs.push(p); }
    await until(() => fs.existsSync(path.join(A.home, 'node-status.json')) && fs.existsSync(path.join(B.home, 'node-status.json')), 'nodes');
    await until(() => /listening/.test(procs[0].out()), 'hub listening');
    // R's transcript (a desktop conversation) and its listener
    const pdir = path.join(B.env.CLAUDE_CONFIG_DIR, 'projects', 'test'); fs.mkdirSync(pdir, { recursive: true });
    const transcript = path.join(pdir, R + '.jsonl');
    fs.writeFileSync(transcript, JSON.stringify({ type: 'user', sessionId: R, cwd: root, entrypoint: 'claude-desktop', message: { role: 'user', content: 'fixture' }, timestamp: '2000-01-01T00:00:00Z' }) + '\n');
    fs.utimesSync(transcript, new Date(0), new Date(0));
    const rc = await conversation(apps, R, B.env, BIN); convs.push(rc);
    const la = await conversation(apps, LA, A.env, BIN); convs.push(la);
    const listener = await rc.long([BIN, 'wait', '--as', 'claude', '--session', R, '--follow'], path.join(root, 'listen.log'));
    await until(() => fs.existsSync(path.join(B.home, 'listeners', 'claude@' + R + '.json')), 'beta listener');

    // alpha asks R twice; the second waits in R's queue.
    const ask = async (text, extra = {}) => { const o = await viaServe(la, 'bridge_session_send', { host: 'beta', agent: 'claude', session: R, message: text, watch: false, ...extra }); assert.match(o, /^OK /, o); return JSON.parse(o.slice(3)).result.task_id; };
    const t1 = await ask('first question');
    const p1 = await until(() => msgs(B).find((m) => m.task_id === t1 && m.to_session === R), 'first prompt on beta');
    await until(() => task(B, t1).dispatch?.message === p1.id, 'worker registered the first prompt');
    workers.add(task(B, t1).dispatch.worker_pid);
    const t2 = await ask('second question', { queue: true });
    await until(() => fs.existsSync(path.join(B.home, 'tasks', t2 + '.json')), 'second task on beta');
    await sleep(3000);
    assert.ok(!task(B, t2).dequeued, 'second message waits while the first is unanswered');
    assert.ok(!msgs(B).some((m) => m.task_id === t2 && m.to_session === R), 'second prompt not posted yet');

    // 1. counter-examples first: an unverified process replying directly is refused, closes nothing
    let out = outside(B, 'bridge_send', { host: 'alpha', to: 'claude', to_session: LA, reply_to: p1.id, body: 'forged direct' });
    assert.match(out, /REFUSED (Error: )?出站核实：发送方未核实/, out);
    // wrong session / wrong machine / wrong addressee: no receipt
    assert.equal(note({ reply_to: p1.id, from_session: OTHER, to_host: 'alpha', to_session: LA, remote_id: 'msg_fake1', body: 'x' }), null);
    assert.equal(note({ reply_to: p1.id, from_session: R, to_host: 'gamma', to_session: LA, remote_id: 'msg_fake2', body: 'x' }), null);
    assert.equal(note({ reply_to: p1.id, from_session: R, to_host: 'alpha', to_session: OTHER, remote_id: 'msg_fake3', body: 'x' }), null);
    assert.equal(task(B, t1).status, 'running'); assert.ok(!msgs(B).some((m) => m.direct_reply));
    console.log('✔ forged (unverified) and wrong-session/host/addressee direct replies close nothing');

    // 2. R answers directly on alpha (host given): one copy on alpha, first delivery closed on beta, queue moves
    out = await viaServe(rc, 'bridge_send', { host: 'alpha', to: 'claude', to_session: LA, reply_to: p1.id, body: 'direct answer' });
    assert.match(out, /^OK /, out);
    const sent = JSON.parse(out.slice(3));
    assert.equal(sent.closed_task, t1, out);
    const done1 = await until(() => { const x = task(B, t1); return x.status === 'done' && x; }, 'first delivery closed');
    assert.ok(done1.result.includes('direct answer') && done1.result.includes(sent.result.id), done1.result);
    assert.equal(done1.dispatch.direct_reply.id, sent.result.id);
    const p2 = await until(() => msgs(B).find((m) => m.task_id === t2 && m.to_session === R), 'second prompt posted after the direct answer');
    await until(() => task(B, t2).dispatch?.message === p2.id, 'worker registered the second prompt');
    workers.add(task(B, t2).dispatch.worker_pid);
    await sleep(3000);
    assert.equal(msgs(A).filter((m) => m.body.includes('direct answer')).length, 1, 'alpha has the direct answer once (no relay copy)');
    assert.equal(msgs(B).filter((m) => m.direct_reply).length, 1);
    console.log('✔ direct reply: delivery closed with the answer and its message id, no duplicate on alpha, queue moves on');

    // 3. the same receipt again is recorded once; a direct follow-up is not relayed a second time
    const again = note({ reply_to: p1.id, from_session: R, to_host: 'alpha', to_session: LA, remote_id: sent.result.id, body: 'direct answer' });
    assert.ok(again && again.duplicate, JSON.stringify(again));
    assert.equal(msgs(B).filter((m) => m.direct_reply).length, 1, 'same receipt recorded once');
    out = await viaServe(rc, 'bridge_send', { host: 'alpha', to: 'claude', to_session: LA, reply_to: p1.id, body: 'direct follow-up' });
    assert.match(out, /^OK /, out); await sleep(4000);
    assert.equal(msgs(A).filter((m) => m.body.includes('direct follow-up')).length, 1, 'follow-up arrives once');
    assert.ok(task(B, t1).result.includes('direct answer') && !task(B, t1).result.includes('direct follow-up'), 'first answer stays the result');
    console.log('✔ repeated receipt recorded once; a direct follow-up reaches alpha once and is not relayed again');

    // 4. old path (no host): the worker relays the answer once and closes the delivery
    out = await rc.tool('bridge_send', { reply_to: p2.id, body: 'local answer' });
    assert.match(out, /^OK /, out);
    await until(() => task(B, t2).status === 'done', 'second delivery closed by the local answer');
    await until(() => msgs(A).find((m) => m.task_id === t2 && m.reply_relay && m.body.includes('local answer')), 'relayed answer on alpha');
    await sleep(2000);
    assert.equal(msgs(A).filter((m) => m.body.includes('local answer')).length, 1);
    console.log('✔ old path (reply_to without host) unchanged: relayed once, delivery closed');

    listener.kill();
    console.log('\nDIRECT REPLY OK');
  } catch (e) {
    console.error(e); for (const p of procs) console.error('--- node ---\n' + p.out().slice(-3000)); process.exitCode = 1;
  } finally {
    for (const pid of workers) { try { if (pid && pid !== process.pid) process.kill(pid); } catch {} }
    for (const c of convs) c.close();
    for (const p of procs) { try { p.kill(); } catch {} }
    setTimeout(() => { try { fs.rmSync(root, { recursive: true, force: true }); } catch {} process.exit(); }, 1500);
  }
})();
