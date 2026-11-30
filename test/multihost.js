'use strict';
const testTree = require('./process-tree-fixture')();
Object.assign(process.env, testTree);
// Multi-host test: two "machines" (separate stores, separate fake Codex homes) and a hub, all on
// 127.0.0.1. Run: node test/multihost.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const BIN = path.join(__dirname, '..', 'bin', 'agent-bridge.js');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ab-multi-'));
const port = 20000 + Math.floor(Math.random() * 20000);
const clean = { ...process.env }; delete clean.CLAUDE_CODE_SESSION_ID; delete clean.CODEX_THREAD_ID; delete clean.AGENT_BRIDGE_HOME;

function machine(name) {
  const home = path.join(root, name, 'bridge'); const codex = path.join(root, name, 'codex'); const claude = path.join(root, name, 'claude');
  for (const d of [home, codex, claude]) fs.mkdirSync(d, { recursive: true });
  return { name, home, codex, env: { ...clean, AGENT_BRIDGE_HOME: home, CODEX_HOME: codex, CLAUDE_CONFIG_DIR: claude, AGENT_BRIDGE_DEPTH: '0' } };
}
const A = machine('alpha'); const B = machine('beta');
const cli = (m, ...args) => {
  const r = spawnSync(process.execPath, [BIN, ...args], { env: m.env, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`${args.join(' ')} failed: ${r.stderr || r.stdout}`);
  return r.stdout;
};
const L = (o) => JSON.stringify(o) + '\n';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const msgs = (m) => { try { return fs.readFileSync(path.join(m.home, 'messages.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
async function until(fn, what, ms = 15000) {
  const end = Date.now() + ms;
  for (;;) { const v = fn(); if (v) return v; if (Date.now() > end) throw new Error(`timed out waiting for ${what}`); await sleep(200); }
}

function mcp(m, as, session) {
  const env = { ...m.env, [as === 'claude' ? 'CLAUDE_CODE_SESSION_ID' : 'CODEX_THREAD_ID']: session };
  const p = spawn(process.execPath, [BIN, 'serve', '--as', as], { env });
  let buf = ''; const wait = new Map(); let n = 0;
  p.stdout.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { const x = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1); wait.get(x.id)?.(x); } });
  p.stderr.on('data', (d) => process.stderr.write(`[${m.name}/${as}] ${d}`));
  const rpc = (method, params) => new Promise((res) => { const id = ++n; wait.set(id, res); p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); });
  const call = (name, args = {}) => rpc('tools/call', { name, arguments: args }).then((r) => {
    if (r.error) throw new Error(r.error.message);
    const tx = r.result.content[0].text; if (r.result.isError) throw new Error(tx); return JSON.parse(tx);
  });
  return { p, rpc, call };
}

const procs = [];
function startNode(m) {
  const p = spawn(process.execPath, [BIN, 'node'], { env: m.env });
  let out = ''; p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { out += d; });
  procs.push(p); p.out = () => out;
  return p;
}

