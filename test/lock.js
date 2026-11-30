'use strict';
// The shared directory lock (src/store.js withLock): a live holder keeps its lock however long it
// pauses; a crashed holder's lock is taken over at once; a holder whose lock was taken over cannot
// free the next holder's lock; a reused pid does not count as the holder. Isolated home.
const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-lock-test-'));
process.env.AGENT_BRIDGE_HOME = home;
const STORE = path.resolve(__dirname, '../src/store.js');
const env = { ...process.env, AGENT_BRIDGE_HOME: home };
const events = path.join(home, 'events.log');
const ev = () => (fs.existsSync(events) ? fs.readFileSync(events, 'utf8').trim().split('\n').filter(Boolean) : []);
const child = (code) => spawn(process.execPath, ['-e', `const s = require(${JSON.stringify(STORE)}); const fs = require('fs'); const log = (x) => fs.appendFileSync(${JSON.stringify(events)}, x + '\\n'); ${code}`], { env, stdio: 'inherit' });
const exited = (p) => new Promise((r) => p.on('exit', (c) => r(c)));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  try {
    const st = require('../src/store');
    // 1 a live holder pauses longer than the old 10 s threshold: the waiter does not get in early
    const a = child(`s.withLock('x', () => { log('A in'); const t = Date.now(); while (Date.now() - t < 13000) {} log('A out'); });`);
    await sleep(1000);
    const b = child(`s.withLock('x', () => log('B in'), { wait: 40000 });`);
    await Promise.all([exited(a), exited(b)]);
    assert.deepEqual(ev(), ['A in', 'A out', 'B in'], 'B entered only after A left');
    fs.rmSync(events, { force: true });
    // 2 the holder crashes inside the lock: the next one takes it over at once (not after 10 s)
    const c = child(`s.withLock('y', () => { log('C in'); process.exit(9); });`);
    await exited(c);
    const t0 = Date.now(); st.withLock('y', () => {}, { wait: 5000 });
    assert.ok(Date.now() - t0 < 3000, `took ${Date.now() - t0} ms`);
    // 3 a holder whose lock was taken over cannot free the new holder's lock
    const dead = spawnSync(process.execPath, ['-e', 'console.log(process.pid)'], { encoding: 'utf8' }).stdout.trim();
    const stale = 'a'.repeat(32);
    function install(name,pid,birth) {
      const dir = path.join(home,name+'.lock-v2');
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir,stale+'.json'),JSON.stringify({pid,host:os.hostname(),token:stale,birth,at:Date.now()-60000}));
    }
    install('z',Number(dead),null);
    st.withLock('z',()=>{
      assert.equal(st._releaseLock('z',stale),false);
      assert.equal(fs.readdirSync(path.join(home,'z.lock-v2')).length,1);
    });
    install('r',process.pid,'previous-instance');
    st.withLock('r',()=>{});
    // New locks are nonempty at publication. A crashed release can leave only an empty shell.
    fs.mkdirSync(path.join(home,'empty.lock-v2'));
    st.withLock('empty',()=>{});
    fs.mkdirSync(path.join(home,'old.lock'));
    assert.throws(()=>st.withLock('old',()=>{}),/legacy lock/);
    fs.mkdirSync(path.join(home,'bad.lock-v2'));
    fs.writeFileSync(path.join(home,'bad.lock-v2',stale+'.json'),'{');
    assert.throws(()=>st.withLock('bad',()=>{},{wait:50}),/could not acquire/);
    console.log('PASS: lock: live holder paused past the old threshold keeps it; crashed holder taken over at once; an old holder cannot release the new lock; reused pid taken over; incomplete legacy and corrupt ownership fail closed');
  } catch (e) { console.error(e); process.exitCode = 1; }
  finally { setTimeout(() => { try { fs.rmSync(home, { recursive: true, force: true }); } catch {} }, 300); }
})();
