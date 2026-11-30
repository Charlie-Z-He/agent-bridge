'use strict';
const testTree = require('./process-tree-fixture')();
Object.assign(process.env, testTree);
// S1 / P1-6 (managed channel, role mode): the sender is what the bridge can verify, never what the
// caller says. Isolated homes; the route check is a stub that logs every call and allows one hub.
// Process topology from test/lib-conversation.js (desktop app → Claude Code → bridge MCP server).
const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
const assert = require('node:assert/strict');
const { spawnSync, spawn } = require('node:child_process');
const { setup, conversation } = require('./lib-conversation');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-identity-test-'));
const BIN = path.resolve(__dirname, '../bin/agent-bridge.js');
const HUB = '00000000-0000-4000-8000-0000000000a1';           // a Codex hub thread (target)
const H = '11111111-1111-4111-8111-111111111111';             // the verified Claude hub session
const O = '22222222-2222-4222-8222-222222222222';             // a session somebody pretends to be
const home = path.join(root, 'ab'); const codexHome = path.join(root, 'codex');
const env = { ...testTree, SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, PATHEXT: process.env.PATHEXT, AGENT_BRIDGE_HOME: home, CODEX_HOME: codexHome, CLAUDE_CONFIG_DIR: path.join(root, 'claude'), AGENT_BRIDGE_DEPTH: '0' };
process.env.AGENT_BRIDGE_HOME = home; process.env.CODEX_HOME = codexHome; process.env.CLAUDE_CONFIG_DIR = env.CLAUDE_CONFIG_DIR;
const convs = [];
(async () => {
  try {
    fs.mkdirSync(path.join(home, 'tasks'), { recursive: true });
    const sdir = path.join(codexHome, 'sessions', '2000', '01', '01'); fs.mkdirSync(sdir, { recursive: true });
    fs.writeFileSync(path.join(sdir, `rollout-x-${HUB}.jsonl`), JSON.stringify({ type: 'session_meta', payload: { id: HUB, cwd: root, originator: 'Codex Desktop' } }) + '\n');
    const stub = path.join(root, 'route.py'); const calls = path.join(root, 'calls.log');
    fs.writeFileSync(stub, [
      'import sys, json',
      `p = json.load(sys.stdin); open(${JSON.stringify(calls)}, "a").write(p["source"] + " " + p["target"] + "\\n")`,
      `ok = p["source"] in (${JSON.stringify('claude:' + H)}, p["target"])`,
      'print(json.dumps({"allowed": True} if ok else {"errors": {"line": "refused"}})); sys.exit(0 if ok else 1)',
    ].join('\n'));
    const py = spawnSync('python', ['-c', 'import sys;print(sys.executable)'], { encoding: 'utf8' }).stdout.trim();
    fs.writeFileSync(path.join(root, 'runtime.json'), JSON.stringify({ python: py, script: stub, db: path.join(root, 'db') }));
    const fakeCodex = path.join(root, 'codex.exe'); fs.copyFileSync(process.execPath, fakeCodex); fs.writeFileSync(path.join(root, 'noop.js'), '');
    const apps = setup(root);
    fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({
      managedChannel: { config: path.join(root, 'runtime.json'), lines: [], rolesEnabled: true, trustedClaudeParents: [apps.desktop] },
      codex: { bin: fakeCodex, queueArgs: [path.join(root, 'noop.js')] },
    }));
    const tasks = () => fs.readdirSync(path.join(home, 'tasks')).length;
    // route calls that carry a sender (early target-only checks, "target target", are not counted)
    const log = () => (fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').split('\n').map((l) => l.trim()).filter((l) => l && l.split(' ')[0] !== l.split(' ')[1]) : []);
    const stopWorkers = () => { for (const f of fs.readdirSync(path.join(home, 'tasks'))) { try { const t = JSON.parse(fs.readFileSync(path.join(home, 'tasks', f))); if (t.dispatch && t.dispatch.worker_pid) process.kill(t.dispatch.worker_pid); } catch {} } };
    const send = (extra = {}) => ({ agent: 'codex', session: HUB, message: 'hello', watch: false, queue: true, ...extra });

    const ch = await conversation(apps, H, env, BIN); convs.push(ch);
    // A: an MCP call in conversation H → verified, the route sees claude:H
    let n = tasks(); let out = await ch.tool('bridge_session_send', send());
    assert.match(out, /^OK /, out); assert.equal(tasks(), n + 1); assert.equal(log().pop(), `claude:${H} codex:${HUB}`);
    await new Promise((r) => setTimeout(r, 3000)); stopWorkers();
    // B: my_session claims another session → refused before anything is written
    n = tasks(); let calls0 = log().length;
    out = await ch.tool('bridge_session_send', send({ my_session: O }));
    assert.match(out, /REFUSED 无法确认发送方身份（my_session（2222.*）与本会话不符）/, out); assert.equal(tasks(), n); assert.equal(log().length, calls0);
    // C: the right session id, but not inside a conversation of the Claude app (e.g. an agent's own shell)
    const mcp = path.resolve(__dirname, '../src/mcp.js');
    const direct = (code, e) => spawnSync(process.execPath, ['-e', code], { env: e, encoding: 'utf8', timeout: 60000 }).stdout;
    out = direct(`require(${JSON.stringify(mcp)}).tools('claude','codex').find(t=>t.name==='bridge_session_send').run(${JSON.stringify(send())}).then(()=>console.log('SENT'),e=>console.log('REFUSED '+e.message))`, { ...env, CLAUDE_CODE_SESSION_ID: H });
    assert.match(out, /REFUSED 无法确认发送方身份（本 MCP 进程不是由 Claude 应用的会话直接启动的）/, out); assert.equal(tasks(), n);
    // C2: a "claude.exe" that was not started by the trusted desktop app (e.g. a copy run from a shell)
    const rogue = spawnSync(apps.code, ['-e', `const r = require('node:child_process').spawnSync(process.argv[1], ['-e', process.argv[2]], { env: JSON.parse(process.argv[3]), encoding: 'utf8' }); process.stdout.write(r.stdout + r.stderr);`, process.execPath,
      `require(${JSON.stringify(mcp)}).tools('claude','codex').find(t=>t.name==='bridge_session_send').run(${JSON.stringify(send())}).then(()=>console.log('SENT'),e=>console.log('REFUSED '+e.message))`, JSON.stringify({ ...env, CLAUDE_CODE_SESSION_ID: H })], { encoding: 'utf8', timeout: 60000 }).stdout;
    assert.match(rogue, /REFUSED 无法确认发送方身份/, rogue); assert.equal(tasks(), n);
    // D: the Codex app's MCP servers carry no thread id → a Codex send is never verified from the
    // process: without my_session it is refused; with it, it is only held until the app's record of
    // the call is found (test/managed-codex-verify.js) - nothing is written or routed now
    out = await ch.tool('bridge_session_send', send(), 'codex');
    assert.match(out, /REFUSED 受控通道开启时，Codex 线程发信须在 my_session 里写明自己的线程号/, out); assert.equal(tasks(), n); assert.equal(log().length, calls0);
    out = await ch.tool('bridge_session_send', send({ my_session: HUB }), 'codex');
    assert.match(out, /^OK .*"status":"held_for_verification"/, out); assert.equal(tasks(), n); assert.equal(log().length, calls0);
    // E: `agent-bridge say` inside conversation H → verified through the tree and the MCP server's real environment
    let r = await ch.run([BIN, 'say', 'codex', HUB, '--no-watch', 'from the cli']);
    assert.match(r.out, /sent from Claude session 1111/, r.out); assert.equal(tasks(), n + 1); assert.equal(log().pop(), `claude:${H} codex:${HUB}`);
    await new Promise((res) => setTimeout(res, 3000)); stopWorkers();
    // F: the same CLI with the environment pointing at another session → refused
    n = tasks(); calls0 = log().length;
    r = await ch.run([BIN, 'say', 'codex', HUB, '--no-watch', 'pretending'], { env: { CLAUDE_CODE_SESSION_ID: O } });
    assert.match(r.out, /无法确认发送方身份（环境变量里的会话号与实际会话不符）/, r.out); assert.equal(tasks(), n); assert.equal(log().length, calls0);
    // G: --from user, and outside any conversation → refused with the hint
    r = await ch.run([BIN, 'say', 'codex', HUB, '--from', 'user', 'hi']);
    assert.match(r.out, /无法确认发送方身份（命令行调用.*不能证明身份）[\s\S]*bridge_session_send/, r.out);
    const outside = spawnSync(process.execPath, [BIN, 'say', 'codex', HUB, 'hi'], { env, encoding: 'utf8', timeout: 60000 });
    assert.match(outside.stdout + outside.stderr, /无法确认发送方身份/); assert.equal(tasks(), n); assert.equal(log().length, calls0);
    // H: other machines: the sender becomes "<agent>@<host>"; our own sessions cannot be claimed;
    // unverified claims do not count; no first-come pinning any more
    const id = require('../src/identity');
    const own = id.remoteIdentity('codex', HUB, 'pc1', true); assert.equal(own.session, null); assert.match(own.why, /本机会话/);
    assert.match(id.remoteIdentity('claude', 'r-1', 'pc1', false).why, /未能核实/);
    assert.deepEqual(id.remoteIdentity('claude', 'r-1', 'pc1', true), { agent: 'claude@pc1', session: 'r-1' });
    assert.deepEqual(id.remoteIdentity('claude', 'r-1', 'pc2', true), { agent: 'claude@pc2', session: 'r-1' });
    // I: a process is pid AND start time (no PID reuse)
    const snapshot = id.procTable();
    const me = snapshot.get(process.pid);
    assert.equal(me.ppid, 0, 'suite has no visible host parent');
    assert.ok(!snapshot.has(process.ppid), 'external host excluded from the process snapshot');
    assert.equal(id.sameProcess(process.pid, me.birth), true); assert.equal(id.sameProcess(process.pid, String(BigInt(me.birth) + 1n)), false);
    console.log('PASS: S1/P1-6 identity: forged my_session / env / --from user / outside a conversation / untrusted claude.exe / Codex MCP refused (zero tasks, zero route calls); verified MCP and CLI pass; remote senders are <agent>@<host>, local sessions cannot be claimed; pid+start time');
  } catch (e) { console.error(e); process.exitCode = 1; }
  finally {
    for (const c of convs) c.close();
    try { for (const f of fs.readdirSync(path.join(home, 'tasks'))) { try { const t = JSON.parse(fs.readFileSync(path.join(home, 'tasks', f))); if (t.dispatch && t.dispatch.worker_pid) process.kill(t.dispatch.worker_pid); } catch {} } } catch {}
    setTimeout(() => { try { fs.rmSync(root, { recursive: true, force: true }); } catch {} process.exit(); }, 1500);
  }
})();
