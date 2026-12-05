'use strict';
// End-to-end smoke test: two MCP servers (claude + codex) over stdio, a temp store,
// and a fake "codex" binary so dispatch can be tested without spending tokens.
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { spawn, spawnSync } = require('child_process');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-bridge-test-'));
const BIN = path.join(__dirname, '..', 'bin', 'agent-bridge.js');
const fake = path.join(tmp, 'fake-agent.js');
fs.writeFileSync(fake, `let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{console.log('FAKE AGENT DONE cwd='+process.cwd()+' depth='+process.env.AGENT_BRIDGE_DEPTH);console.log(s.split('\\n').find(l=>l.startsWith('# ')))});`);
fs.writeFileSync(path.join(tmp, 'config.json'), JSON.stringify({
  codex: { bin: process.execPath, args: [fake] },
  claude: { bin: process.execPath, args: [fake] },
}));
process.env.AGENT_BRIDGE_HOME = tmp; // before any require of src/store, which reads it at load
const env = { ...process.env, AGENT_BRIDGE_HOME: tmp, AGENT_BRIDGE_DEPTH: '0' };
delete env.CLAUDE_CODE_SESSION_ID; delete env.CODEX_THREAD_ID; // don't pick up the real session running the test

function server(as) {
  const p = spawn(process.execPath, [BIN, 'serve', '--as', as], { env });
  let buf = ''; const waiting = new Map(); let n = 0;
  p.stdout.on('data', (d) => {
    buf += d; let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const msg = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1);
      waiting.get(msg.id)?.(msg); waiting.delete(msg.id);
    }
  });
  p.stderr.on('data', (d) => process.stderr.write(`[${as}] ${d}`));
  const rpc = (method, params) => new Promise((res) => { const id = ++n; waiting.set(id, res); p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); });
  const call = async (name, args) => {
    const r = await rpc('tools/call', { name, arguments: args });
    const text = r.result.content[0].text;
    if (r.result.isError) throw new Error(text);
    return JSON.parse(text);
  };
  return { p, rpc, call };
}

