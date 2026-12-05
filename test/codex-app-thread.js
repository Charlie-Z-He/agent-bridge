'use strict';
// Codex threads the desktop app owns go through its queue even when their transcript says
// originator "codex_exec" (a thread made by `codex exec` that the user took over in the app) and the
// app does not hold the writer lock right now; the app's own records (state_<n>.sqlite) decide. After
// queueing, an app thread the app does not hold is woken in the background. A headless resume that
// is still needed (a plain exec thread) keeps the thread's own model and effort, and the reply says so.
// Isolated AGENT_BRIDGE_HOME / CODEX_HOME; fake codex (node scripts); no real Codex, no real link.
const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
const assert = require('node:assert/strict');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-app-thread-'));
const home = path.join(root, 'ab'); const codex = path.join(root, 'codex');
fs.mkdirSync(home); fs.mkdirSync(codex);
process.env.AGENT_BRIDGE_HOME = home; process.env.CODEX_HOME = codex; process.env.CLAUDE_CONFIG_DIR = path.join(root, 'claude');
// any wake link a detached worker might open goes to a recorder, never to the system handler
const opened = path.join(root, 'opened.txt'); const opener = path.join(root, 'opener.js');
fs.writeFileSync(opener, `require('fs').appendFileSync(${JSON.stringify(opened)}, process.argv[2]+'\\n');`);
const ids = {
  section: '01a2f000-0000-7000-8000-000000000001',  // codex_exec, in an app sidebar section (the main-thread case)
  seen: '01a2f000-0000-7000-8000-000000000002',     // codex_exec, opened in the app (read receipt)
  pinned: '01a2f000-0000-7000-8000-000000000003',   // codex_exec, pinned
  exec: '01a2f000-0000-7000-8000-000000000004',     // codex_exec, never in the app
  desk: '01a2f000-0000-7000-8000-000000000005',     // made in the app
  nodb: '01a2f000-0000-7000-8000-000000000006',     // not in the app's database at all
};
const sdir = path.join(codex, 'sessions', '2026', '12', '01'); fs.mkdirSync(sdir, { recursive: true });
const L = (o) => JSON.stringify(o) + '\n';
const file = (id) => path.join(sdir, `rollout-2026-12-01T00-00-00-${id}.jsonl`);
const turn = (model, effort, extra = {}) => L({ timestamp: new Date().toISOString(), type: 'turn_context', payload: { model, effort, ...extra } });
for (const [k, id] of Object.entries(ids)) {
  fs.writeFileSync(file(id), L({ type: 'session_meta', payload: { id, cwd: root, originator: k === 'desk' ? 'Codex Desktop' : 'codex_exec' } }) +
    turn('gpt-6.2-sol', 'high') + L({ type: 'event_msg', payload: { type: 'task_started' } }) + L({ type: 'event_msg', payload: { type: 'task_complete' } }));
  const old = new Date(Date.now() - 600e3); fs.utimesSync(file(id), old, old);
}
{
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(path.join(codex, 'state_5.sqlite'));
  db.exec('CREATE TABLE threads(id TEXT PRIMARY KEY, originator TEXT, thread_section_id TEXT, is_pinned INTEGER, model TEXT)');
  db.exec('CREATE TABLE thread_read_receipts(thread_id TEXT PRIMARY KEY, first_unread_turn TEXT, revision INTEGER, last_published_turn TEXT)');
  const put = db.prepare('INSERT INTO threads VALUES(?,?,?,?,?)');
  put.run(ids.section, 'codex_exec', 'sec-1', 0, 'gpt-6.2-sol'); put.run(ids.seen, 'codex_exec', null, 0, null);
  put.run(ids.pinned, 'codex_exec', null, 1, null); put.run(ids.exec, 'codex_exec', null, 0, null); put.run(ids.desk, 'Codex Desktop', null, 0, null);
  db.prepare('INSERT INTO thread_read_receipts(thread_id) VALUES(?)').run(ids.seen);
  db.close();
  // an older state database is ignored (the highest number wins)
  const db4 = new DatabaseSync(path.join(codex, 'state_4.sqlite'));
  db4.exec('CREATE TABLE threads(id TEXT PRIMARY KEY, originator TEXT, thread_section_id TEXT, is_pinned INTEGER)');
  db4.prepare('INSERT INTO threads VALUES(?,?,?,?)').run(ids.exec, 'Codex Desktop', null, 0); db4.close();
}
// fake codex: resume records its argv and answers; queue plays the app (answers into the transcript)
const argvLog = path.join(root, 'resume-argv.jsonl');
const fakeResume = path.join(root, 'fake-resume.js');
fs.writeFileSync(fakeResume, `let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const a=process.argv.slice(2);require('fs').appendFileSync(${JSON.stringify(argvLog)},JSON.stringify(a)+'\\n');require('fs').writeFileSync(a[a.indexOf('-o')+1],'RESUMED '+a[a.length-2]);});`);
const fakeQueue = path.join(root, 'fake-queue.js');
fs.writeFileSync(fakeQueue, `const fs=require('fs');const [,, sid, msg]=process.argv;const f=fs.readdirSync(${JSON.stringify(sdir)}).find(n=>n.includes(sid));
  console.log('Queued');
  setTimeout(()=>{const L=o=>JSON.stringify(o)+'\\n';fs.appendFileSync(require('path').join(${JSON.stringify(sdir)},f),
    L({type:'event_msg',payload:{type:'task_started'}})+L({type:'response_item',payload:{type:'message',role:'user',content:[{type:'input_text',text:msg}]}})+
    L({type:'response_item',payload:{type:'message',role:'assistant',content:[{type:'output_text',text:'LIVE '+sid}]}})+L({type:'event_msg',payload:{type:'task_complete'}}));},500);`);
fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ codex: {
  bin: process.execPath, args: ['-e', ''],
  resumeArgs: [fakeResume, 'exec', 'resume', '--skip-git-repo-check', '-o', '{out}', '{session}', '-'],
  queueArgs: [fakeQueue, '{session}', '{message}'],
} }));

(async () => {
  try {
    const tr = require('../src/transcripts'); const st = require('../src/store'); const d = require('../src/dispatch');
    const w = require('../src/codexwake'); const woken = []; w._open = async (u) => { woken.push(u); };
    // routing
    const info = (k) => tr.sessionInfo('codex', { id: ids[k] });
    const want = { section: ['queue', 'in an app sidebar section'], seen: ['queue', 'opened in the app'], pinned: ['queue', 'pinned in the app'],
      exec: ['resume', 'not opened in the app'], desk: ['queue', 'made in the app'], nodb: ['resume', null] };
    for (const [k, [delivery, why]] of Object.entries(want)) {
      const i = info(k); assert.equal(i.delivery, delivery, k); assert.equal(i.app_reason, why, k); assert.equal(i.originator, k === 'desk' ? 'Codex Desktop' : 'codex_exec');
    }
    assert.equal(info('exec').app_thread, false); assert.equal(info('nodb').app_thread, null);
    console.log('✔ routing: codex_exec threads the app owns (section, opened, pinned) and app threads → queue; plain exec / unknown → resume; newest state db wins');

    // last model: the last turn_context; collaboration_mode as fallback; junk ignored
    fs.appendFileSync(file(ids.exec), turn('gpt-6-luna', 'xhigh') + turn('gpt-6.2-sol', 'high'));
    assert.deepEqual(tr.codexLastModel(file(ids.exec)), { model: 'gpt-6.2-sol', effort: 'high' });
    fs.appendFileSync(file(ids.nodb), L({ type: 'turn_context', payload: { collaboration_mode: { settings: { model: 'gpt-6.2-sol', reasoning_effort: 'medium' } } } }));
    assert.deepEqual(tr.codexLastModel(file(ids.nodb)), { model: 'gpt-6.2-sol', effort: 'medium' });
    fs.appendFileSync(file(ids.nodb), turn('bad model; rm -rf', 'hyper; x'));
    assert.deepEqual(tr.codexLastModel(file(ids.nodb)), { model: null, effort: null });
    for (const k of ['exec', 'nodb']) { const old = new Date(Date.now() - 600e3); fs.utimesSync(file(ids[k]), old, old); }
    console.log('✔ codexLastModel: last turn_context, collaboration_mode fallback, unsafe values dropped');

    const send = async (k, msg) => {
      const t = st.createTask({ from: 'claude', from_session: 'sess-asker', to: 'codex', title: msg, details: msg, mode: 'session' });
      st.updateTask(t.id, (x) => { x.session = { id: ids[k], delivery: 'resume' }; });
      await d.runTask(t.id);
      return st.getTask(t.id);
    };
    // the main-thread case: queued, then woken in the background (app does not hold it)
    let t = await send('section', 'hello main');
    assert.equal(t.status, 'done', JSON.stringify(t)); assert.equal(t.session.delivery, 'queue');
    assert.match(t.result, new RegExp(`LIVE ${ids.section}`));
    assert.deepEqual(woken, [`codex://threads/wake/${ids.section}`]); assert.ok(t.dispatch.woken);
    assert.ok(!fs.existsSync(argvLog), 'no headless resume');
    // the app holds the thread: queued, no wake
    const realLocked = tr.codexWriterLocked; tr.codexWriterLocked = () => true;
    t = await send('seen', 'hello seen'); tr.codexWriterLocked = realLocked;
    assert.equal(t.status, 'done'); assert.equal(woken.length, 1, 'no wake while the app holds it'); assert.equal(t.dispatch.woken, undefined);
    // wakeAfterQueue: false
    const c = JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8')); c.codex.wakeAfterQueue = false;
    fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify(c));
    t = await send('pinned', 'hello pinned'); assert.equal(t.status, 'done'); assert.equal(woken.length, 1);
    c.codex.wakeAfterQueue = true; fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify(c));
    console.log('✔ app threads: queued (no headless resume), woken in the background only when the app does not hold them; switch off works');

    // a plain exec thread: headless resume with the thread's own model, said in the reply
    t = await send('exec', 'hello exec');
    assert.equal(t.status, 'done', JSON.stringify(t)); assert.equal(t.session.delivery, 'resume');
    const argv = fs.readFileSync(argvLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(argv[0].slice(0, 9), ['exec', 'resume', '--skip-git-repo-check', '-o', argv[0][4], '-c', 'model=gpt-6.2-sol', '-c', 'model_reasoning_effort=high']);
    assert.equal(argv[0][9], ids.exec); assert.equal(argv[0][10], '-');
    assert.deepEqual(t.dispatch.resume_model, { model: 'gpt-6.2-sol', effort: 'high', source: "the thread's last turn" });
    const reply = st.allMessages().filter((m) => m.task_id === t.id).map((m) => m.body).join('\n');
    assert.match(reply, /headless resume of a Codex thread, run with model gpt-6\.2-sol \(high\) from the thread's last turn/);
    // no usable model recorded: no override, and the reply says the global default was used
    t = await send('nodb', 'hello nodb');
    const argv2 = fs.readFileSync(argvLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l))[1];
    assert.ok(!argv2.includes('-c'), JSON.stringify(argv2));
    assert.equal(t.dispatch.resume_model.source, 'global default (~/.codex/config.toml)');
    assert.match(st.allMessages().filter((m) => m.task_id === t.id).map((m) => m.body).join('\n'), /run with the global default/);
    assert.ok(!fs.existsSync(opened), 'no real link opened');
    console.log('✔ headless resume (plain exec thread): -c model/effort from the thread, before the session id; reply names the model; none → global default, said so');
    console.log('\nCODEX APP THREAD OK');
  } catch (e) { console.error(e); process.exitCode = 1; }
  finally { setTimeout(() => { try { fs.rmSync(root, { recursive: true, force: true }); } catch {} }, 500); }
})();
