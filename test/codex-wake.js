'use strict';
// agent-bridge codex wake: reads the thread's queue through a (fake) codex app-server, opens
// codex://threads/wake/<id> only when something is queued (or --force), --wait reports whether the
// queue drained. No real Codex and no real link: a copy of node stands in for codex.exe (app-server
// over stdio) and for the URL opener (AGENT_BRIDGE_URL_OPENER). Isolated AGENT_BRIDGE_HOME/CODEX_HOME.
const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
const assert = require('node:assert/strict'); const { spawnSync } = require('node:child_process');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-codex-wake-'));
const home = path.join(root, 'ab'); fs.mkdirSync(home);
process.env.AGENT_BRIDGE_HOME = home; process.env.CODEX_HOME = path.join(root, 'codex'); process.env.CLAUDE_CONFIG_DIR = path.join(root, 'claude');
const BIN = path.join(__dirname, '..', 'bin', 'agent-bridge.js');
const T1 = '01a2aaaa-1111-7000-8000-000000000001';   // a local thread (prefix lookup)
const T2 = '01a2bbbb-2222-7000-8000-000000000002';
const NOPE = '01a2cccc-3333-7000-8000-000000000003'; // unknown to the app-server

// a local Codex transcript for T1, so a prefix resolves
const sdir = path.join(root, 'codex', 'sessions', '2026', '12', '01'); fs.mkdirSync(sdir, { recursive: true });
fs.writeFileSync(path.join(sdir, `rollout-2026-12-01T00-00-00-${T1}.jsonl`), JSON.stringify({ timestamp: new Date().toISOString(), type: 'session_meta', payload: { id: T1, cwd: root, originator: 'Codex Desktop' } }) + '\n');

