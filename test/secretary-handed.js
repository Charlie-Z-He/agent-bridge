'use strict';
// Role mode: the registered secretary may record "handed" for items of the sessions it serves
// (notify_session and also) - its own step after passing a reminder on. Nobody else gets that, and the
// secretary still cannot change the liaison's expectations. Secretary from the expect settings, or
// from collaboration.secretary of the control policy. Isolated home; no route calls are needed.
const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
const assert = require('node:assert/strict');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-sec-handed-'));
const home = path.join(root, 'ab');
process.env.AGENT_BRIDGE_HOME = home; process.env.CODEX_HOME = path.join(root, 'codex'); process.env.CLAUDE_CONFIG_DIR = path.join(root, 'claude');
const LIA = 'aaaaaaaa-0000-4000-8000-00000000000a'; const LIA2 = 'aaaaaaaa-0000-4000-8000-00000000000b';
const SEC = 'cccccccc-0000-4000-8000-00000000000c'; const OTHER = 'dddddddd-0000-4000-8000-00000000000d';
const X = 'eeeeeeee-0000-4000-8000-00000000000e';   // a session the secretary does not serve
const TH = '00000000-0000-7000-8000-00000000dddd';
try {
  fs.mkdirSync(path.join(home, 'tasks'), { recursive: true });
  const { DatabaseSync } = require('node:sqlite');
  const policyFile = path.join(root, 'policy.json');
  const writePolicy = (collab) => {
    const bytes = Buffer.from(JSON.stringify({ bridge_tasks: path.join(home, 'tasks'), collaboration: collab }));
    fs.writeFileSync(policyFile, bytes);
    const db = new DatabaseSync(path.join(root, 'db'));
    db.exec('CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY,v TEXT NOT NULL)');
    db.prepare('INSERT OR REPLACE INTO meta VALUES(?,?)').run('policy', policyFile);
    db.prepare('INSERT OR REPLACE INTO meta VALUES(?,?)').run('digest', require('node:crypto').createHash('sha256').update(bytes).digest('hex'));
    db.close();
  };
  writePolicy({secretary:'claude:'+SEC,liaison:'claude:'+LIA});
  fs.writeFileSync(path.join(root, 'runtime.json'), JSON.stringify({ python: process.execPath, script: path.join(root, 'none.py'), db: path.join(root, 'db') }));
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ managedChannel: { config: path.join(root, 'runtime.json'), lines: [], rolesEnabled: true } }));
  const st = require('../src/store'); const ex = require('../src/expect');
  const msg = (to) => { const m = { id: `msg_${Math.random().toString(36).slice(2, 12)}`, ts: st.now(), from: 'codex', to: 'claude', to_session: to, body: '状态不一致提醒' }; st.appendMessage(m); return m.id; };
  const delivered = () => st.readJson(st.p('expect-receipts.json'), {});
  fs.writeFileSync(path.join(home, 'expectations.json'), JSON.stringify({ notify_session: LIA, also: [LIA2], secretary: SEC, threads: { [TH]: { thread: TH, state: 'working', set_by: LIA, set_at: st.now() } } }));

  // the secretary (expect settings): handed for the liaison's items, and for "also"
  const m1 = msg(LIA); assert.equal(ex.handed(m1, null, SEC).delivered, 'handed');
  const m2 = msg(LIA); assert.equal(ex.handed(m2, LIA2, SEC).to, LIA2);
  assert.ok(delivered()[m1] && delivered()[m2], 'recorded as delivered');
  // another service line: refused, nothing recorded
  const m3 = msg(LIA);
  assert.throws(() => ex.handed(m3, null, OTHER), /需要监测管理权限/); assert.ok(!delivered()[m3]);
  // the secretary, for a session it does not serve (or handing to one): refused
  const m4 = msg(X);
  assert.throws(() => ex.handed(m4, null, SEC), /需要监测管理权限/);
  assert.throws(() => ex.handed(m3, X, SEC), /需要监测管理权限/); assert.ok(!delivered()[m3] && !delivered()[m4]);
  // the secretary still cannot change or clear the liaison's expectations
  assert.throws(() => ex.set({ thread: TH, state: 'idle', by_session: SEC }), /需要监测管理权限/);
  assert.throws(() => ex.clear(TH, SEC), /需要监测管理权限/);
  assert.equal(ex.load().threads[TH].state, 'working');
  // the liaison itself, as before
  assert.equal(ex.handed(m3, null, LIA).delivered, 'handed');

  // secretary from the control policy only (no expect secretary)
  const e = JSON.parse(fs.readFileSync(path.join(home, 'expectations.json'), 'utf8')); e.secretary = null;
  fs.writeFileSync(path.join(home, 'expectations.json'), JSON.stringify(e));
  writePolicy({ secretary: `claude:${SEC}`, liaison: `claude:${LIA}` });
  const m5 = msg(LIA); assert.equal(ex.handed(m5, null, SEC).delivered, 'handed');
  const m6 = msg(LIA); assert.throws(() => ex.handed(m6, null, OTHER), /需要监测管理权限/);
  assert.throws(() => ex.set({ thread: TH, state: 'idle', by_session: SEC }), /需要监测管理权限/);
  e.secretary=OTHER; fs.writeFileSync(path.join(home,'expectations.json'),JSON.stringify(e));
  assert.throws(()=>ex.handed(msg(LIA),null,OTHER),/需要监测管理权限/);
  assert.throws(()=>ex.handed(msg(LIA),SEC,SEC),/需要监测管理权限/);
  console.log('PASS: role mode: the secretary records handed for the sessions it serves (expect secretary or collaboration.secretary); other lines refused; not for other sessions; still cannot change the liaison\'s expectations');
} catch (e) { console.error(e); process.exitCode = 1; }
finally { setTimeout(() => { try { fs.rmSync(root, { recursive: true, force: true }); } catch {} }, 200); }
