'use strict';
const testTree = require('./process-tree-fixture')();
Object.assign(process.env, testTree);
// Registered remote sessions ("远端会话"): two machines on 127.0.0.1 with isolated homes.
//   alpha: the hub, role mode on, route check = a stub that logs every payload.
//   beta:  role mode off, outboundVerify on (like host-b): it verifies its own senders before anything leaves.
// The route sees "claude@beta:<session>" plus remote {direction, host, source_verified, operation}; the host
// comes from the hub's authenticated connection, the session from beta's verification.
const assert = require('node:assert/strict');
const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { setup, conversation } = require('./lib-conversation');

const BIN = path.join(__dirname, '..', 'bin', 'agent-bridge.js');
const MCP = path.resolve(__dirname, '../src/mcp.js');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ab-remote-'));
const port = 20000 + Math.floor(Math.random() * 20000);
const clean = { ...process.env }; delete clean.CLAUDE_CODE_SESSION_ID; delete clean.CODEX_THREAD_ID; delete clean.AGENT_BRIDGE_HOME;
const R = '33333333-3333-4333-8333-33333333333A';   // a Claude conversation on beta (upper case on purpose)
const r = R.toLowerCase();
const LA = '44444444-4444-4444-8444-444444444444';  // a Claude conversation on alpha
const OTHER = '55555555-5555-4555-8555-555555555555'; // a beta conversation nobody registered
function machine(name) {
  const home = path.join(root, name, 'bridge'); const codex = path.join(root, name, 'codex'); const claude = path.join(root, name, 'claude');
  for (const d of [home, codex, claude]) fs.mkdirSync(d, { recursive: true });
  return { name, home, env: { ...clean, AGENT_BRIDGE_HOME: home, CODEX_HOME: codex, CLAUDE_CONFIG_DIR: claude, AGENT_BRIDGE_DEPTH: '0' } };
}
const A = machine('alpha'); const B = machine('beta');
const cli = (m, ...args) => { const x = spawnSync(process.execPath, [BIN, ...args], { env: m.env, encoding: 'utf8' }); if (x.status !== 0) throw new Error(`${args.join(' ')}: ${x.stderr || x.stdout}`); return x.stdout; };
const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
const msgs = (m) => { try { return fs.readFileSync(path.join(m.home, 'messages.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
async function until(fn, what, ms = 20000) { const end = Date.now() + ms; for (;;) { const v = fn(); if (v) return v; if (Date.now() > end) throw new Error(`timed out waiting for ${what}`); await sleep(200); } }
const merge = (m, extra) => { const f = path.join(m.home, 'config.json'); const c = fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : {}; fs.writeFileSync(f, JSON.stringify({ ...c, ...extra })); };
// A tool call through the MCP server's own dispatcher (host forwarding lives there).
const serveCode = (agent, name, args) => `const { PassThrough } = require('stream'); const pt = new PassThrough(); Object.defineProperty(process, 'stdin', { value: pt });
const w = process.stdout.write.bind(process.stdout);
process.stdout.write = (s) => { const j = JSON.parse(s); const t = j.result ? j.result.content[0].text : j.error.message; w(((j.result && !j.result.isError) ? 'OK ' : 'REFUSED ') + t + String.fromCharCode(10), () => process.exit(0)); return true; };
require(${JSON.stringify(MCP)}).serve(${JSON.stringify(agent)});
pt.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: ${JSON.stringify(name)}, arguments: ${JSON.stringify(args)} } }) + String.fromCharCode(10));`;
// ... inside conversation c (verifiable) ...
const viaServe = async (c, name, args) => (await c.run(['-e', serveCode('claude', name, args)])).out;
// ... or in a plain process: same session id in the environment, but not inside a Claude conversation
const outside = (m, agent, name, args) => spawnSync(process.execPath, ['-e', serveCode(agent, name, args)], { env: { ...m.env, CLAUDE_CODE_SESSION_ID: R }, encoding: 'utf8', timeout: 90000 }).stdout;

const procs = []; const convs = [];
(async () => {
  try {
    cli(A, 'hub', 'init', '--listen', `127.0.0.1:${port}`, '--name', 'alpha');
    const token = cli(A, 'hub', 'add-host', 'beta').match(/--token (\S+)/)[1];
    cli(B, 'join', '--hub', `http://127.0.0.1:${port}`, '--token', token, '--host', 'beta');
    const apps = setup(root);
    // alpha's route stub
    const calls = path.join(root, 'route.jsonl'); const stub = path.join(root, 'route.py');
    fs.writeFileSync(stub, [
      'import sys, json',
      `p = json.load(sys.stdin); open(${JSON.stringify(calls)}, "a").write(json.dumps(p) + "\\n")`,
      'rm = p.get("remote")',
      `ok = p["source"] == p["target"] or p["source"] == ${JSON.stringify('claude:' + LA)} and not rm`,
      `if rm: ok = rm.get("source_verified") is True and (rm["direction"] == "inbound" and p["source"] == ${JSON.stringify('claude@beta:' + r)} or rm["direction"] == "outbound" and p["target"] == ${JSON.stringify('claude@beta:' + r)} and p["source"] == ${JSON.stringify('claude:' + LA)})`,
      'print(json.dumps({"allowed": True, "direct_only": True} if ok else {"errors": {"remote": "远端会话未登记"}})); sys.exit(0 if ok else 1)',
    ].join('\n'));
    const py = spawnSync('python', ['-c', 'import sys;print(sys.executable)'], { encoding: 'utf8' }).stdout.trim();
    const actual=process.env.CHANNEL_REMOTE_CONTROL;
    const db=path.join(root,'db');
    if (actual) {
      const policy=path.join(root,'policy.json');
      fs.writeFileSync(policy,JSON.stringify({authorizations:{},specs:{},repos:{},logs:{},initial_stops:['*'],
        roles:{['claude:'+LA]:'hub','codex:main':'hub','claude:sec':'service'},secretaries:{claude:'claude:sec'},
        collaboration:{main:'codex:main',liaison:'claude:'+LA,secretary:'claude:sec',limits:{'12h':10,'24h':20}},local_host:'alpha',remote_roles:{['claude@beta:'+r]:'service'},
        bridge_cli:BIN,bridge_tasks:path.join(A.home,'tasks'),queue_bin:process.execPath}));
      fs.mkdirSync(path.join(A.home,'tasks'),{recursive:true});
      const init=spawnSync(py,['-B','-X','utf8',actual,'--db',db,'init','--policy',policy],{env:A.env,encoding:'utf8'});
      assert.equal(init.status,0,init.stderr || init.stdout);
    }
    fs.writeFileSync(path.join(root, 'runtime.json'), JSON.stringify({ python: py, script: actual || stub, db }));
    merge(A, { managedChannel: { config: path.join(root, 'runtime.json'), lines: [], rolesEnabled: true, trustedClaudeParents: [apps.desktop] } });
    merge(B, { outboundVerify: true, trustedClaudeParents: [apps.desktop] });
    const log = () => (fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []).filter((p) => p.source !== p.target);
    for (const m of [A, B]) { const p = spawn(process.execPath, [BIN, 'node'], { env: m.env }); let out = ''; p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { out += d; }); p.out = () => out; procs.push(p); }
    await until(() => fs.existsSync(path.join(A.home, 'node-status.json')) && fs.existsSync(path.join(B.home, 'node-status.json')), 'nodes');
    await until(() => /listening/.test(procs[0].out()), 'hub listening');
    const rc = await conversation(apps, R, B.env, BIN); convs.push(rc);
    const la = await conversation(apps, LA, A.env, BIN); convs.push(la);
    const inbound = (op = 'message') => ({ source: `claude@beta:${r}`, target: `claude:${LA}`, remote: { direction: 'inbound', host: 'beta', source_verified: true, operation: op } });
    const pick = (p) => ({ source: p.source, target: p.target, remote: p.remote });

    // 1. beta → alpha as a remote tool call (host given): verified on beta, routed on alpha as inbound
    let n = log().length;
    let out = await viaServe(rc, 'bridge_send', { host: 'alpha', to: 'claude', to_session: LA, body: 'hello over rpc' });
    assert.match(out, /^OK /, out);
    let got = msgs(A).find((m) => m.body === 'hello over rpc');
    assert.ok(got && got.source_verified === true && got.source_agent === 'claude@beta' && got.from_session.toLowerCase() === r, JSON.stringify(got));
    if (!actual) assert.deepEqual(pick(log().slice(n).pop()), inbound());
    console.log('✔ beta → alpha (remote call): verified on beta, inbound route claude@beta:<session>');

    // 2. beta → alpha as a message (beta knows LA lives on alpha): marked on beta, rebuilt from the envelope on alpha
    fs.writeFileSync(path.join(B.home, 'sessions-hosts.json'), JSON.stringify({ [LA]: { host: 'alpha', seen: new Date().toISOString() } }));
    n = log().length;
    out = await rc.tool('bridge_send', { to: 'claude', to_session: LA, body: 'hello by envelope' });
    assert.match(out, /^OK /, out);
    const onB = msgs(B).find((m) => m.body === 'hello by envelope');
    assert.equal(onB.to_host, 'alpha'); assert.equal(onB.source_verified, true, 'beta marks its verified sender (outboundVerify)');
    got = await until(() => msgs(A).find((m) => m.body === 'hello by envelope'), 'envelope on alpha');
    assert.equal(got.source_verified, true); assert.equal(got.source_agent, 'claude@beta');
    if (!actual) assert.deepEqual(pick(log().slice(n).pop()), inbound());
    // shown to LA: re-checked at the exit with the same remote block
    n = log().length;
    out = await la.tool('bridge_inbox', {});
    assert.ok(out.includes('hello by envelope') && out.includes('hello over rpc'), out);
    if (!actual) assert.ok(log().slice(n).some((p) => JSON.stringify(pick(p)) === JSON.stringify(inbound())), 'exit re-check is inbound too');
    console.log('✔ beta → alpha (message): outbound marks on beta, envelope identity on alpha, re-checked at display');

    // 3. counter-examples on beta: a plain process (not a conversation) is refused before anything leaves
    n = log().length; const before = msgs(A).length; const beforeB = msgs(B).length;
    out = outside(B, 'claude', 'bridge_send', { host: 'alpha', to: 'claude', to_session: LA, body: 'sneaky rpc' });
    assert.match(out, /REFUSED (Error: )?出站核实：发送方未核实/, out);
    out = outside(B, 'claude', 'bridge_send', { to: 'claude', to_session: LA, body: 'sneaky envelope' });
    assert.match(out, /REFUSED (Error: )?出站核实：发送方未核实/, out);
    assert.equal(msgs(B).length, beforeB, 'nothing stored on beta'); await sleep(1500);
    assert.equal(msgs(A).length, before, 'nothing on alpha'); assert.equal(log().length, n, 'no route call');
    // a Codex thread on beta: never verified from the process; held until the app's record is found
    out = outside(B, 'codex', 'bridge_send', { host: 'alpha', to: 'claude', to_session: LA, body: 'codex', my_session: '00000000-0000-7000-8000-00000000cccc' });
    assert.match(out, /"status": ?"held_for_verification"/, out);
    console.log('✔ beta: unverified senders refused (outbound verification), Codex held for verification');

    // 4. counter-example: beta without outboundVerify sends unmarked → alpha refuses (receipt), nothing in alpha's inbox
    merge(B, { outboundVerify: false });
    out = await rc.tool('bridge_send', { to: 'claude', to_session: LA, body: 'unverified envelope' });
    assert.match(out, /^OK /, out);
    const sent = msgs(B).find((m) => m.body === 'unverified envelope'); assert.ok(!sent.source_verified);
    await until(() => msgs(B).find((m) => m.reply_to === sent.id && m.delivery_status === 'refused'), 'refusal receipt on beta');
    assert.ok(!msgs(A).some((m) => m.body === 'unverified envelope'));
    merge(B, { outboundVerify: true });
    console.log('✔ an unverified remote sender is refused on alpha with a receipt');

    // 5. alpha → beta: outbound route with target claude@beta:<session>; an unregistered target is refused
    n = log().length;
    out = await viaServe(la, 'bridge_send', { host: 'beta', to: 'claude', to_session: R, body: 'hello from alpha' });
    assert.match(out, /^OK /, out);
    if (!actual) assert.deepEqual(pick(log().slice(n).pop()), { source: `claude:${LA}`, target: `claude@beta:${r}`, remote: { direction: 'outbound', host: 'beta', source_verified: true, operation: 'message' } });
    await until(() => msgs(B).find((m) => m.body === 'hello from alpha'), 'alpha message on beta');
    out = await viaServe(la, 'bridge_send', { host: 'beta', to: 'claude', to_session: OTHER, body: 'to nobody registered' });
    assert.match(out, /^REFUSED /, out); await sleep(1000);
    assert.ok(!msgs(B).some((m) => m.body === 'to nobody registered'));
    console.log('✔ alpha → beta: outbound route claude@beta:<session>; unregistered target refused, nothing sent');

    // Bound-session reply from beta, via the real dispatch worker and both nodes.
    const pdir=path.join(B.env.CLAUDE_CONFIG_DIR,'projects','test');
    fs.mkdirSync(pdir,{recursive:true});
    const transcript=path.join(pdir,R+'.jsonl');
    fs.writeFileSync(transcript,JSON.stringify({type:'user',sessionId:R,cwd:root,entrypoint:'claude-desktop',
      message:{role:'user',content:'fixture'},timestamp:'2000-01-01T00:00:00Z'})+'\n');
    fs.utimesSync(transcript,new Date(0),new Date(0));
    const fake=path.join(root,'fake-turn.js');
    fs.writeFileSync(fake,"if(process.argv[2]==='auth')console.log(JSON.stringify({loggedIn:true}));else process.stdin.resume().on('end',()=>console.log('remote task reply'))");
    merge(B,{accept:{alpha:['read','message','send']},claude:{bin:process.execPath,authArgs:[fake,'auth'],resumeArgs:[fake,'{session}']}});
    const request=await viaServe(la,'bridge_session_send',{host:'beta',agent:'claude',session:R,message:'fixed question',headless:true,watch:false});
    assert.match(request,/^OK /,request);
    const tid=JSON.parse(request.slice(3)).result.task_id;
    const reply=await until(()=>msgs(A).find(m=>m.task_id===tid && m.reply_relay),'bound reply');
    assert.ok(reply.body.includes('remote task reply') && reply.source_verified && reply.from_session.toLowerCase()===r);
    assert.equal(msgs(A).filter(m=>m.task_id===tid && m.reply_relay).length,1);

    // 6. in-process on alpha: reply relays ask with operation "reply"; host and session lower-cased; bad agents refused
    process.env.AGENT_BRIDGE_HOME = A.home; process.env.CODEX_HOME = path.join(root, 'alpha', 'codex'); process.env.CLAUDE_CONFIG_DIR = path.join(root, 'alpha', 'claude');
    const ctl = require('../src/controlled');
    n = log().length;
    ctl.requireOrdinaryAllowed('claude', LA, 'claude@BETA', R, true, null, 'x', 'reply');
    if (!actual) assert.deepEqual(pick(log().slice(n).pop()), inbound('reply'));
    assert.throws(() => ctl.requireOrdinaryAllowed('claude', LA, 'claude@beta', R, false, '未核实'), /无法确认发送方身份/);
    assert.throws(() => ctl.requireOrdinaryAllowed('claude', LA, 'gpt@beta', R, true), /无效的发送方代理/);
    assert.equal(ctl.splitAgent('claude@host-b').host, 'host-b'); assert.equal(ctl.splitAgent('claude@'), null);
    console.log('✔ reply relays route as operation "reply"; host/session lower-case; unverified or unknown agents refused');
    if (actual) {
      const listener=await rc.long([BIN,'wait','--as','claude','--session',R,'--follow'],path.join(root,'live-listen.log'));
      const listeners=path.join(B.home,'listeners','claude@'+R+'.json');
      await until(()=>fs.existsSync(listeners),'beta listener');
      const live=await viaServe(la,'bridge_session_send',{host:'beta',agent:'claude',session:R,message:'live fixture question',watch:false});
      assert.match(live,/^OK /,live);
      const liveId=JSON.parse(live.slice(3)).result.task_id;
      const prompt=await until(()=>msgs(B).find(m=>m.task_id===liveId && m.to_session===R),'live incoming');
      const taskFile=path.join(B.home,'tasks',liveId+'.json');
      await until(()=>JSON.parse(fs.readFileSync(taskFile)).dispatch?.message===prompt.id,'worker registered the prompt');
      const answer=await rc.tool('bridge_send',{reply_to:prompt.id,body:'live fixture answer'});
      assert.match(answer,/^OK /,answer);
      await until(()=>msgs(A).find(m=>m.task_id===liveId && m.reply_relay && m.body.includes('live fixture answer')),'live answer');
      assert.equal(msgs(A).filter(m=>m.body.includes('live fixture answer')).length,1);
      listener.kill();
      const worker=JSON.parse(fs.readFileSync(taskFile));
      if(worker.dispatch.worker_pid && worker.dispatch.worker_pid!==process.pid) process.kill(worker.dispatch.worker_pid);
      assert.throws(()=>ctl.requireOrdinaryAllowed('claude',LA,'claude@beta',OTHER,true,null,'x','reply'),/登记/);
      const codexId='00000000-0000-7000-8000-00000000cccc';
      const args={host:'beta',to:'claude',to_session:R,body:'unregistered codex outbound',my_session:codexId};
      const held=JSON.parse(outside(A,'codex','bridge_send',args).replace(/^OK /,''));
      assert.ok(held.pending_id);
      const sessions=path.join(A.env.CODEX_HOME,'sessions','2026'); fs.mkdirSync(sessions,{recursive:true});
      fs.writeFileSync(path.join(sessions,'rollout-'+codexId+'.jsonl'), JSON.stringify({type:'event_msg',payload:{
        type:'item_completed',thread_id:codexId,completed_at_ms:Date.now(),item:{id:'call-fixture',type:'McpToolCall',
          server:'agent_bridge',tool:'bridge_send',arguments:args,status:'completed',result:{content:[{type:'text',text:JSON.stringify(held)}]}}
      }})+'\n');
      await until(()=>JSON.parse(fs.readFileSync(path.join(A.home,'codex-pending.json'))).find(x=>x.id===held.pending_id)?.state==='refused','verified Codex still needs route');
      assert.ok(!msgs(B).some(m=>m.body===args.body));
      const ctrl=(...args)=>spawnSync(py,['-B','-X','utf8',actual,'--db',db,...args],{env:A.env,encoding:'utf8'});
      const policyPath=path.join(root,'policy.json'), revoked=path.join(root,'revoked.json');
      const bytes=fs.readFileSync(policyPath);
      fs.writeFileSync(revoked,JSON.stringify({...JSON.parse(bytes),remote_roles:{}}));
      const bound=ctrl('bind-policy','--policy',revoked,'--previous-digest',require('node:crypto').createHash('sha256').update(bytes).digest('hex'));
      assert.equal(bound.status,0,bound.stderr || bound.stdout);
      const read=await la.tool('bridge_inbox',{include_read:true,peek:true});
      assert.match(read,/^OK /); assert.ok(!read.includes('hello by envelope'));
      console.log('PASS real Python control, bound temporary SQLite, two nodes and authenticated loopback hub, revoke at display');
    }
    console.log('\nREMOTE SESSIONS OK');
  } catch (e) {
    console.error(e); for (const p of procs) console.error('--- node ---\n' + p.out().slice(-3000)); process.exitCode = 1;
  } finally {
    for (const c of convs) c.close();
    for (const p of procs) { try { p.kill(); } catch {} }
    setTimeout(() => { try { fs.rmSync(root, { recursive: true, force: true }); } catch {} process.exit(); }, 1500);
  }
})();