// stand-ins: codex.exe (app-server) and the URL opener, both node copies driven by one --require stub
const fake = path.join(root, 'bin', 'codex.exe'); fs.mkdirSync(path.dirname(fake)); fs.copyFileSync(process.execPath, fake);
const opener = path.join(root, 'bin', 'opener.exe'); fs.copyFileSync(process.execPath, opener);
const queue = path.join(root, 'queue.json'); const calls = path.join(root, 'calls.jsonl'); const stub = path.join(root, 'stub.js');
fs.writeFileSync(stub, `
const fs=require('fs'); const a1=String(process.argv[1]||'');
const rec=(o)=>fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify(o)+'\\n');
const w=a1.match(/threads[\\\\/]+wake[\\\\/]+([0-9a-f-]{36})/i);
if (w) { rec({open:'codex://threads/wake/'+w[1]}); process.exit(0); }
if (require('path').basename(a1)==='app-server') {
  require('module').runMain=()=>{};   // keep node from loading "app-server" as the main script
  let exp=false; let buf='';
  const send=(o)=>process.stdout.write(JSON.stringify(o)+'\\n');
  process.stdin.on('data',(d)=>{ buf+=d; let i; while((i=buf.indexOf('\\n'))>=0){ const line=buf.slice(0,i); buf=buf.slice(i+1); let m; try{m=JSON.parse(line);}catch{continue;}
    if (m.method==='initialize') { exp=!!(m.params.capabilities&&m.params.capabilities.experimentalApi); send({id:m.id,result:{}}); }
    else if (m.method==='thread/queue/list') {
      rec({list:m.params.threadId});
      if (!exp) { send({id:m.id,error:{message:'thread/queue/list requires experimentalApi capability'}}); continue; }
      const q=JSON.parse(fs.readFileSync(${JSON.stringify(queue)},'utf8')); const t=q[m.params.threadId];
      if (!t) { send({id:m.id,error:{message:'failed to read thread: no rollout found for thread id '+m.params.threadId}}); continue; }
      if (t.drainAfter!=null && --t.drainAfter<0) t.count=0;
      fs.writeFileSync(${JSON.stringify(queue)},JSON.stringify(q));
      send({id:m.id,result:{data:Array.from({length:t.count},(_,k)=>({id:'q'+k})),nextCursor:null}});
    } else if (m.id!=null) send({id:m.id,error:{message:'unexpected '+m.method}});
  }});
  process.stdin.on('end',()=>process.exit(0));
}
`);
process.env.NODE_OPTIONS = `--require "${stub.split(path.sep).join('/')}"`;
process.env.AGENT_BRIDGE_URL_OPENER = opener;
fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ codex: { bin: fake } }));
const setQueue = (q) => fs.writeFileSync(queue, JSON.stringify(q));
const log = () => (fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const opens = () => log().filter((x) => x.open).map((x) => x.open);
const cli = (...args) => spawnSync(process.execPath, [BIN, 'codex', ...args], { env: process.env, encoding: 'utf8', timeout: 60000 });
const settle = () => new Promise((r) => setTimeout(r, 400));   // the opener runs detached

(async () => {
  try {
    const cw = require('../src/codexwake');
    // thread ids: full id, link (any case), local prefix; rubbish refused
    assert.equal(cw.threadId(T2), T2);
    assert.equal(cw.threadId(`codex://threads/${T2.toUpperCase()}`), T2);
    assert.equal(cw.threadId('01a2aaaa-1111'), T1);
    assert.throws(() => cw.threadId('hello'), /not a Codex thread/);
    assert.throws(() => cw.threadId('01a2ffff'), /not a Codex thread/);
    assert.equal(cw.link(T2), `codex://threads/wake/${T2}`);
    console.log('✔ thread ids: full id, codex:// link, local prefix; others refused');

    // nothing queued: link not opened (unless --force)
    setQueue({ [T1]: { count: 0 }, [T2]: { count: 0 } });
    let r = await cw.wake(T2);
    assert.equal(r.queued, 0); assert.equal(r.woken, false); assert.match(r.note, /nothing queued/);
    await settle(); assert.deepEqual(opens(), [], 'nothing opened');
    r = await cw.wake(T2, { force: true }); assert.equal(r.woken, true);
    await settle(); assert.deepEqual(opens(), [`codex://threads/wake/${T2}`]);
    console.log('✔ nothing queued: not opened; --force opens it');

    // queued and the app takes it: --wait reports started
    cw._pollMs = 100;
    setQueue({ [T1]: { count: 2, drainAfter: 3 }, [T2]: { count: 0 } });
    r = await cw.wake('01a2aaaa', { waitSeconds: 10 });
    assert.equal(r.thread, T1); assert.equal(r.queued, 2); assert.equal(r.woken, true); assert.equal(r.started, true);
    await settle(); assert.equal(opens().at(-1), `codex://threads/wake/${T1}`);
    // queued and stays queued (thread busy): started false
    setQueue({ [T1]: { count: 1 }, [T2]: { count: 0 } });
    r = await cw.wake(T1, { waitSeconds: 1 });
    assert.equal(r.woken, true); assert.equal(r.started, false); assert.match(r.note, /still queued/);
    // the queue cannot be read (thread unknown to the app-server): opened anyway, reported
    const before = opens().length;
    r = await cw.wake(NOPE, { waitSeconds: 5 });
    assert.equal(r.woken, true); assert.match(r.check_error, /no rollout found/); assert.equal(r.started, undefined);
    await settle(); assert.equal(opens().length, before + 1);
    console.log('✔ queued: link opened, --wait sees the queue drain or not; unreadable queue still opens and says so');

    // CLI
    setQueue({ [T1]: { count: 1, drainAfter: 1 }, [T2]: { count: 0 } });
    let o = cli('wake', '01a2aaaa', '--wait', '20');
    assert.equal(o.status, 0, o.stdout + o.stderr);
    const j = JSON.parse(o.stdout); assert.equal(j.thread, T1); assert.equal(j.started, true);
    o = cli('wake', T2); assert.equal(o.status, 3); assert.equal(JSON.parse(o.stdout).woken, false);
    o = cli('wake', '--force', T2); assert.equal(o.status, 0, o.stderr); assert.equal(JSON.parse(o.stdout).woken, true);
    o = cli('bogus'); assert.notEqual(o.status, 0); assert.match(o.stdout + o.stderr, /usage: agent-bridge codex wake/);
    o = cli('wake'); assert.notEqual(o.status, 0); assert.match(o.stdout + o.stderr, /usage: agent-bridge codex wake/);
    console.log('✔ CLI: exit 0 when started / opened, 3 when nothing to wake, usage errors');

    // role mode: a caller the bridge cannot verify (a plain process) is refused, nothing opened
    fs.writeFileSync(path.join(root, 'runtime.json'), JSON.stringify({ python: process.execPath, script: path.join(root, 'none.py'), db: path.join(root, 'db') }));
    fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ codex: { bin: fake }, managedChannel: { config: path.join(root, 'runtime.json'), lines: [], rolesEnabled: true } }));
    setQueue({ [T1]: { count: 1 }, [T2]: { count: 1 } });
    await settle(); const n = opens().length;
    o = cli('wake', T2); assert.notEqual(o.status, 0); assert.match(o.stdout + o.stderr, /无法确认调用方身份/);
    await settle(); assert.equal(opens().length, n, 'nothing opened');
    console.log('✔ role mode: unverified caller refused, nothing opened');
    console.log('\nCODEX WAKE OK');
  } catch (e) { console.error(e); process.exitCode = 1; }
  finally { setTimeout(() => { try { fs.rmSync(root, { recursive: true, force: true }); } catch {} }, 500); }
})();