(async () => {
  const claude = server('claude'); const codex = server('codex');
  const init = await claude.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } });
  assert.equal(init.result.serverInfo.name, 'agent-bridge');
  await codex.rpc('initialize', { protocolVersion: '2025-06-18' });
  const list = await claude.rpc('tools/list', {});
  console.log('tools:', list.result.tools.map((t) => t.name).join(', '));

  // chat both ways
  const m1 = await claude.call('bridge_send', { body: 'hi codex, can you review src/x.js?', thread: 'review' });
  let inbox = await codex.call('bridge_inbox', {});
  assert.equal(inbox.messages.length, 1); assert.equal(inbox.messages[0].id, m1.id);
  assert.equal((await codex.call('bridge_inbox', {})).messages.length, 0, 'marked read');
  await codex.call('bridge_send', { body: 'sure, on it', reply_to: m1.id, thread: 'review' });
  inbox = await claude.call('bridge_inbox', {});
  assert.equal(inbox.messages[0].body, 'sure, on it');
  assert.equal((await claude.call('bridge_thread', { thread: 'review' })).length, 2);
  console.log('✔ messaging');

  // inbox-mode task lifecycle
  const t = await claude.call('bridge_task_create', { title: 'Write tests', details: 'cover store.js', cwd: tmp });
  assert.equal(t.status, 'open'); assert.equal(t.to, 'codex');
  const mine = await codex.call('bridge_task_list', {});
  assert.equal(mine[0].id, t.id);
  await codex.call('bridge_task_claim', { id: t.id });
  await assert.rejects(codex.call('bridge_task_claim', { id: t.id }), /not open/);
  await codex.call('bridge_task_update', { id: t.id, note: 'halfway' });
  const fin = await codex.call('bridge_task_update', { id: t.id, status: 'done', result: '12 tests added' });
  assert.equal(fin.status, 'done'); assert.equal(fin.notes.length, 1);
  const notes = await claude.call('bridge_inbox', {});
  assert.ok(notes.messages.some((m) => /12 tests added/.test(m.body)));
  console.log('✔ inbox task lifecycle');

  // dispatch-mode task (fake codex binary)
  const d = await claude.call('bridge_task_create', { title: 'Run lint', mode: 'dispatch', cwd: tmp });
  assert.ok(d.dispatch.worker_pid);
  let done;
  for (let i = 0; i < 100; i++) {
    done = await claude.call('bridge_task_get', { id: d.id });
    if (done.status === 'done' || done.status === 'failed') break;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal(done.status, 'done', JSON.stringify(done, null, 2));
  assert.match(done.result, /FAKE AGENT DONE/); assert.match(done.result, /depth=1/); assert.match(done.result, /# Run lint/);
  assert.ok((await claude.call('bridge_inbox', {})).messages.some((m) => m.task_id === d.id && /finished/.test(m.body)));
  console.log('✔ dispatch');

  // depth guard
  const deep = spawn(process.execPath, [BIN, 'serve', '--as', 'codex'], { env: { ...env, AGENT_BRIDGE_DEPTH: '2' } });
  const deepRes = await new Promise((res) => {
    deep.stdout.once('data', (x) => res(JSON.parse(String(x))));
    deep.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'bridge_task_create', arguments: { title: 'x', mode: 'dispatch' } } }) + '\n');
  });
  assert.ok(deepRes.result.isError && /depth limit/.test(deepRes.result.content[0].text));
  deep.kill();
  console.log('✔ dispatch depth guard');

  // session send: fake codex + claude homes with one session each
  {
    const codexHome = path.join(tmp, 'codex-home'); const claudeHome = path.join(tmp, 'claude-home');
    const sdir = path.join(codexHome, 'sessions', '2026', '01', '01'); fs.mkdirSync(sdir, { recursive: true });
    const sid = '0000aaaa-1111-2222-3333-444455556666';
    const cfile = path.join(sdir, `rollout-2026-01-01T00-00-00-${sid}.jsonl`);
    const line = (o) => JSON.stringify(o) + '\n';
    fs.writeFileSync(cfile, line({ type: 'session_meta', payload: { id: sid, cwd: tmp } }) +
      line({ type: 'event_msg', payload: { type: 'task_started' } }) +
      line({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello codex' }] } }) +
      line({ type: 'event_msg', payload: { type: 'task_complete' } }));
    const pdir = path.join(claudeHome, 'projects', 'proj'); fs.mkdirSync(pdir, { recursive: true });
    fs.writeFileSync(path.join(pdir, 'bbbb0000-0000-0000-0000-000000000000.jsonl'), line({ type: 'user', cwd: tmp, message: { role: 'user', content: 'hi' } }));

    // fake resume binary: argv = [script, session, outFile]; writes a reply to outFile
    const fakeResume = path.join(tmp, 'fake-resume.js');
    fs.writeFileSync(fakeResume, `let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{require('fs').writeFileSync(process.argv[3],'REPLY in '+process.argv[2]+' | labelled='+s.includes('不是用户本人')+' | body='+s.trim().split('\\n').pop());console.log('stdout noise')});`);
    const cfg = JSON.parse(fs.readFileSync(path.join(tmp, 'config.json'), 'utf8'));
    cfg.codex.resumeArgs = [fakeResume, '{session}', '{out}'];
    fs.writeFileSync(path.join(tmp, 'config.json'), JSON.stringify(cfg));

    const senv = { ...env, CODEX_HOME: codexHome, CLAUDE_CONFIG_DIR: claudeHome };
    const sp = spawn(process.execPath, [BIN, 'serve', '--as', 'claude'], { env: senv });
    let sbuf = ''; const swait = new Map(); let sn = 0;
    sp.stdout.on('data', (d) => { sbuf += d; let i; while ((i = sbuf.indexOf('\n')) >= 0) { const m = JSON.parse(sbuf.slice(0, i)); sbuf = sbuf.slice(i + 1); swait.get(m.id)?.(m); } });
    const scall = (name, args) => new Promise((res) => { const id = ++sn; swait.set(id, res); sp.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }) + '\n'); })
      .then((r) => { const tx = r.result.content[0].text; if (r.result.isError) throw new Error(tx); return JSON.parse(tx); });

    await assert.rejects(scall('bridge_session_send', { message: 'x', cwd: tmp }), /looks busy/, 'fresh transcript counts as busy');
    const old = new Date(Date.now() - 5 * 60 * 1000); fs.utimesSync(cfile, old, old);
    const r = await scall('bridge_session_send', { message: '请看一下 parser.ts', cwd: tmp, wait_seconds: 20 });
    assert.equal(r.status, 'done', JSON.stringify(r));
    assert.match(r.reply, new RegExp(`REPLY in ${sid}`)); assert.match(r.reply, /labelled=true/); assert.match(r.reply, /body=请看一下 parser.ts/);
    assert.ok(!/stdout noise/.test(r.reply), 'reply comes from the -o file, not stdout');
    const ib = await scall('bridge_inbox', { include_read: true });
    assert.ok(ib.messages.some((m) => m.body.includes(`replied in its session ${sid}`)));
    await assert.rejects(scall('bridge_session_send', { agent: 'claude', message: 'x' }), /explicit session id/);
    // queue: behind an unanswered message into the same session
    {
      const st = require('../src/store');
      const blocker = st.createTask({ from: 'claude', to: 'codex', title: 'x', details: 'x', mode: 'session' });
      st.updateTask(blocker.id, (x) => { x.session = { id: sid }; });
      await assert.rejects(scall('bridge_session_send', { message: 'y', cwd: tmp }), /already in flight[\s\S]*queue: true/);
      const qd = await scall('bridge_session_send', { message: '排队的第二条', cwd: tmp, queue: true, wait_seconds: 3 });
      assert.notEqual(qd.status, 'done', 'waits for the earlier one');
      st.updateTask(blocker.id, (x) => { x.status = 'done'; });
      let qt;
      for (let i = 0; i < 50; i++) { qt = st.getTask(qd.task_id); if (qt.status === 'done') break; await new Promise((r) => setTimeout(r, 200)); }
      assert.equal(qt.status, 'done'); assert.match(qt.result, /body=排队的第二条/);

      // the queue: list, move, priority front, withdraw; only your own, only while waiting
      const blk2 = st.createTask({ from: 'claude', to: 'codex', title: 'x', details: 'x', mode: 'session' });
      st.updateTask(blk2.id, (x) => { x.session = { id: sid }; x.status = 'running'; });
      const me = 'sess-queue';
      const q = {};
      for (const n of ['A', 'B', 'C']) q[n] = (await scall('bridge_session_send', { message: `msg-${n}`, cwd: tmp, queue: true, my_session: me })).task_id;
      const order = (l) => l.waiting.map((x) => Object.keys(q).find((k) => q[k] === x.task_id)).join('');
      let ql = await scall('bridge_queue', { session: sid, my_session: me });
      assert.equal(order(ql), 'ABC'); assert.equal(ql.delivering[0].task_id, blk2.id); assert.ok(ql.waiting.every((x) => x.yours));
      ql = (await scall('bridge_queue', { action: 'move', task_id: q.C, my_session: me })).queue;
      assert.equal(order(ql), 'CAB', 'moved to the front');
      ql = (await scall('bridge_queue', { action: 'move', task_id: q.C, position: 2, my_session: me })).queue;
      assert.equal(order(ql), 'ACB', 'moved to place 2');
      const dsend = await scall('bridge_session_send', { message: 'msg-D', cwd: tmp, priority: 'front', my_session: me });
      q.D = dsend.task_id; assert.equal(dsend.queue_position, 1);
      ql = await scall('bridge_queue', { session: sid, my_session: me });
      assert.equal(order(ql), 'DACB', 'priority front goes ahead of the waiting ones');
      await assert.rejects(scall('bridge_queue', { action: 'withdraw', task_id: q.A, my_session: 'someone-else' }), /not sent from your conversation/);
      await assert.rejects(scall('bridge_queue', { action: 'withdraw', task_id: blk2.id, my_session: me }), /not sent from your conversation|can no longer be changed/);
      const wd = await scall('bridge_queue', { action: 'withdraw', task_id: q.A, my_session: me });
      assert.equal(wd.status, 'cancelled'); assert.equal(order(wd.queue), 'DCB');
      assert.equal((await scall('bridge_queue', { my_session: me }))[0].waiting.length, 3, 'list without session: your queues');
      // the one being delivered finishes → the rest go out in the new order
      st.updateTask(blk2.id, (x) => { x.status = 'done'; });
      for (let i = 0; i < 100 && !['B'].every((n) => st.getTask(q[n]).status === 'done'); i++) await new Promise((r) => setTimeout(r, 200));
      const fin = (n) => Date.parse(st.getTask(q[n]).dispatch.finished);
      // D (priority front) goes alone; C and B, waiting together, go out merged into one turn
      assert.ok(fin('D') < fin('C') && fin('C') <= fin('B'), 'delivered in queue order D, then C+B');
      assert.equal(st.getTask(q.D).parts, undefined, 'front message not merged');
      assert.equal(st.getTask(q.B).merged_into, q.C, 'B went out merged into C');
      assert.match(st.getTask(q.C).details, /#1\/2[\s\S]*msg-C[\s\S]*#2\/2[\s\S]*msg-B/);
      assert.equal(st.getTask(q.A).status, 'cancelled', 'withdrawn one never went out');
      await assert.rejects(scall('bridge_queue', { action: 'move', task_id: q.B, my_session: me }), /can no longer be changed: it is done/);

      // merging and editing: E (edited), F (merge: false), G (appended), H, and I from another
      // conversation → deliveries E | F | G+H+I; every sender gets the reply
      {
        const blk3 = st.createTask({ from: 'claude', to: 'codex', title: 'x', details: 'x', mode: 'session' });
        st.updateTask(blk3.id, (x) => { x.session = { id: sid }; x.status = 'running'; });
        const other = 'sess-queue-2';
        const m = {};
        m.E = (await scall('bridge_session_send', { message: 'msg-E old', cwd: tmp, queue: true, my_session: me })).task_id;
        m.F = (await scall('bridge_session_send', { message: 'msg-F alone', cwd: tmp, queue: true, merge: false, my_session: me })).task_id;
        m.G = (await scall('bridge_session_send', { message: 'msg-G', cwd: tmp, queue: true, my_session: me })).task_id;
        m.H = (await scall('bridge_session_send', { message: 'msg-H', cwd: tmp, queue: true, my_session: me })).task_id;
        m.I = (await scall('bridge_session_send', { message: 'msg-I from another conversation', cwd: tmp, queue: true, my_session: other })).task_id;
        let ql2 = (await scall('bridge_queue', { action: 'edit', task_id: m.E, text: 'msg-E new', my_session: me })).queue;
        assert.ok(ql2.waiting.find((x) => x.task_id === m.E).edited, 'marked edited');
        ql2 = (await scall('bridge_queue', { action: 'edit', task_id: m.G, append: 'G-addendum', my_session: me })).queue;
        await assert.rejects(scall('bridge_queue', { action: 'edit', task_id: m.I, text: 'hijack', my_session: me }), /not sent from your conversation/);
        const full = await scall('bridge_queue', { session: sid, full: true, my_session: me });
        assert.equal(full.waiting.find((x) => x.task_id === m.G).text, 'msg-G\n\nG-addendum', 'full text listed');
        assert.equal(full.waiting.find((x) => x.task_id === m.F).merge, false);
        assert.deepEqual(full.next_delivery_merges, undefined, 'E is followed by F (alone): E goes alone');
        st.updateTask(blk3.id, (x) => { x.status = 'done'; });
        // three deliveries, one fake agent run each: slow on a busy machine (60 s)
        for (let i = 0; i < 300 && !['E', 'F', 'G', 'H', 'I'].every((n) => st.getTask(m[n]).status === 'done'); i++) await new Promise((r) => setTimeout(r, 200));
        for (const n of ['E', 'F', 'G', 'H', 'I']) assert.equal(st.getTask(m[n]).status, 'done', `${n} done`);
        assert.match(st.getTask(m.E).result, /body=msg-E new/, 'the edited text was delivered');
        assert.equal(st.getTask(m.E).parts, undefined); assert.equal(st.getTask(m.F).parts, undefined, 'F alone');
        const g = st.getTask(m.G);
        assert.deepEqual(g.parts.map((p) => p.task_id), [m.G, m.H, m.I], 'G, H and I merged');
        assert.match(g.details, /#1\/3[\s\S]*msg-G\n\nG-addendum[\s\S]*#2\/3[\s\S]*msg-H[\s\S]*#3\/3 · 来自 claude 会话 sess-que[\s\S]*msg-I/);
        assert.equal(st.getTask(m.I).result, g.result, 'merged messages share the reply');
        const toOther = st.allMessages().find((x) => x.task_id === m.I && x.to_session === other);
        assert.ok(toOther && /merged delivery of 3 queued messages \(yours: #3/.test(toOther.body), 'the other conversation got the reply too');
        const toMe = st.allMessages().filter((x) => x.to_session === me && [m.G, m.H].includes(x.task_id));
        assert.equal(toMe.length, 1, 'one reply to me for the merged turn, not one per message');
      }

      // CLI `say` run inside a Claude conversation behaves like bridge_session_send from it:
      // the reply is addressed to that conversation, the thread is watched
      const { spawnSync } = require('child_process');
      const sayOut = spawnSync(process.execPath, [BIN, 'say', 'codex', sid, '--wait', '20', '经 say 发送'], { env: { ...senv, CLAUDE_CODE_SESSION_ID: 'sess-say' }, encoding: 'utf8', timeout: 40000 });
      assert.equal(sayOut.status, 0, sayOut.stderr);
      assert.match(sayOut.stdout, /sent from Claude session sess-say[\s\S]*reply comes back to this conversation[\s\S]*\[done\][\s\S]*body=经 say 发送/);
      const sayMsg = st.allMessages().reverse().find((m) => m.body.includes('body=经 say 发送'));
      assert.equal(sayMsg.to, 'claude'); assert.equal(sayMsg.to_session, 'sess-say', 'reply addressed to the conversation that ran say');
      assert.ok(require('../src/watch').list().some((w) => w.thread === sid && w.subscriber_session === 'sess-say'), 'thread watched for it');
      require('../src/watch').remove({ thread: sid, subscriber_session: 'sess-say' });
      // outside a Claude conversation: unchanged (from the user)
      const sayUser = spawnSync(process.execPath, [BIN, 'say', 'codex', sid, '--wait', '20', '用户直接发'], { env: { ...senv, CLAUDE_CODE_SESSION_ID: '' }, encoding: 'utf8', timeout: 40000 });
      assert.equal(sayUser.status, 0, sayUser.stderr); assert.match(sayUser.stdout, /headless resume/);
    }
    console.log('✔ session send (busy check, labelled prompt, reply via -o, self guard, queue behind an unanswered one)');

    // queue delivery for app-owned threads: fake "codex queue" plays the desktop app
    const appId = '0000bbbb-1111-2222-3333-444455556666';
    const appFile = path.join(sdir, `rollout-2026-01-01T01-00-00-${appId}.jsonl`);
    fs.writeFileSync(appFile, line({ type: 'session_meta', payload: { id: appId, cwd: tmp, originator: 'Codex Desktop', base_instructions: 'x'.repeat(300000) } }) +
      line({ type: 'event_msg', payload: { type: 'task_started' } }) +
      line({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'remember HERON' }] } }) +
      line({ type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'OK' }] } }));
    // turn still "open" and file just written => looks busy; queue must still go through
    const fakeQueue = path.join(tmp, 'fake-queue.js');
    fs.writeFileSync(fakeQueue, `const fs=require('fs');const [,, sid, msg]=process.argv;const f=${JSON.stringify(appFile)};
      console.log('Queued message q1 for thread '+sid);
      setTimeout(()=>{const L=o=>JSON.stringify(o)+'\\n';
        fs.appendFileSync(f, L({type:'event_msg',payload:{type:'task_complete'}})+L({type:'event_msg',payload:{type:'task_started'}})+
          L({type:'response_item',payload:{type:'message',role:'user',content:[{type:'input_text',text:msg}]}})+
          L({type:'response_item',payload:{type:'reasoning',summary:[]}})+
          L({type:'response_item',payload:{type:'message',role:'assistant',content:[{type:'output_text',text:'HERON (live) labelled='+msg.includes('不是用户本人')+(msg.includes('ECHO')?' got='+(msg.match(/ECHO-\\w+/g)||[]).join('+'):'')}]}})+
          L({type:'event_msg',payload:{type:msg.includes('ABORT-ME')?'turn_aborted':'task_complete'}}));},1500);`);
    const cfg2 = JSON.parse(fs.readFileSync(path.join(tmp, 'config.json'), 'utf8'));
    cfg2.codex.queueArgs = [fakeQueue, '{session}', '{message}'];
    fs.writeFileSync(path.join(tmp, 'config.json'), JSON.stringify(cfg2));

    const q = await scall('bridge_session_send', { session: `codex://threads/${appId}`, message: '暗号是什么？', wait_seconds: 30 });
    assert.equal(q.session.delivery, 'queue');
    assert.equal(q.status, 'done', JSON.stringify(q));
    assert.equal(q.reply, 'HERON (live) labelled=true', 'only the reply to our marked message, not the earlier OK');
    // the sender waited and got the reply as the tool result → the inbox copy is pre-acknowledged
    const ib2 = await scall('bridge_inbox', {});
    assert.ok(!ib2.messages.some((m) => m.body.includes('HERON')), 'waited-for reply is not delivered again');
    const hist = await scall('bridge_inbox', { include_read: true });
    assert.ok(hist.messages.some((m) => m.body.includes('live in the app') && m.body.includes('HERON')), 'still in history');

    // a thread started by `codex exec` that the app has since opened: resume hits "active writer" → queue
    {
      const exId = '0000cccc-1111-2222-3333-444455556666';
      const exFile = path.join(sdir, `rollout-2026-01-01T02-00-00-${exId}.jsonl`);
      fs.writeFileSync(exFile, line({ type: 'session_meta', payload: { id: exId, cwd: tmp, originator: 'codex_exec' } }));
      const oldT = new Date(Date.now() - 5 * 60 * 1000); fs.utimesSync(exFile, oldT, oldT);
      const fakeConflict = path.join(tmp, 'fake-conflict.js');
      fs.writeFileSync(fakeConflict, `process.stdin.resume();process.stdin.on('end',()=>{console.error('Error: thread-store conflict: thread '+process.argv[2]+' already has an active writer. Failed to create session');process.exit(1)});`);
      const fakeQueue2 = path.join(tmp, 'fake-queue2.js');
      fs.writeFileSync(fakeQueue2, `const fs=require('fs');const [,, sid, msg]=process.argv;const f=${JSON.stringify(exFile)};console.log('Queued');
        setTimeout(()=>{const L=o=>JSON.stringify(o)+'\\n';fs.appendFileSync(f,L({type:'event_msg',payload:{type:'task_started'}})+
          L({type:'response_item',payload:{type:'message',role:'user',content:[{type:'input_text',text:msg}]}})+
          L({type:'response_item',payload:{type:'message',role:'assistant',content:[{type:'output_text',text:'QUEUED-OK'}]}})+
          L({type:'event_msg',payload:{type:'task_complete'}}));},800);`);
      const c = JSON.parse(fs.readFileSync(path.join(tmp, 'config.json'), 'utf8'));
      const saved = { r: c.codex.resumeArgs, q: c.codex.queueArgs };
      c.codex.resumeArgs = [fakeConflict, '{session}', '{out}']; c.codex.queueArgs = [fakeQueue2, '{session}', '{message}'];
      fs.writeFileSync(path.join(tmp, 'config.json'), JSON.stringify(c));
      const ex = await scall('bridge_session_send', { session: exId, message: 'JOB-41 进度？', wait_seconds: 30, watch: false });
      assert.equal(ex.status, 'done', JSON.stringify(ex)); assert.equal(ex.reply, 'QUEUED-OK');
      const exT = require('../src/store').getTask(ex.task_id);
      assert.equal(exT.session.delivery, 'queue'); assert.ok(exT.dispatch.resume_conflict, 'switched after the writer conflict');
      c.codex.resumeArgs = saved.r; c.codex.queueArgs = saved.q;
      fs.writeFileSync(path.join(tmp, 'config.json'), JSON.stringify(c));
      console.log('✔ resume refused by an active writer (thread open in the app) falls back to codex queue');

      // a turn that also carried another message (sent into the thread some other way) and answered
      // only that one → this message is delivered again, once, as its own turn
      const shId = '0000dddd-1111-2222-3333-444455556666';
      const shFile = path.join(sdir, `rollout-2026-01-01T03-00-00-${shId}.jsonl`);
      fs.writeFileSync(shFile, line({ type: 'session_meta', payload: { id: shId, cwd: tmp, originator: 'Codex Desktop' } }));
      const fakeQueue3 = path.join(tmp, 'fake-queue3.js');
      fs.writeFileSync(fakeQueue3, `const fs=require('fs');const [,, sid, msg]=process.argv;const f=${JSON.stringify(shFile)};console.log('Queued');
        const second=msg.includes('#2]');
        setTimeout(()=>{const L=o=>JSON.stringify(o)+'\\n';const U=t=>L({type:'response_item',payload:{type:'message',role:'user',content:[{type:'input_text',text:t}]}});
          fs.appendFileSync(f,L({type:'event_msg',payload:{type:'task_started'}})+U('<environment_context>x</environment_context>')+U(msg)+
            (second?'':U('\\uFEFF这是 task_otherxyz 恢复投递，这一轮仅办理这件事'))+
            L({type:'response_item',payload:{type:'message',role:'assistant',content:[{type:'output_text',text:second?'MINE redelivered='+msg.includes('重新投递'):'OTHER-ONLY'}]}})+
            L({type:'event_msg',payload:{type:'task_complete'}}));},500);`);
      c.codex.queueArgs = [fakeQueue3, '{session}', '{message}'];
      fs.writeFileSync(path.join(tmp, 'config.json'), JSON.stringify(c));
      const sh = await scall('bridge_session_send', { session: shId, message: '写一个自动部署脚本', wait_seconds: 30, watch: false });
      // not delivered a second time: the reply comes back once, with a note
      assert.equal(sh.status, 'done', JSON.stringify(sh)); assert.match(sh.reply, /^OTHER-ONLY/); assert.match(sh.reply, /这一轮还混入了别的消息/);
      const shT = require('../src/store').getTask(sh.task_id);
      assert.match(shT.dispatch.shared_turn.others[0], /^这是 task_otherxyz/);
      assert.equal(fs.readFileSync(shFile, 'utf8').split('\n').filter((l) => l.includes('task_started')).length, 1, 'one turn only');
      c.codex.queueArgs = saved.q;
      fs.writeFileSync(path.join(tmp, 'config.json'), JSON.stringify(c));
      console.log('✔ a turn shared with another message: the reply comes back once with a note, no second delivery');

      // expectations: the liaison's expected state vs. the script check
      {
        const st = require('../src/store');
        const exT2 = '0000eeee-1111-2222-3333-444455556666';
        const f2 = path.join(sdir, `rollout-2026-01-01T04-00-00-${exT2}.jsonl`);
        const EV = (type) => line({ type: 'event_msg', payload: { type } });
        fs.writeFileSync(f2, line({ type: 'session_meta', payload: { id: exT2, cwd: tmp } }) + EV('task_started') + EV('task_complete'));
        const ago = (min) => new Date(Date.now() - min * 60e3);
        fs.utimesSync(f2, ago(20), ago(20));
        const X = (...a) => { const r = spawnSync(process.execPath, [BIN, 'expect', ...a], { env: { ...senv, CLAUDE_CODE_SESSION_ID: 'sess-liaison' }, encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout; };
        const toLiaison = () => st.allMessages().filter((m) => m.to_session === 'sess-liaison' && m.thread === 'expect-check');
        X('notify', 'sess-liaison');
        X('set', exT2, '--state', 'working', '--note', 'JOB-24 清单第一批');
        assert.match(X('status'), /⚠[\s\S]*联络线预期 \| working — JOB-24 清单第一批[\s\S]*实测 {7}\| 空闲，静默 20 分钟[\s\S]*预期在办/);
        assert.match(X('check'), /notified: 0000eeee/);
        assert.equal(toLiaison().length, 1); assert.match(toLiaison()[0].body, /不一致（1 个线程）[\s\S]*⚠ 预期在办/);
        assert.match(X('check'), /notified: none/, 'same mismatch is reported once');
        // waiting, but a turn is running → info only, no message
        fs.appendFileSync(f2, EV('task_started'));
        X('set', exT2, '--state', 'waiting', '--waiting-for', '主线');
        assert.match(X('status'), /ℹ[\s\S]*实际有一轮在跑/); assert.match(X('check'), /notified: none/);
        // running while a bridge message for it waits 40 min → queue_stuck
        const qt = st.createTask({ from: 'claude', to: 'codex', title: 'x', details: 'x', mode: 'session' });
        st.updateTask(qt.id, (x) => { x.session = { id: exT2, delivery: 'queue' }; x.created = ago(40).toISOString(); x.queued = true; });
        assert.match(X('check'), /notified: 0000eeee/); assert.match(toLiaison().pop().body, /最久已排队 40 分钟/);
        st.updateTask(qt.id, (x) => { x.status = 'cancelled'; });
        // past "until" → overdue
        X('set', exT2, '--state', 'waiting', '--until', ago(1).toISOString());
        assert.match(X('check'), /notified: 0000eeee/); assert.match(toLiaison().pop().body, /已过预期复查时间/);
        // a bridge message from the liaison into the thread sets it to working on its own
        fs.appendFileSync(f2, EV('task_complete')); fs.utimesSync(f2, ago(5), ago(5));
        const c3 = JSON.parse(fs.readFileSync(path.join(tmp, 'config.json'), 'utf8'));
        const r3 = await scall('bridge_session_send', { session: exT2, message: '请继续推进 JOB-24 清单第二批', wait_seconds: 20, watch: false, my_session: 'sess-liaison' });
        assert.equal(r3.status, 'done', JSON.stringify(r3)); void c3;
        assert.match(X('list'), /0000eeee\S*  working - 投件：请继续推进 JOB-24 清单第二批  \[auto\]/);
        await scall('bridge_session_send', { session: exT2, message: '别的会话投件', wait_seconds: 20, watch: false, my_session: 'sess-secretary' });
        assert.match(X('list'), /投件：请继续推进 JOB-24/, 'a session that does not use expectations leaves them alone');
        assert.match(X('clear', exT2), /cleared/); assert.match(X('status'), /no expectations/);
        console.log('✔ expectations: expected vs observed, mismatches reported once, auto "working" on send');

        // On Windows the mtime of a transcript the app keeps open lags (hours): activity comes from
        // the newest record timestamp too
        {
          const f3 = path.join(tmp, 'stale-mtime.jsonl');
          const recent = new Date(Date.now() - 2 * 60e3).toISOString();
          fs.writeFileSync(f3, line({ timestamp: '2026-01-01T00:00:00.000Z', type: 'x' }) + line({ timestamp: recent, type: 'event_msg', payload: { type: 'token_count' } }));
          fs.utimesSync(f3, ago(600), ago(600));
          const la = require('../src/transcripts').lastActivityMs(f3);
          assert.ok(Math.abs(la - Date.parse(recent)) < 1000, `activity ${new Date(la).toISOString()} should be ${recent}, not the stale mtime`);
          console.log('✔ last activity uses the newest record timestamp when the file mtime lags');
        }

        // awaited replies: delivered only when they reach the liaison's own conversation
        {
          const cfgA = JSON.parse(fs.readFileSync(path.join(tmp, 'config.json'), 'utf8'));
          cfgA.expectReplyDeliverMinutes = 0; cfgA.expectReplyStopMinutes = 0;
          fs.writeFileSync(path.join(tmp, 'config.json'), JSON.stringify(cfgA));
          const L = 'sess-lia'; const SEC = 'sess-sec';
          const XA = (who, ...a) => { const r = spawnSync(process.execPath, [BIN, ...a], { env: { ...senv, CLAUDE_CODE_SESSION_ID: who }, encoding: 'utf8', timeout: 30000 }); assert.equal(r.status, 0, r.stderr); return r.stdout; };
          XA(L, 'expect', 'notify', L, '--also', 'sess-lia-old'); XA(L, 'expect', 'secretary', SEC);
          fs.utimesSync(f2, ago(5), ago(5));
          const ask = async (q) => {
            const r = await scall('bridge_session_send', { session: exT2, message: q, expect_reply: true, watch: false, my_session: L });
            let tk; for (let i = 0; i < 80; i++) { tk = st.getTask(r.task_id); if (tk.status === 'done') break; await new Promise((res) => setTimeout(res, 250)); }
            assert.equal(tk.status, 'done'); fs.utimesSync(f2, ago(5), ago(5));
            return st.allMessages().reverse().find((m) => m.task_id === r.task_id && m.to_session === L);
          };
          const rep1 = await ask('决策源归属查到了吗？');
          assert.match(XA(L, 'expect', 'status'), /未送达答复 \| 📭 答复已到 \d+ 分钟仍未送达联络线/);
          // the secretary's listener reads it on the liaison's behalf: not delivered
          XA(SEC, 'wait', '--as', 'claude', '--session', L, '--timeout', '3');
          XA(SEC, 'wait', '--as', 'claude', '--session', L, '--stop');
          assert.match(XA(L, 'expect', 'status'), /📭/, 'read by a listener the secretary runs: still undelivered');
          // reminder goes to the secretary (once) and into the liaison's inbox
          assert.match(XA(L, 'expect', 'check'), /checked/);
          const toSec = st.allMessages().filter((m) => m.to_session === SEC && m.thread === 'expect-remind');
          assert.equal(toSec.length, 1); assert.match(toSec[0].body, new RegExp(`提醒→联络线 ${L}[\\s\\S]*handed <msg_id> --to ${L}[\\s\\S]*${rep1.id}`));
          XA(L, 'expect', 'check');
          assert.equal(st.allMessages().filter((m) => m.to_session === SEC && m.thread === 'expect-remind').length, 1, 'reminded once');
          // the liaison's prompt hook shows the reply itself → delivered
          const hk = spawnSync(process.execPath, [BIN, 'hook', '--as', 'claude'], { env: senv, input: JSON.stringify({ session_id: L }), encoding: 'utf8' });
          assert.match(hk.stdout, new RegExp(`你在等的答复[\\s\\S]*答复 ${rep1.id}[\\s\\S]*REPLY in ${exT2}`));
          assert.ok(!/📭/.test(XA(L, 'expect', 'status')), 'shown by the hook = delivered');
          // read with bridge_inbox by the liaison's own conversation → delivered; by another → not
          const rep2 = await ask('代码整合现状？');
          const inboxAs = (who) => spawnSync(process.execPath, ['-e', `require(${JSON.stringify(path.join(__dirname, '..', 'src', 'mcp.js'))}).tools('claude','codex').find(t=>t.name==='bridge_inbox').run({ my_session: ${JSON.stringify(L)}, peek: true })`], { env: { ...senv, CLAUDE_CODE_SESSION_ID: who }, encoding: 'utf8' });
          inboxAs(SEC); assert.match(XA(L, 'expect', 'status'), new RegExp(`📭[\\s\\S]*${rep2.id}`), 'another conversation reading for the liaison does not count');
          inboxAs(L); assert.ok(!/📭/.test(XA(L, 'expect', 'status')), 'the liaison itself read it');
          // the secretary relays one and records it
          const rep3 = await ask('第三个问题');
          assert.match(XA(SEC, 'handed', rep3.id, '--to', L), /handed to sess-lia/);
          assert.ok(!/📭/.test(XA(L, 'expect', 'status')));
          // say: yes/no switches right before the message must not swallow it (it once went to "latest")
          const sayOut2 = XA(L, 'say', 'codex', exT2, '--expect-reply', '--no-watch', '第四个问题');
          const t4 = st.getTask(sayOut2.match(/task (task_\w+)/)[1]);
          assert.equal(t4.session.id, exT2); assert.match(t4.details, /第四个问题/);
          assert.match(sayOut2, /awaiting the reply/);
          for (let i = 0; i < 80 && st.getTask(t4.id).status !== 'done'; i++) await new Promise((res) => setTimeout(res, 250));
          XA(L, 'expect', 'got', t4.id); fs.utimesSync(f2, ago(5), ago(5));
          // a question whose thread stopped without answering
          const qx = st.createTask({ from: 'claude', to: 'codex', title: 'q', details: '没回的问题', mode: 'session' });
          st.updateTask(qx.id, (x) => { x.session = { id: exT2, delivery: 'resume' }; x.status = 'failed'; });
          XA(L, 'expect', 'await', qx.id);
          assert.match(XA(L, 'expect', 'status'), /⏳ 线程已停 \d+ 分钟，没有对应答复/);
          assert.match(XA(L, 'expect', 'got', qx.id), /closed/); assert.ok(!/⏳/.test(XA(L, 'expect', 'status')));
          delete cfgA.expectReplyDeliverMinutes; delete cfgA.expectReplyStopMinutes;
          fs.writeFileSync(path.join(tmp, 'config.json'), JSON.stringify(cfgA));
          console.log('✔ awaited replies: delivered only to the liaison itself (inbox/hook/handed), secretary reminded once, stopped-without-reply flagged');

          // Expected working, the thread answered and went idle, nobody listens for the liaison:
          // flagged within a minute (not after the 10-minute idle threshold), one reminder to the
          // secretary; once the reply reaches the liaison an automatic "working" turns idle.
          {
            const cfgF = JSON.parse(fs.readFileSync(path.join(tmp, 'config.json'), 'utf8'));
            cfgF.expectFinishedMinutes = 0; cfgF.expectReplyNoListenerMinutes = 0;
            fs.writeFileSync(path.join(tmp, 'config.json'), JSON.stringify(cfgF));
            const secBefore = st.allMessages().filter((m) => m.to_session === SEC && m.thread === 'expect-remind').length;
            const r5 = await scall('bridge_session_send', { session: exT2, message: '体系完善', expect_reply: true, watch: false, my_session: L });
            for (let i = 0; i < 80 && st.getTask(r5.task_id).status !== 'done'; i++) await new Promise((res) => setTimeout(res, 250));
            fs.utimesSync(f2, new Date(), new Date());
            const rep5 = st.allMessages().reverse().find((m) => m.task_id === r5.task_id && m.to_session === L);
            const s5 = XA(L, 'expect', 'status');
            assert.match(s5, new RegExp(`⚠[\\s\\S]*working — 投件：体系完善[\\s\\S]*⚠ 预期在办，但线程已答完转空闲[\\s\\S]*${rep5.id} 还没送达[\\s\\S]*联络线没有监听`), s5);
            XA(L, 'expect', 'check');
            const sec5 = st.allMessages().filter((m) => m.to_session === SEC && m.thread === 'expect-remind');
            assert.equal(sec5.length, secBefore + 1, 'one message to the secretary, not two'); assert.match(sec5.pop().body, new RegExp(rep5.id));
            spawnSync(process.execPath, [BIN, 'hook', '--as', 'claude'], { env: senv, input: JSON.stringify({ session_id: L }), encoding: 'utf8' });
            assert.match(XA(L, 'expect', 'status'), /ℹ[\s\S]*答复已送达联络线，预期将自动改为 idle/);
            XA(L, 'expect', 'check');
            assert.match(XA(L, 'expect', 'list'), /0000eeee\S*  idle - 答复已送达联络线，自动改为空闲/);
            delete cfgF.expectFinishedMinutes; delete cfgF.expectReplyNoListenerMinutes;
            fs.writeFileSync(path.join(tmp, 'config.json'), JSON.stringify(cfgF));
            XA(L, 'expect', 'clear', exT2);
            console.log('✔ expected working, thread answered and idle, liaison not listening: flagged within a minute, one reminder, auto idle once delivered');
          }

          // The user cleared the Codex thread's own queue in the app: queue clear drops the bridge's
          // records of messages that never ran (the sender's own; others are listed), stops their
          // waiting, closes their awaits, and nothing is redelivered or reported later.
          {
            const mk = (from_session, extra) => { const t = st.createTask({ from: 'claude', to: 'codex', title: 'q', details: 'queued text', mode: 'session', from_session }); return st.updateTask(t.id, (x) => { x.session = { id: exT2, delivery: 'queue' }; Object.assign(x, extra(x)); }); };
            const inCodexQ = mk(L, (x) => ({ status: 'running', dispatch: { queued: new Date().toISOString() } }));
            const ranAlready = mk(L, (x) => ({ status: 'running', dispatch: { queued: new Date().toISOString(), turn_started: new Date().toISOString() } }));
            const waitingMine = mk(L, (x) => ({ status: 'open', queued: true, queue_pos: Date.now() }));
            const othersQ = mk('sess-other', (x) => ({ status: 'running', dispatch: { queued: new Date().toISOString() } }));
            XA(L, 'expect', 'await', inCodexQ.id);
            assert.match(XA(L, 'queue', 'clear', exT2, '--dry-run'), new RegExp(`would clear: .*${inCodexQ.id}`));
            assert.equal(st.getTask(inCodexQ.id).status, 'running', 'dry run changes nothing');
            const out = XA(L, 'queue', 'clear', exT2);
            assert.match(out, new RegExp(`cleared: .*${inCodexQ.id}`)); assert.match(out, new RegExp(waitingMine.id));
            assert.match(out, new RegExp(`skipped ${ranAlready.id}: its turn already started`));
            assert.match(out, new RegExp(`not yours .*${othersQ.id} from claude sess-other - in Codex's own queue`));
            assert.equal(st.getTask(inCodexQ.id).status, 'cancelled'); assert.equal(st.getTask(waitingMine.id).status, 'cancelled');
            assert.equal(st.getTask(othersQ.id).status, 'running', "another sender's message is left");
            assert.ok(!require(path.join(tmp, 'expect-awaits.json')).some((x) => x.task_id === inCodexQ.id) || !JSON.parse(fs.readFileSync(path.join(tmp, 'expect-awaits.json'), 'utf8')).some((x) => x.task_id === inCodexQ.id), 'its await is closed');
            assert.ok(!require('../src/dispatch').adoptQueued().includes(inCodexQ.id), 'not restarted');
            assert.match(XA(L, 'queue', 'withdraw', '--force', othersQ.id), new RegExp(`not yours .*${othersQ.id}`));
            assert.match(XA(L, 'queue', 'withdraw', '--force', othersQ.id, '--all-senders'), new RegExp(`cleared: ${othersQ.id}`));
            const before = st.allMessages().length;
            require('../src/dispatch'); // a worker that still waited finishes without a message
            st.updateTask(ranAlready.id, (x) => { x.status = 'cancelled'; });
            assert.equal(st.allMessages().length, before);
            // a controlled message (channel step 2) dequeued and waiting for the thread to go idle
            const ctl = mk(undefined, (x) => ({ status: 'open', queued: true, dequeued: true, merge: false, no_reply_relay: true, controlled: { id: 'D-1', tokenHash: 'x' } }));
            assert.match(XA(L, 'queue', 'clear', exT2), new RegExp(`not yours .*${ctl.id} .*controlled, waiting for the thread to go idle`));
            assert.match(XA(L, 'queue', 'clear', exT2, '--all-senders'), new RegExp(`cleared: ${ctl.id}`));
            assert.equal(st.getTask(ctl.id).status, 'cancelled');
            console.log('✔ queue clear / withdraw --force: records of messages that never ran are dropped, awaits closed, nothing redelivered');
          }
        }
      }
    }

    // push_native: while another bridge message into the thread is unanswered, waiting messages stay
    // in the bridge queue (merging, editable) until pushed by hand into Codex's own queue
    {
      const st = require('../src/store');
      const blk = st.createTask({ from: 'claude', to: 'codex', title: 'x', details: 'x', mode: 'session' });
      st.updateTask(blk.id, (x) => { x.session = { id: appId, delivery: 'queue' }; x.status = 'running'; });
      const P = 'sess-push';
      const n = {};
      for (const k of ['X', 'Y', 'Z']) n[k] = (await scall('bridge_session_send', { session: appId, message: `ECHO-${k}`, queue: true, watch: false, my_session: P })).task_id;
      await new Promise((r) => setTimeout(r, 2500));
      assert.ok(['X', 'Y', 'Z'].every((k) => st.getTask(n[k]).status === 'open'), 'default: they wait in the bridge queue');
      await assert.rejects(scall('bridge_queue', { action: 'push_native', task_id: n.X, my_session: 'someone-else' }), /not sent from your conversation/);
      const p1 = await scall('bridge_queue', { action: 'push_native', task_id: n.X, my_session: P });
      assert.equal(p1.pushed, n.X); assert.match(p1.note, /own queue/);
      let tx;
      for (let i = 0; i < 60; i++) { tx = st.getTask(n.X); if (tx.status === 'done') break; await new Promise((r) => setTimeout(r, 250)); }
      assert.equal(tx.status, 'done', 'pushed one ran although the other message is still unanswered');
      assert.match(tx.result, /got=ECHO-X$/); assert.equal(tx.native_queue, true);
      assert.equal(st.getTask(n.Y).status, 'open', 'the others still wait');
      const p2 = await scall('bridge_queue', { action: 'push_native', session: appId, my_session: P });
      assert.deepEqual(p2.merged, [n.Y, n.Z], 'push all: merged into one');
      for (let i = 0; i < 60 && st.getTask(n.Z).status !== 'done'; i++) await new Promise((r) => setTimeout(r, 250));
      assert.match(st.getTask(n.Y).result, /got=ECHO-Y\+ECHO-Z/); assert.equal(st.getTask(n.Z).status, 'done');
      // native_queue on send goes straight there; an interrupted turn still returns what it wrote
      const nq = await scall('bridge_session_send', { session: appId, message: 'ECHO-W ABORT-ME', native_queue: true, wait_seconds: 20, watch: false, my_session: P });
      assert.equal(nq.status, 'done', JSON.stringify(nq)); assert.match(nq.reply, /got=ECHO-W[\s\S]*this turn was interrupted before it finished/);
      await assert.rejects(scall('bridge_session_send', { session: sid, message: 'x', native_queue: true, my_session: P }), /only for Codex app threads/);
      st.updateTask(blk.id, (x) => { x.status = 'done'; });

      // bridge_send to a Codex app thread goes INTO the thread (not just the inbox)
      const RS = 'sess-relay';
      const orig = st.sendMessage({ from: 'codex', from_session: appId, to: 'claude', to_session: RS, task_id: 'task_origxyz', body: '请确认 JOB-17 收尾' });
      const sent = await scall('bridge_send', { body: 'ECHO-R1 已确认', reply_to: orig.id, my_session: RS });
      assert.equal(sent.to, 'codex'); assert.equal(sent.to_session, appId); assert.ok(sent.delivered_as, 'turned into a delivery');
      let rt; for (let i = 0; i < 60; i++) { rt = st.getTask(sent.delivered_as); if (rt.status === 'done') break; await new Promise((r) => setTimeout(r, 250)); }
      assert.equal(rt.status, 'done', 'delivered while the thread was idle'); assert.match(rt.result, /got=ECHO-R1/);
      assert.match(rt.details, new RegExp(`agent-bridge 转达\\] 来自 claude 会话 ${RS} 的 bridge 消息 ${sent.id}，这是对你之前消息的回复（回复 ${orig.id}，task task_origxyz`));
      assert.ok(!st.allMessages().some((m) => m.task_id === sent.delivered_as && m.to_session === RS), 'no reply bounced back (no ping-pong)');
      // busy: merged with a waiting message; then the same text by session_send is not a second turn
      const blk2 = st.createTask({ from: 'claude', to: 'codex', title: 'x', details: 'x', mode: 'session' });
      st.updateTask(blk2.id, (x) => { x.session = { id: appId, delivery: 'queue' }; x.status = 'running'; });
      const qd = await scall('bridge_session_send', { session: appId, message: 'ECHO-Q1 先排着', queue: true, watch: false, my_session: RS });
      const sent2 = await scall('bridge_send', { body: 'ECHO-R2 补充', to_session: appId, my_session: RS });
      assert.ok(sent2.delivered_as);
      const dupe = await scall('bridge_session_send', { session: appId, message: 'ECHO-R2 补充', queue: true, watch: false, my_session: RS });
      assert.equal(dupe.task_id, sent2.delivered_as, 'same text by session_send → the same delivery, not another turn');
      st.updateTask(blk2.id, (x) => { x.status = 'done'; });
      for (let i = 0; i < 60 && st.getTask(qd.task_id).status !== 'done'; i++) await new Promise((r) => setTimeout(r, 250));
      const carrier = st.getTask(qd.task_id);
      assert.deepEqual((carrier.parts || []).map((p) => p.task_id), [qd.task_id, sent2.delivered_as], 'merged into one turn');
      assert.match(carrier.result, /got=ECHO-Q1\+ECHO-R2/);
      assert.ok(st.allMessages().some((m) => m.task_id === qd.task_id && m.to_session === RS), 'the normal message still gets its reply');
      // to a (listening) Claude conversation: unchanged, no delivery task
      const toClaude = st.sendMessage({ from: 'codex', from_session: appId, to: 'claude', to_session: 'sess-listening', body: 'hi' });
      assert.equal(toClaude.delivered_as, undefined);
      console.log('✔ bridge_send to a Codex app thread is delivered into it (idle: at once; busy: merged), no ping-pong, no duplicate; Claude conversations unchanged');
      console.log('✔ push_native: waits in the bridge queue by default; pushed by hand (one, or all merged) into Codex\'s own queue; interrupted turn still answers');
    }
    // codex trying to claim/update the delivery record: no-op, no notification
    const cx = spawn(process.execPath, [BIN, 'serve', '--as', 'codex'], { env: senv });
    const cxRes = await new Promise((res) => {
      let b = ''; cx.stdout.on('data', (d) => { b += d; const i = b.indexOf('\n'); if (i >= 0) res(JSON.parse(b.slice(0, i))); });
      cx.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'bridge_task_update', arguments: { id: q.task_id, status: 'done', result: 'dup' } } }) + '\n');
    });
    assert.match(cxRes.result.content[0].text, /not to a task/);
    cx.kill();
    const ib3 = await scall('bridge_inbox', {});
    assert.ok(!ib3.messages.some((m) => m.body.includes('dup')), 'no duplicate 🔄 notification');
    const store0 = require('../src/store');
    assert.ok(!store0.listTasks({ to: 'codex', limit: 1e6 }).some((t) => t.mode === 'session'), 'deliveries hidden from task lists');
    assert.equal(store0.getTask(q.task_id).result, 'HERON (live) labelled=true', 'record untouched');
    const rd = await scall('bridge_session_read', { id: appId, last: 2 });
    assert.equal(rd.total_messages, 14, 'big meta line (300KB) is parsed by the streaming reader (4 + 3 pushed + 2 forwarded turns)');
    sp.kill();
    console.log('✔ queue delivery for app threads (ignores busy, marker-matched reply, link id, big lines)');

    // Codex → Claude conversation: CLI login problems are reported as errors; listening
    // conversations get the message live (reply via bridge_send) instead of a headless resume.
    {
      const csid = 'bbbb0000-0000-0000-0000-000000000000';
      const cpath = path.join(pdir, `${csid}.jsonl`);
      const authFile = path.join(tmp, 'fake-auth.json');
      const fakeClaude = path.join(tmp, 'fake-claude.js');
      fs.writeFileSync(fakeClaude, `const fs=require('fs');
        if (process.argv[2]==='auth') { process.stdout.write(fs.readFileSync(${JSON.stringify(authFile)},'utf8')); process.exit(0); }
        let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{ fs.writeFileSync(${JSON.stringify(path.join(tmp, 'last-claude-prompt.txt'))}, s); console.log('Not logged in · Please run /login'); process.exit(1); });`);
      const cfg3 = JSON.parse(fs.readFileSync(path.join(tmp, 'config.json'), 'utf8'));
      cfg3.claude = { bin: process.execPath, args: [fakeClaude], resumeArgs: [fakeClaude, '{session}'], authArgs: [fakeClaude, 'auth'] };
      fs.writeFileSync(path.join(tmp, 'config.json'), JSON.stringify(cfg3));
      const cx2 = spawn(process.execPath, [BIN, 'serve', '--as', 'codex'], { env: senv });
      let b2 = ''; const w2 = new Map(); let n2 = 0;
      cx2.stdout.on('data', (d) => { b2 += d; let i; while ((i = b2.indexOf('\n')) >= 0) { const m = JSON.parse(b2.slice(0, i)); b2 = b2.slice(i + 1); w2.get(m.id)?.(m); } });
      const ccall = (name, args) => new Promise((res) => { const id = ++n2; w2.set(id, res); cx2.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }) + '\n'); })
        .then((r) => { const tx = r.result.content[0].text; if (r.result.isError) throw new Error(tx); return JSON.parse(tx); });
      fs.writeFileSync(cpath, line({ type: 'user', cwd: tmp, entrypoint: 'claude-desktop', message: { role: 'user', content: 'hi' } }));
      const oldT = new Date(Date.now() - 5 * 60 * 1000); fs.utimesSync(cpath, oldT, oldT);

      // 0. a desktop-app conversation that is not listening: no silent headless resume
      fs.writeFileSync(authFile, JSON.stringify({ loggedIn: true }));
      await assert.rejects(ccall('bridge_session_send', { agent: 'claude', session: csid, message: 'x' }), /desktop app[\s\S]*not shown in the open window[\s\S]*\/listen[\s\S]*headless: true/);
      // 1. the CLI says it is signed out → refused before anything runs
      fs.writeFileSync(authFile, JSON.stringify({ loggedIn: false }));
      await assert.rejects(ccall('bridge_session_send', { agent: 'claude', session: csid, message: 'x', headless: true }), /not signed in[\s\S]*\/login[\s\S]*\/listen/);
      // 2. status looked fine but the run printed "Not logged in" → failed, with an explanation
      fs.writeFileSync(authFile, JSON.stringify({ loggedIn: true }));
      const f1 = await ccall('bridge_session_send', { agent: 'claude', session: csid, message: 'hello', wait_seconds: 20, headless: true });
      assert.equal(f1.status, 'failed', JSON.stringify(f1));
      assert.match(f1.reply, /not signed in/); assert.match(f1.reply, /Not logged in/);
      assert.match(fs.readFileSync(path.join(tmp, 'last-claude-prompt.txt'), 'utf8'), /无头模式[\s\S]*不要启动、重启或停止 \/listen/, 'headless turn is told not to touch /listen');
      const hist2 = await ccall('bridge_inbox', { include_read: true });
      assert.ok(hist2.messages.some((m) => m.task_id === f1.task_id && /could not get a reply/.test(m.body) && !/replied in its session/.test(m.body)));

      // 3. the conversation listens → message goes to its inbox, the reply comes back live
      store0.registerListener('claude', csid, { cwd: tmp }); // this test process plays the listener
      fs.utimesSync(cpath, new Date(), new Date()); // just written: busy does not matter for listeners
      const pending = ccall('bridge_session_send', { agent: 'claude', session: csid, message: '暗号？', wait_seconds: 30 });
      const cl = server('claude');
      let got = null;
      for (let i = 0; i < 100 && !got; i++) {
        await new Promise((r) => setTimeout(r, 200));
        got = store0.inbox('claude', { session: csid, markRead: true }).messages.find((m) => m.to_session === csid) || null;
      }
      assert.ok(got, 'message reached the listening conversation');
      assert.match(got.body, /暗号？/); assert.match(got.body, /not the user/);
      await cl.call('bridge_send', { body: 'HERON (via listen)', reply_to: got.id, my_session: csid }); // no "to": goes back to the writer
      const l1 = await pending;
      assert.equal(l1.status, 'done', JSON.stringify(l1));
      assert.equal(l1.session.delivery, 'listen');
      assert.equal(l1.reply, 'HERON (via listen)');
      await cl.call('bridge_send', { body: 'user approved: done', reply_to: got.id, my_session: csid });
      let fwd = null;
      for (let i = 0; i < 50 && !fwd; i++) {
        await new Promise((r) => setTimeout(r, 200));
        fwd = (await ccall('bridge_inbox', { include_read: true })).messages.find((m) => /follow-up/.test(m.body) && /user approved/.test(m.body));
      }
      assert.ok(fwd, 'later replies are forwarded too');
      store0.unregisterListener('claude', csid);
      cl.p.kill(); cx2.kill();
      console.log('✔ claude sessions: CLI login errors explained; listening conversations get messages live');
    }

    // watching: the send above auto-subscribed this thread. It notifies only when the thread has
    // stopped (quiet for quiet_minutes) after turns it ran on its own without reporting back.
    process.env.CODEX_HOME = codexHome; // for the in-process watch module below
    delete require.cache[require.resolve('../src/transcripts')]; delete require.cache[require.resolve('../src/watch')];
    const watch = require('../src/watch');
    const setIdle = (n) => { const c = JSON.parse(fs.readFileSync(path.join(tmp, 'config.json'), 'utf8')); c.watchIdleMinutes = n; fs.writeFileSync(path.join(tmp, 'config.json'), JSON.stringify(c)); };
    setIdle(0); // the all-idle notice has its own test below
    assert.ok(watch.list().some((w) => w.thread === appId && w.quiet_minutes === 1), 'auto-watched after bridge_session_send');
    const L = (o) => JSON.stringify(o) + '\n';
    let clock = Date.now();
    const ts = () => new Date(clock += 10).toISOString();
    const later = () => clock + 6 * 60e3; // past the quiet period
    // user = null → a turn with no typed user message (Codex continuing, or another thread reporting in)
    const turn = (user, reply, done = true, extra = '', trigger) => L({ type: 'event_msg', timestamp: ts(), payload: { type: 'task_started', ...(trigger ? { turn_attribution: { turn_trigger: trigger } } : {}) } }) +
      L({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<codex_apps_client_time_context>x</codex_apps_client_time_context>' }] } }) +
      (user ? L({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: user }] } }) : '') +
      extra +
      (reply ? L({ type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: reply }] } }) : '') +
      (done ? L({ type: 'event_msg', timestamp: ts(), payload: { type: 'task_complete' } }) : '');
    const mcpCall = (tool) => L({ type: 'event_msg', payload: { type: 'item_completed', item: { type: 'McpToolCall', server: 'agent_bridge', tool, status: 'completed' } } });
    const notes = (from) => store0.allMessages().slice(from).filter((m) => m.thread === `watch:${appId}`);
    let before = store0.allMessages().length;
    fs.appendFileSync(appFile, turn('[agent-bridge:task_xyz] bridge-started', 'bridge reply'));        // reported by the worker
    fs.appendFileSync(appFile, turn('用户在 Codex 里随手问了一句', '用户问题的回答'));                    // the user typed it
    fs.appendFileSync(appFile, turn(null, null, false));                                               // still running
    assert.equal(watch.check({ now: later() }), 0, 'nothing yet (bridge turn, user turn, open turn)');
    fs.appendFileSync(appFile, L({ type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'JOB-12 第八轮已验收。' }] } }) +
      L({ type: 'event_msg', timestamp: ts(), payload: { type: 'task_complete' } }));
    assert.equal(watch.check(), 0, 'finished, but not quiet long enough yet');
    assert.equal(watch.check({ now: later() }), 1, 'quiet and unreported → one notification');
    assert.equal(watch.check({ now: later() }), 0, 'and only once');
    assert.match(notes(before)[0].body, /🔔[\s\S]*has stopped[\s\S]*after 1 turn\(s\)[\s\S]*without reporting back[\s\S]*第八轮已验收/);
    assert.ok(!store0.allMessages().slice(before).some((m) => m.body.includes('用户问题的回答')), 'user-typed turn not forwarded');

    // several silent turns in a row → still one notification, with the last reply
    before = store0.allMessages().length;
    for (let i = 1; i <= 3; i++) fs.appendFileSync(appFile, turn(null, `第${i}步完成`));
    assert.equal(watch.check(), 0, 'burst still settling');
    assert.equal(watch.check({ now: later() }), 1, 'one wake for the whole burst');
    assert.match(notes(before)[0].body, /after 3 turn\(s\)[\s\S]*wrote 3 message\(s\)[\s\S]*第1步完成[\s\S]*第2步完成[\s\S]*第3步完成 ?|\(last\)/);
    assert.ok(notes(before)[0].body.includes('第1步完成'), 'every reply of the run, not just the last');

    // the reported case: a long hand-in report, then a short receipt in the same run → the report
    // must survive even when the run is too long to quote in full
    before = store0.allMessages().length;
    const report = '第二轮已交付：' + '修复了存档、背包与读档流程，并补齐测试。'.repeat(500);
    fs.appendFileSync(appFile, turn(null, null, true,
      L({ type: 'response_item', timestamp: ts(), payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: report }] } }) +
      L({ type: 'response_item', timestamp: ts(), payload: { type: 'function_call', name: 'exec_command', arguments: '{}' } }) +
      L({ type: 'response_item', timestamp: ts(), payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '交叉复跑通过。' }] } })));
    assert.equal(watch.check({ now: later() }), 1);
    const rb = notes(before)[0].body;
    assert.match(rb, /wrote 2 message\(s\)[\s\S]*last tool call/);
    assert.match(rb, /\[1\/2\][\s\S]*第二轮已交付：修复了存档[\s\S]*\[2\/2\][\s\S]*\(last\)[\s\S]*交叉复跑通过/, 'the report is kept, not only the receipt');
    assert.match(rb, /shortened; full text: bridge_session_read id=0000bbbb-1111-2222-3333-444455556666/);
    assert.ok(rb.length < 9000, 'still bounded');

    // a thread that reports back never wakes Claude
    before = store0.allMessages().length;
    fs.appendFileSync(appFile, turn(null, '干活中'));
    fs.appendFileSync(appFile, turn(null, '已用 bridge_send 汇报', true, mcpCall('bridge_send')));
    assert.equal(watch.check({ now: later() }), 0, 'reported with bridge_send');
    clock = Date.now() - 2000; // the message below gets a real timestamp
    fs.appendFileSync(appFile, turn(null, '又做了一点'));
    store0.sendMessage({ from: 'codex', from_session: appId, to: 'claude', body: '完成了' });
    assert.equal(watch.check({ now: later() }), 0, 'reported via a bridge message from that thread');
    fs.appendFileSync(appFile, turn(null, '自己继续了'));
    fs.appendFileSync(appFile, turn('[agent-bridge:task_abc] Claude 又问了', '回答 Claude'));
    assert.equal(watch.check({ now: later() }), 0, 'a later bridge turn covers the earlier silent one');
    fs.appendFileSync(appFile, turn(null, '自己继续了'));
    fs.appendFileSync(appFile, turn('用户在 Codex 里接手了', '好的'));
    assert.equal(watch.check({ now: later() }), 0, 'the user took over in Codex');
    assert.equal(notes(before).length, 0, 'no notifications at all');

    // a watched thread that hands work to another thread (Codex app create_thread) → that thread is
    // followed for the same conversation, including the turn the hand-off started
    before = store0.allMessages().length;
    const kidId = '0000cccc-1111-2222-3333-444455556666';
    const kidFile = path.join(sdir, `rollout-2026-01-01T02-00-00-${kidId}.jsonl`);
    const handoff = L({ type: 'event_msg', timestamp: ts(), payload: { type: 'item_completed', item: { type: 'McpToolCall', server: 'codex_app', tool: 'create_thread', status: 'completed',
      arguments: { title: 'JOB-99 · 新的实施线程', prompt: '开工' }, result: { content: [{ type: 'text', text: JSON.stringify({ threadId: kidId, hostId: 'local' }) }] } } } });
    fs.appendFileSync(appFile, turn('[agent-bridge:task_def] Claude 让主线程分派', '已转交 JOB-99，开工。', true, handoff));
    fs.writeFileSync(kidFile, L({ type: 'session_meta', payload: { id: kidId, cwd: tmp, originator: 'Codex Desktop' } }) + turn('开工（主线程发来的派活消息）', '已接手，开始实施。', true, '', 'app_tool_create_thread'));
    assert.equal(watch.check(), 0, 'kid found and followed; still settling');
    // the kid is now followed; its first turn was folded in as soon as it was found
    const kidWatch = watch.list().find((w) => w.thread === kidId);
    assert.ok(kidWatch && kidWatch.label === 'JOB-99 · 新的实施线程' && kidWatch.parent === appId, 'kid followed, labelled with its full title');
    fs.appendFileSync(kidFile, turn(null, 'JOB-99 第一轮已交付。'));
    assert.equal(watch.check({ now: later() }), 1, 'kid stopped without reporting → one wake');
    assert.match(store0.allMessages().slice(before).map((m) => m.body).join('\n'), /"JOB-99 · 新的实施线程" \(0000cccc-1111-2222-3333-444455556666\) has stopped[\s\S]*after 2 turn\(s\)[\s\S]*已接手[\s\S]*第一轮已交付/);

    // two watched threads stopping close together → one combined message; a thread that is about to
    // come due holds the other briefly so both go out together
    before = store0.allMessages().length;
    const T1 = Date.now() + 10 * 60e3;
    clock = T1 - 20; fs.appendFileSync(appFile, turn(null, '主线程自己整理完了'));            // ends ≈ T1
    clock = T1 + 30e3 - 20; fs.appendFileSync(kidFile, turn(null, 'JOB-99 第二轮已交付。'));   // ends ≈ T1 + 30s
    assert.equal(watch.check({ now: T1 + 65e3 }), 0, 'main is due, but the kid is about to be: hold');
    assert.equal(watch.check({ now: T1 + 100e3 }), 1, 'then one message for both');
    const combo = notes(before).length ? notes(before)[0] : store0.allMessages().slice(before).find((m) => m.thread && m.thread.startsWith('watch:'));
    assert.match(combo.body, /🔔 2 watched Codex threads have stopped[\s\S]*主线程自己整理完了[\s\S]*JOB-99 第二轮已交付/);
    assert.equal(combo.thread, `watch:${appId},${kidId}`);
    assert.equal(watch.remove({ thread: appId }), 2, 'removing the parent watch removes the followed one too');
    watch.add({ thread: appId }); // restore for the listener test below
    // a listening session (quiet 0, counting user turns) is woken when the thread stops
    const S5 = 'sess-five';
    watch.add({ thread: appId, subscriber_session: S5, label: 'main', include_user_turns: true, quiet_minutes: 0 });
    store0.inbox('claude', { session: S5, markRead: true, limit: 1000 });
    const w5 = spawn(process.execPath, [BIN, 'wait', '--as', 'claude', '--session', S5, '--timeout', '40'], { env: senv });
    let o5 = ''; w5.stdout.on('data', (d) => { o5 += d; });
    await new Promise((r) => setTimeout(r, 600));
    clock = Date.now() + 1000; // after the test report message above
    fs.appendFileSync(appFile, turn('用户直接在 Codex 里说了话', '已处理用户的新要求。'));
    await new Promise((r) => w5.on('close', r));
    assert.match(o5, /to this session[\s\S]*"main" \(0000bbbb-1111-2222-3333-444455556666\) has stopped[\s\S]*已处理用户的新要求/);
    store0.unregisterListener('claude', S5); watch.remove({ thread: appId }); // keep later tests isolated
    console.log('✔ watch: one wake when a thread stops unreported; silent on reports, bridge turns, user turns, open turns');

    // all watched threads of one conversation idle → one 🛑 notice per transition; status query
    {
      setIdle(5);
      const S6 = 'sess-six';
      const ids = ['0000dddd-1111-2222-3333-444455556666', '0000eeee-1111-2222-3333-444455556666'];
      const files = ids.map((id, i) => {
        const f = path.join(sdir, `rollout-2026-01-01T0${3 + i}-00-00-${id}.jsonl`);
        fs.writeFileSync(f, L({ type: 'session_meta', payload: { id, cwd: tmp, originator: 'Codex Desktop' } }));
        return f;
      });
      for (const [i, id] of ids.entries()) watch.add({ thread: id, subscriber_session: S6, label: `线${i + 1}` });
      clock = Date.now();
      fs.appendFileSync(files[0], turn(null, '线1 交付完毕，等待下一段。'));
      fs.appendFileSync(files[1], turn(null, null, false)); // still running
      const idleNotes = () => store0.allMessages().filter((m) => m.thread === `watch-idle:${S6}`);
      const t0 = Date.now();
      watch.check({ now: t0 }); // first sight: state recorded, no notice
      assert.equal(idleNotes().length, 0);
      watch.check({ now: t0 + 6 * 60e3 });
      assert.equal(idleNotes().length, 0, 'one thread is running → not all idle');
      // status: per thread, mine only
      const st = watch.status({ subscriber: 'claude', subscriber_session: S6 });
      assert.equal(st.length, 2, 'only this conversation\'s threads');
      const s1 = st.find((x) => x.thread === ids[0]); const s2 = st.find((x) => x.thread === ids[1]);
      assert.equal(s1.running, false); assert.equal(s2.running, true);
      assert.match(s1.last_message, /线1 交付完毕/); assert.ok(s1.last_activity && s1.quiet_minutes === 0);
      // the second thread finishes, and has an unanswered bridge message
      fs.appendFileSync(files[1], L({ type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '线2 也做完了。' }] } }) +
        L({ type: 'event_msg', timestamp: ts(), payload: { type: 'task_complete' } }));
      const fl = store0.createTask({ from: 'claude', to: 'codex', title: 'x', details: 'x', mode: 'session' });
      store0.updateTask(fl.id, (x) => { x.session = { id: ids[1] }; });
      watch.check({ now: t0 + 1 * 60e3 });
      assert.equal(idleNotes().length, 0, 'not quiet long enough yet');
      watch.check({ now: t0 + 6 * 60e3 });
      assert.equal(idleNotes().length, 1, 'all idle → one notice');
      const body = idleNotes()[0].body;
      assert.match(body, /🛑 All 2 Codex thread\(s\) you are watching are idle/);
      assert.match(body, /"线1"[\s\S]*quiet 6 min[\s\S]*线1 交付完毕/);
      assert.match(body, /"线2"[\s\S]*still unanswered \(task_/);
      assert.equal(idleNotes()[0].to_session, S6);
      watch.check({ now: t0 + 9 * 60e3 });
      assert.equal(idleNotes().length, 1, 'not repeated while still idle');
      assert.equal(watch.status({ subscriber: 'claude', subscriber_session: S6 }).find((x) => x.thread === ids[1]).in_flight, fl.id);
      // one runs again, then everything stops again → a second notice
      store0.updateTask(fl.id, (x) => { x.status = 'done'; });
      fs.appendFileSync(files[0], turn(null, null, false));
      watch.check({ now: t0 + 7 * 60e3 });
      fs.appendFileSync(files[0], L({ type: 'event_msg', timestamp: ts(), payload: { type: 'task_complete' } }));
      watch.check({ now: t0 + 16 * 60e3 });
      assert.equal(idleNotes().length, 2, 'notice again after a thread ran again');
      for (const id of ids) watch.remove({ thread: id });
      setIdle(0);
      console.log('✔ watch: all-idle notice (once per transition, in-flight flagged), status query');
    }

    // bridge hand-off chain: a watched Codex thread messaging another through the bridge passes
    // the watch on, and the watcher hears when the receiver answers
    {
      const mcpTools = require('../src/mcp').tools('codex', 'claude');
      const send = mcpTools.find((x) => x.name === 'bridge_session_send');
      const mk = (tag) => {
        const id = `0000${tag}-2222-3333-4444-555566667777`;
        const f = path.join(sdir, `rollout-2026-01-02T00-00-00-${id}.jsonl`);
        fs.writeFileSync(f, L({ type: 'session_meta', payload: { id, cwd: tmp } }) + L({ type: 'event_msg', payload: { type: 'task_started' } }) + L({ type: 'event_msg', payload: { type: 'task_complete' } }));
        const old = new Date(Date.now() - 5 * 60e3); fs.utimesSync(f, old, old);
        return id;
      };
      const [X, Y, Z, Q] = ['aaa1', 'aaa2', 'aaa3', 'aaa4'].map(mk);
      const W = 'sess-chain'; const W3 = 'sess-chain-manual';
      watch.add({ thread: X, subscriber_session: W, label: '主线X' });
      watch.add({ thread: X, subscriber_session: W3 }); watch.add({ thread: Y, subscriber_session: W3 }); // W3 already watches Y itself
      const bells = (sess, thread) => store0.allMessages().filter((m) => m.to_session === sess && m.thread === `watch-chain:${thread}`);
      const r1 = await send.run({ agent: 'codex', session: Y, message: '派工给 Y', my_session: X, wait_seconds: 30, watch: false });
      assert.equal(r1.status, 'done', JSON.stringify(r1));
      const wy = watch.list({ subscriber_session: W }).find((w) => w.thread === Y);
      assert.ok(wy && wy.parent === X && wy.via === 'bridge' && /由 主线X 派出/.test(wy.label), 'Y watched for W, labelled');
      assert.equal(watch.list({ subscriber_session: W3 }).filter((w) => w.thread === Y).length, 1, 'no second watch for W3');
      assert.equal(bells(W, Y).length, 1); assert.match(bells(W, Y)[0].body, new RegExp(`🔔 Codex thread "派工给|🔔 Codex thread .*\\(${Y}\\) answered a bridge message from the watched thread "主线X" \\(${X}\\) \\(task ${r1.task_id}\\)[\\s\\S]*REPLY in ${Y}`));
      assert.equal(bells(W3, Y).length, 1, 'W3 told once');
      // second link: Y → Z
      fs.utimesSync(path.join(sdir, `rollout-2026-01-02T00-00-00-${Y}.jsonl`), new Date(Date.now() - 5 * 60e3), new Date(Date.now() - 5 * 60e3));
      const r2 = await send.run({ agent: 'codex', session: Z, message: '再派给 Z', my_session: Y, wait_seconds: 30, watch: false });
      assert.equal(r2.status, 'done');
      const wz = watch.list({ subscriber_session: W }).find((w) => w.thread === Z);
      assert.ok(wz && wz.parent === Y && wz.depth === 2, 'Z followed for W two links down');
      assert.equal(bells(W, Z).length, 1, 'W told when Z answered');
      // a thread nobody watches passes nothing on
      const before = watch.list().length;
      const r3 = await send.run({ agent: 'codex', session: Z, message: '无人监视的发送', my_session: Q, wait_seconds: 30, watch: false });
      assert.equal(r3.status, 'done'); assert.equal(watch.list().length, before, 'no new watches');
      assert.equal(bells(W, Z).length, 1, 'and no extra notice');
      // status shows how each was added; one can be removed alone
      const st = watch.status({ subscriber: 'claude', subscriber_session: W });
      assert.match(st.find((x) => x.thread === Y).added_by, new RegExp(`bridge hand-off from ${X}`));
      assert.equal(st.find((x) => x.thread === X).added_by, 'direct');
      assert.equal(watch.remove({ thread: Z, subscriber_session: W }), 1, 'removed alone');
      for (const s of [W, W3]) for (const t of [X, Y]) watch.remove({ thread: t, subscriber_session: s });
      console.log('✔ watch: bridge hand-off chain (W→X→Y→Z) passes the watch on and tells W on each answer; no duplicate for manual watches; unwatched senders pass nothing');
    }

    // a delivery whose worker died after Codex had already answered is finished from the record
    {
      const d = require('../src/dispatch');
      const appT = store0.createTask({ from: 'claude', from_session: 'sess-recover', to: 'codex', title: 'x', details: 'recover me', mode: 'session' });
      const tid = appT.id;
      const thread = '0000bbbb-1111-2222-3333-444455556666';
      const af = fs.readdirSync(sdir).find((f) => f.includes(thread));
      fs.appendFileSync(path.join(sdir, af), L({ type: 'event_msg', payload: { type: 'task_started' } }) +
        L({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: `[agent-bridge:${tid}]\nrecover me` }] } }) +
        L({ type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'answered before the crash' }] } }) +
        L({ type: 'event_msg', payload: { type: 'task_complete' } }));
      store0.updateTask(tid, (x) => { x.session = { id: thread, delivery: 'queue' }; x.status = 'running'; x.dispatch = { worker_pid: 999999, started: new Date(Date.now() - 60e3).toISOString(), delivery: 'queue', queued: new Date(Date.now() - 60e3).toISOString(), cmd: 'codex queue …' }; });
      const adopted = d.adoptQueued();
      assert.ok(adopted.includes(tid), 'dead worker noticed');
      let rt; for (let i = 0; i < 60; i++) { rt = store0.getTask(tid); if (rt.status === 'done') break; await new Promise((r) => setTimeout(r, 250)); }
      assert.equal(rt.status, 'done'); assert.equal(rt.result, 'answered before the crash'); assert.ok(rt.dispatch.finished);
      assert.ok(store0.allMessages().some((m) => m.task_id === tid && m.to_session === 'sess-recover' && /answered before the crash/.test(m.body)), 'reply delivered to the sender');
      console.log('✔ recovery: a delivery whose worker died is finished from the transcript, not sent again');
    }
  }

  // per-session addressing + listeners (wait)
  {
    process.env.AGENT_BRIDGE_HOME = tmp;
    const store = require('../src/store');
    const S1 = 'sess-one'; const S2 = 'sess-two'; const S3 = 'sess-three';
    // isolation: a message for S1 is invisible to S3; agent-wide is visible to both
    store.sendMessage({ from: 'codex', to: 'claude', to_session: S1, body: 'only for S1' });
    store.sendMessage({ from: 'codex', to: 'claude', body: 'for any claude' });
    const in3 = store.inbox('claude', { session: S3, markRead: false, limit: 1000 }).messages.map((m) => m.body);
    assert.ok(in3.includes('for any claude') && !in3.includes('only for S1'));
    // reply routing: codex replies to a message from S1 → lands in S1 only
    const q1 = store.sendMessage({ from: 'claude', from_session: S1, to: 'codex', body: 'question from S1' });
    const ans = store.sendMessage({ from: 'codex', to: 'claude', reply_to: q1.id, body: 'answer for S1' });
    assert.equal(ans.to_session, S1);
    console.log('✔ per-session addressing and reply routing');

    // listeners: mark everything so far read for S1/S2, then start S1 then S2 (S2 = primary)
    for (const s of [S1, S2]) store.inbox('claude', { session: s, markRead: true, limit: 1000 });
    const waiter = (s) => {
      const pr = spawn(process.execPath, [BIN, 'wait', '--as', 'claude', '--session', s, '--timeout', '20'], { env });
      let out = ''; pr.stdout.on('data', (d) => { out += d; });
      return { pr, done: new Promise((r) => pr.on('close', () => r(out))) };
    };
    const w1 = waiter(S1); await new Promise((r) => setTimeout(r, 400));
    const w2 = waiter(S2); await new Promise((r) => setTimeout(r, 400));
    assert.deepEqual(store.listListeners('claude').map((l) => l.session), [S2, S1], 'S2 started last → primary');

    store.sendMessage({ from: 'codex', to: 'claude', body: 'WIDE-1' });
    const o2 = await w2.done;
    assert.match(o2, /WIDE-1/); assert.match(o2, /primary listener/);
    // S2 is now "handling" (process exited) but keeps the primary role; S1 must NOT wake for WIDE-1
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal(w1.pr.exitCode, null, 'non-primary S1 is not woken by an agent-wide message');
    store.sendMessage({ from: 'codex', to: 'claude', to_session: S1, body: 'DIRECT-S1' });
    const o1 = await w1.done;
    assert.match(o1, /DIRECT-S1[\s\S]*/); assert.match(o1, /to this session/);
    assert.doesNotMatch(o1, /WIDE-1/, 'S1 is not shown WIDE-1 at all (no FYI, saves tokens)');
    // S2 re-arms: keeps its original start time, so it stays primary over S1 re-arming later
    const w2b = waiter(S2); await new Promise((r) => setTimeout(r, 400));
    const w1b = waiter(S1); await new Promise((r) => setTimeout(r, 400));
    assert.equal(store.primaryListener('claude').session, S2, 'primary role is stable across re-arms');
    // stop
    spawn(process.execPath, [BIN, 'wait', '--as', 'claude', '--session', S1, '--stop'], { env });
    assert.match(await w1b.done, /stopped or replaced/);
    w2b.pr.kill();
    console.log('✔ wait: primary gets agent-wide, others only their own, no FYI, stable primary, stop');

    // --help and unknown arguments never start listening
    {
      const { spawnSync } = require('child_process');
      const SH = 'sess-help';
      const h = spawnSync(process.execPath, [BIN, 'wait', '--help', '--session', SH], { env, encoding: 'utf8', timeout: 10000 });
      assert.equal(h.status, 0); assert.match(h.stdout, /usage: agent-bridge wait[\s\S]*--follow/);
      const bad = spawnSync(process.execPath, [BIN, 'wait', '--bogus', '--session', SH], { env, encoding: 'utf8', timeout: 10000 });
      assert.notEqual(bad.status, 0); assert.match(bad.stderr, /unknown argument\(s\) for wait: --bogus/);
      assert.ok(!store.listListeners('claude').some((l) => l.session === SH), 'neither registered a listener');
      console.log('✔ wait --help / unknown arguments refused without listening');
    }

    // --follow: keeps running, one summary line per message (then its text), marked read only once printed
    {
      const SF = 'sess-follow';
      store.inbox('claude', { session: SF, markRead: true, limit: 1000 });
      const pf = spawn(process.execPath, [BIN, 'wait', '--as', 'claude', '--session', SF, '--follow'], { env });
      let fo = ''; let fe = ''; pf.stdout.on('data', (d) => { fo += d; }); pf.stderr.on('data', (d) => { fe += d; });
      await new Promise((r) => setTimeout(r, 600));
      const until = async (re) => { for (let i = 0; i < 60 && !re.test(fo); i++) await new Promise((r) => setTimeout(r, 200)); assert.match(fo, re); };
      const f1 = store.sendMessage({ from: 'codex', to: 'claude', to_session: SF, thread: 'tf', body: `FOLLOW-ONE ${'x'.repeat(5000)}\nsecond line` });
      await until(new RegExp(`\\[agent-bridge\\] msg ${f1.id} from codex thread tf: FOLLOW-ONE x+ … \\[\\+\\d+ chars; full text: bridge_thread thread=tf\\]\\n`));
      const f1b = store.sendMessage({ from: 'codex', to: 'claude', to_session: SF, body: 'line A\nline B' });
      await until(new RegExp(`msg ${f1b.id} from codex: line A\\\\nline B\\n`));
      assert.equal(fo.trim().split('\n').length, 2, 'exactly one stdout line per message');
      for (let i = 0; i < 20 && store.unreadCount('claude', SF); i++) await new Promise((r) => setTimeout(r, 100));
      assert.equal(store.unreadCount('claude', SF), 0, 'marked read after printing');
      const f2 = store.sendMessage({ from: 'codex', to: 'claude', to_session: SF, body: 'FOLLOW-TWO' });
      await until(new RegExp(`msg ${f2.id} from codex: FOLLOW-TWO`));
      assert.ok(pf.exitCode === null, 'still running after two messages');
      assert.ok(store.listListeners('claude').some((l) => l.session === SF && l.pid === pf.pid), 'registered as a listener');
      spawn(process.execPath, [BIN, 'wait', '--as', 'claude', '--session', SF, '--stop'], { env });
      await new Promise((r) => pf.on('close', r));
      assert.match(fe, /listener was stopped or replaced/, 'status goes to stderr');
      assert.ok(fo.trim().split('\n').every((l) => l.startsWith('[agent-bridge] msg ')), 'stdout has message lines only');
      console.log('✔ wait --follow: stays up, one stdout line per message, status on stderr, read only after printing, --stop');
    }

    // wait --status and per-conversation rules
    {
      const { spawnSync } = require('child_process');
      const run = (args, extra = {}) => spawnSync(process.execPath, [BIN, ...args], { env: { ...env, ...extra }, encoding: 'utf8', timeout: 15000 });
      const SR = 'sess-rules';
      let r = run(['wait', '--status', '--session', SR]);
      assert.equal(r.status, 0, 'a conversation that never listened is not warned'); assert.match(r.stdout, /has not started a listener/);
      assert.ok(!store.listListeners('claude').some((l) => l.session === SR), '--status starts nothing');
      let pf = spawn(process.execPath, [BIN, 'wait', '--as', 'claude', '--session', SR, '--follow'], { env });
      await new Promise((res) => setTimeout(res, 800));
      r = run(['wait', '--status', '--session', SR]);
      assert.equal(r.status, 0); assert.match(r.stdout, /listening: claude session sess-rules · follow · running/);
      pf.kill('SIGKILL'); await new Promise((res) => pf.on('close', res)); // the listener dies (e.g. Monitor expired)
      r = run(['wait', '--status', '--session', SR]);
      assert.equal(r.status, 1, 'lost listener → warn'); assert.match(r.stdout, /NOT LISTENING/);
      pf = spawn(process.execPath, [BIN, 'wait', '--as', 'claude', '--session', SR, '--follow'], { env });
      await new Promise((res) => setTimeout(res, 800));
      run(['wait', '--stop', '--session', SR]); await new Promise((res) => pf.on('close', res));
      r = run(['wait', '--status', '--session', SR]);
      assert.equal(r.status, 0, 'stopped on purpose → no warning'); assert.match(r.stdout, /stopped its listener on purpose/);
      // rules
      r = run(['rules', '--session', SR]); assert.match(r.stdout, /no rules for session sess-rules/);
      fs.mkdirSync(path.join(tmp, 'rules'), { recursive: true });
      fs.writeFileSync(path.join(tmp, 'rules', `${SR}.md`), '# 工作规则\n- 给 Codex 主线发消息一律用 bridge_session_send\n- 监听用 wait --follow\n');
      r = run(['rules', '--session', SR]); assert.match(r.stdout, /2 rule\(s\)[\s\S]*bridge_session_send[\s\S]*wait --follow/);
      const hookStart = spawnSync(process.execPath, [BIN, 'rules', '--hook'], { env, input: JSON.stringify({ session_id: SR }), encoding: 'utf8' });
      assert.match(hookStart.stdout, /Working rules for this conversation/);
      const noRules = spawnSync(process.execPath, [BIN, 'rules', '--hook'], { env, input: JSON.stringify({ session_id: 'sess-none' }), encoding: 'utf8' });
      assert.equal(noRules.stdout, '', 'hook mode is silent without rules');
      const hook = spawnSync(process.execPath, [BIN, 'hook', '--as', 'claude'], { env, input: JSON.stringify({ session_id: SR }), encoding: 'utf8' });
      assert.match(hook.stdout, /This conversation has 2 working rule\(s\)/);
      console.log('✔ wait --status; per-conversation rules (rules command, SessionStart hook mode, prompt hook line)');
    }

    // debounce: a burst of 3 messages (1s apart) wakes the listener once, with all 3
    const S4 = 'sess-four';
    store.inbox('claude', { session: S4, markRead: true, limit: 1000 });
    const w4 = waiter(S4); await new Promise((r) => setTimeout(r, 400));
    for (const n of [1, 2, 3]) { store.sendMessage({ from: 'codex', to: 'claude', to_session: S4, body: `BURST-${n}` }); await new Promise((r) => setTimeout(r, 1000)); }
    const o4 = await w4.done;
    assert.match(o4, /3 new message\(s\)/); assert.match(o4, /BURST-1[\s\S]*BURST-2[\s\S]*BURST-3/);
    // long bodies are truncated in the wake output
    const w4b = waiter(S4); await new Promise((r) => setTimeout(r, 400));
    store.sendMessage({ from: 'codex', to: 'claude', to_session: S4, body: `HEAD${'L'.repeat(5000)}THE-END` });
    const o4b = await w4b.done;
    assert.match(o4b, /\[3511 chars omitted; bridge_thread for full text\]/); assert.match(o4b, /HEAD/); assert.match(o4b, /THE-END/, 'the end is kept');
    // messages older than 24h never count as unread
    fs.appendFileSync(path.join(tmp, 'messages.jsonl'), JSON.stringify({ id: 'msg_old1', ts: new Date(Date.now() - 2 * 864e5).toISOString(), from: 'codex', to: 'claude', to_session: S4, body: 'ancient' }) + '\n');
    assert.equal(store.unreadCount('claude', S4), 0, 'old message ignored');
    console.log('✔ fewer wakes: burst debounce, truncated bodies, 24h unread window');

    // hook counts per session
    const hook = spawn(process.execPath, [BIN, 'hook', '--as', 'claude'], { env });
    let hout = ''; hook.stdout.on('data', (d) => { hout += d; });
    hook.stdin.end(JSON.stringify({ session_id: S3 }));
    await new Promise((r) => hook.on('close', r));
    assert.match(hout, /Your session id is sess-three/);
    console.log('✔ hook is per session');
  }

  // transcripts: just make sure they don't throw on this machine
  for (const a of ['claude', 'codex']) {
    const s = await claude.call('bridge_sessions_list', { agent: a, limit: 2 });
    console.log(`✔ ${a} sessions visible: ${s.length}`);
    if (s.length) {
      const r = await claude.call('bridge_session_read', { agent: a, id: s[0].id, last: 2, max_chars: 200 });
      console.log(`   latest "${(s[0].title || '').slice(0, 50)}" → ${r.total_messages} msgs`);
    }
  }

  claude.p.kill(); codex.p.kill();
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('\nALL OK');
})().catch((e) => { console.error(e); process.exit(1); });