(async () => {
  try {
    // ---- setup: alpha is the hub; beta joins with its own token ----
    cli(A, 'hub', 'init', '--listen', `127.0.0.1:${port}`, '--name', 'alpha');
    const added = cli(A, 'hub', 'add-host', 'beta');
    const token = added.match(/--token (\S+)/)[1];
    const gammaToken = cli(A, 'hub', 'add-host', 'gamma', '--ip', '198.51.100.9').match(/--token (\S+)/)[1];
    assert.ok(!fs.readFileSync(path.join(A.home, 'hub.json'), 'utf8').includes(token), 'hub stores only a hash of the token');
    cli(B, 'join', '--hub', `http://127.0.0.1:${port}`, '--token', token, '--host', 'beta');
    assert.match(cli(A, 'hub', 'firewall'), /-LocalPort \d+ -RemoteAddress 198\.51\.100\.9.*-Profile Private/);
    const hubLine = JSON.parse(fs.readFileSync(path.join(A.home, 'hub.json'), 'utf8'));
    assert.deepEqual(hubLine.hosts.alpha.ips, [], 'loopback hub: no pin (a LAN hub pins itself to its LAN address)');

    // fake Codex app thread on beta
    const thread = '0000dddd-1111-2222-3333-444455556666';
    const sdir = path.join(B.codex, 'sessions', '2026', '01', '01'); fs.mkdirSync(sdir, { recursive: true });
    const tfile = path.join(sdir, `rollout-2026-01-01T00-00-00-${thread}.jsonl`);
    fs.writeFileSync(tfile, L({ type: 'session_meta', payload: { id: thread, cwd: B.home, originator: 'Codex Desktop' } }) +
      L({ type: 'event_msg', timestamp: new Date(Date.now() - 60e3).toISOString(), payload: { type: 'task_started' } }) +
      L({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '在 beta 上做存档系统' }] } }) +
      L({ type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '存档系统做好了' }] } }) +
      L({ type: 'event_msg', timestamp: new Date(Date.now() - 59e3).toISOString(), payload: { type: 'task_complete' } }));

    // ---- hub security ----
    const hit = (tok) => fetch(`http://127.0.0.1:${port}/hosts`, { method: 'POST', headers: { authorization: `Bearer ${tok}` }, body: '{}' }).then((r) => r.status);
    startNode(A); startNode(B);
    await until(() => fs.existsSync(path.join(A.home, 'node-status.json')) && fs.existsSync(path.join(B.home, 'node-status.json')), 'nodes');
    await until(() => /listening/.test(procs[0].out()), 'hub listening');
    assert.equal(await hit('wrong-token'), 401, 'bad token refused');
    assert.equal(await hit(gammaToken), 401, 'token pinned to another IP refused');
    assert.equal(await hit(token), 200, 'good token accepted');
    console.log('✔ hub: hashed tokens, bad/foreign-IP tokens refused, firewall rule');

    // ---- tools from alpha's Claude ----
    const ca = mcp(A, 'claude', 'sess-alpha');
    const tl = await ca.rpc('tools/list', {});
    const names = tl.result.tools.map((t) => t.name);
    assert.ok(names.includes('bridge_hosts'));
    assert.ok(tl.result.tools.find((t) => t.name === 'bridge_session_read').inputSchema.properties.host, 'host parameter offered');
    assert.ok(!tl.result.tools.find((t) => t.name === 'bridge_inbox').inputSchema.properties.host, 'inbox stays local');
    const hs = await ca.call('bridge_hosts');
    assert.equal(hs.this_machine, 'alpha'); assert.deepEqual(hs.hosts.map((h) => h.host).sort(), ['alpha', 'beta', 'gamma']);

    const sl = await ca.call('bridge_sessions_list', { host: 'beta', agent: 'codex' });
    assert.equal(sl.host, 'beta'); assert.ok(JSON.stringify(sl.result).includes(thread), 'beta\'s Codex threads listed from alpha');
    const rd = await ca.call('bridge_session_read', { host: 'beta', agent: 'codex', id: thread });
    assert.ok(JSON.stringify(rd.result).includes('存档系统做好了'), 'beta\'s thread read from alpha');
    await assert.rejects(ca.call('bridge_inbox', { host: 'beta' }), /only works on this machine/);
    console.log('✔ read another machine\'s sessions (sessions_list, session_read); inbox stays local');

    // ---- messages both ways, replies routed back to the exact session ----
    const sent = await ca.call('bridge_send', { host: 'beta', to: 'codex', body: 'ping from alpha' });
    assert.equal(sent.result.from_host, 'alpha');
    const cb = mcp(B, 'codex', thread);
    const ib = await cb.call('bridge_inbox', {});
    const got = ib.messages.find((m) => m.body === 'ping from alpha');
    assert.ok(got, 'message arrived in beta\'s Codex inbox');
    await cb.call('bridge_send', { to: 'claude', reply_to: got.id, body: 'pong from beta' });
    const back = await until(() => msgs(A).find((m) => m.body === 'pong from beta'), 'reply on alpha');
    assert.equal(back.from_host, 'beta'); assert.equal(back.to_session, 'sess-alpha');
    const ia = await ca.call('bridge_inbox', {});
    assert.ok(ia.messages.some((m) => m.body === 'pong from beta'), 'reply in alpha Claude\'s inbox (wakes /listen like a local one)');
    assert.ok(!msgs(B).filter((m) => m.body === 'pong from beta').some((m) => m.to_host !== 'alpha'), 'the copy left on beta is marked for alpha');
    const ib2 = await cb.call('bridge_inbox', { include_read: true });
    assert.ok(!ib2.messages.some((m) => m.body === 'pong from beta'), 'beta does not see its outgoing reply as its own inbox');
    console.log('✔ messages across machines; replies return to the exact session');

    // An addressed inbox message (not remote tool RPC) must receive a correlated refusal.
    const configFile = path.join(B.home, 'config.json');
    const originalConfig = fs.readFileSync(configFile,'utf8');
    try {
      for (const [lines,reason] of [[[thread],/该线由受控通道管理/],[null,/配置无效/]]) {
        fs.writeFileSync(configFile,JSON.stringify({...JSON.parse(originalConfig),
          managedChannel:{config:path.join(B.home,'control.json'),lines}}));
        const sent = await ca.call('bridge_send',{to:'codex',to_session:thread,reply_to:back.id,body:'ordinary remote fixture'});
        assert.equal(sent.to_host,'beta');
        const receipt = await until(()=>msgs(A).find(m=>m.reply_to===sent.id && m.delivery_status==='refused'),'remote refusal');
        assert.match(receipt.body,reason);
        assert.equal(receipt.to_session,'sess-alpha');
        assert.equal(receipt.from_host,'beta');
        assert.equal(msgs(B).filter(m=>m.id===sent.id).length,0);
        assert.ok(!fs.existsSync(path.join(B.home,'tasks')) ||
          !fs.readdirSync(path.join(B.home,'tasks')).some(f=>f.endsWith('.json') &&
            JSON.parse(fs.readFileSync(path.join(B.home,'tasks',f))).relay_of===sent.id));
      }
    } finally {fs.writeFileSync(configFile,originalConfig);}
    console.log('✔ remote managed target and malformed policy: refusal at sender, zero target jobs/inbox messages');

    // S2: with the role mode on, a message from another machine into a Claude conversation is
    // checked by the target machine too; a sender alpha could not verify is refused there, with a
    // receipt, and nothing reaches beta's inbox.
    try {
      fs.writeFileSync(configFile,JSON.stringify({...JSON.parse(originalConfig),
        managedChannel:{config:path.join(B.home,'control.json'),lines:[],rolesEnabled:true}}));
      // alpha knows that conversation lives on beta (as if learned from traffic)
      const hostsFile = path.join(A.home,'sessions-hosts.json');
      fs.writeFileSync(hostsFile,JSON.stringify({...(fs.existsSync(hostsFile)?JSON.parse(fs.readFileSync(hostsFile,'utf8')):{}),'sess-beta-worker':{host:'beta',seen:new Date().toISOString()}}));
      const sent = await ca.call('bridge_send',{to:'claude',to_session:'sess-beta-worker',body:'into a beta claude conversation'});
      assert.equal(sent.to_host,'beta');
      const receipt = await until(()=>msgs(A).find(m=>m.reply_to===sent.id && m.delivery_status==='refused'),'remote refusal (claude target)');
      assert.equal(receipt.to_session,'sess-alpha');
      assert.equal(msgs(B).filter(m=>m.id===sent.id).length,0);
    } finally {fs.writeFileSync(configFile,originalConfig);}
    console.log('✔ S2 remote Claude target in role mode: unverified sender refused at the target machine, receipt, zero inbox messages');

    // ---- permissions: decided by the target machine ----
    await assert.rejects(ca.call('bridge_session_send', { host: 'beta', session: thread, message: 'x' }), /does not allow "send" from alpha[\s\S]*agent-bridge allow alpha/);
    await assert.rejects(ca.call('bridge_task_create', { host: 'beta', title: '修复存档', mode: 'inbox' }), /does not allow "task"/);
    cli(B, 'allow', 'alpha', 'read,message,task');
    const tk = await ca.call('bridge_task_create', { host: 'beta', title: '修复存档', details: '读档后背包为空', mode: 'inbox' });
    assert.equal(tk.host, 'beta');
    const taskId = tk.result.id || tk.result.task_id;
    assert.ok(fs.existsSync(path.join(B.home, 'tasks', `${taskId}.json`)), 'task lives on beta');
    await cb.call('bridge_task_claim', { id: taskId });
    await cb.call('bridge_task_update', { id: taskId, status: 'done', result: '已修复：读档时恢复背包' });
    await until(() => msgs(A).find((m) => m.task_id === taskId && /已修复/.test(m.body)), 'task result on alpha');
    const tg = await ca.call('bridge_task_get', { host: 'beta', id: taskId });
    assert.equal(tg.result.status, 'done');
    cli(B, 'allow', 'alpha', 'none');
    await assert.rejects(ca.call('bridge_sessions_list', { host: 'beta' }), /does not allow "read"/);
    cli(B, 'allow', 'alpha', 'read,message');
    console.log('✔ permissions per machine (default read+message; send/task need allow); remote task done → result reaches alpha');

    // ---- send into a Codex app thread on beta (fake "codex queue" plays the app) ----
    const fakeQueue = path.join(root, 'fake-queue.js');
    fs.writeFileSync(fakeQueue, `const fs=require('fs');const [,, sid, msg]=process.argv;const f=${JSON.stringify(tfile)};
      console.log('Queued message q1 for thread '+sid);
      setTimeout(()=>{const L=o=>JSON.stringify(o)+'\\n';const ts=()=>new Date().toISOString();
        fs.appendFileSync(f, L({type:'event_msg',timestamp:ts(),payload:{type:'task_started',turn_attribution:{turn_trigger:'queue'}}})+
          L({type:'response_item',payload:{type:'message',role:'user',content:[{type:'input_text',text:msg}]}})+
          L({type:'response_item',payload:{type:'message',role:'assistant',content:[{type:'output_text',text:'BETA REPLY from '+(msg.includes('claude')?'a labelled peer':'?')}]}})+
          L({type:'event_msg',timestamp:ts(),payload:{type:'task_complete'}}));},800);`);
    const bcfg = JSON.parse(fs.readFileSync(path.join(B.home, 'config.json'), 'utf8'));
    bcfg.codex = { bin: process.execPath, queueArgs: [fakeQueue, '{session}', '{message}'] };
    fs.writeFileSync(path.join(B.home, 'config.json'), JSON.stringify(bcfg));
    await assert.rejects(ca.call('bridge_session_send', { host: 'beta', session: thread, message: '存档做到哪了？' }), /does not allow "send"/);
    cli(B, 'allow', 'alpha', 'read,message,send');
    const ss = await ca.call('bridge_session_send', { host: 'beta', session: `codex://threads/${thread}`, message: '存档做到哪了？', wait_seconds: 20 });
    assert.equal(ss.host, 'beta'); assert.equal(ss.result.session.delivery, 'queue');
    assert.match(ss.result.reply || '', /BETA REPLY from a labelled peer/, JSON.stringify(ss));
    await until(() => msgs(A).find((m) => /BETA REPLY/.test(m.body) && m.to_session === 'sess-alpha'), 'session-send reply copy on alpha');
    console.log('✔ send into a Codex app thread on another machine; reply comes back');

    // ---- watch a Codex thread on beta from alpha ----
    const wr = await ca.call('bridge_watch', { host: 'beta', action: 'add', thread, label: 'beta-save', quiet_minutes: 0 });
    assert.equal(wr.result.watching, thread);
    const t0 = Date.now();
    fs.appendFileSync(tfile,
      L({ type: 'event_msg', timestamp: new Date(t0).toISOString(), payload: { type: 'task_started', turn_attribution: { turn_trigger: 'app_tool_send_message' } } }) +
      L({ type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '第二轮已交付。' }] } }) +
      L({ type: 'event_msg', timestamp: new Date(t0 + 5).toISOString(), payload: { type: 'task_complete' } }));
    const bell = await until(() => msgs(A).find((m) => /🔔/.test(m.body) && /第二轮已交付/.test(m.body)), 'watch notification on alpha', 20000);
    assert.equal(bell.to_session, 'sess-alpha'); assert.equal(bell.from_host, 'beta');
    console.log('✔ watch on another machine notifies the right session here');

    // ---- node offline ----
    procs[1].kill(); await sleep(300);
    try { fs.unlinkSync(path.join(B.home, 'node-status.json')); } catch {}
    await assert.rejects(ca.call('bridge_sessions_list', { host: 'beta' }), /no answer from beta/, undefined);
    console.log('✔ clear error when the other machine\'s node is down');

    ca.p.kill(); cb.p.kill();
    console.log('\nMULTIHOST OK');
  } catch (e) {
    console.error(e);
    for (const p of procs) console.error('--- node output ---\n' + p.out());
    process.exitCode = 1;
  } finally {
    for (const p of procs) { try { p.kill(); } catch {} }
    setTimeout(() => { try { fs.rmSync(root, { recursive: true, force: true }); } catch {} process.exit(); }, 300);
  }
})();
