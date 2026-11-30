'use strict';
// An await (or an automatic expectation) whose task file is gone must not make every other await
// silent: it is marked and skipped, the rest still refresh, remind and show in the hook.
const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
const assert = require('node:assert/strict');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-await-missing-'));
process.env.AGENT_BRIDGE_HOME = home; process.env.CODEX_HOME = path.join(home, 'codex'); process.env.CLAUDE_CONFIG_DIR = path.join(home, 'claude');
try {
  const st = require('../src/store'); const ex = require('../src/expect');
  const S = 'sess-asker'; const TH = '00000000-0000-7000-8000-00000000aaaa';
  const t = st.createTask({ from: 'claude', to: 'codex', title: 'q', details: 'question', mode: 'session', from_session: S });
  st.updateTask(t.id, (x) => { x.session = { id: TH, delivery: 'queue' }; x.status = 'done'; });
  st.sendMessage({ from: 'codex', from_session: TH, to: 'claude', to_session: S, task_id: t.id, thread: t.id, body: 'the answer' });
  fs.writeFileSync(path.join(home, 'expect-awaits.json'), JSON.stringify([
    { task_id: 'task_gone1', thread: TH, asked_by: S, asked_at: new Date().toISOString(), question: 'lost', reply: {msg_id:'msg_old',at:new Date(0).toISOString(),preview:'stale'}, delivered: null, reminded: {} },
    { task_id: t.id, thread: TH, asked_by: S, asked_at: new Date(Date.now() - 1000).toISOString(), question: 'real', reply: null, delivered: null, reminded: {} },
  ]));
  const rows = ex.refreshAwaits();
  assert.equal(rows.find((x) => x.task_id === 'task_gone1').invalid, 'task missing');
  assert.equal(rows.find((x) => x.task_id === t.id).reply.msg_id.startsWith('msg_'), true, 'the other await still finds its reply');
  assert.match(ex.hookText(S), /the answer/, 'the hook still shows it');
  assert.ok(!ex.awaitFindings().some((f) => f.task_id === 'task_gone1'), 'no reminder about the broken one');
  // an automatic expectation listing a task that is gone does not block the next one
  fs.writeFileSync(path.join(home, 'expectations.json'), JSON.stringify({ notify_session: S, also: [], secretary: null, threads: { [TH]: { thread: TH, state: 'working', set_by: S, set_at: new Date().toISOString(), auto: true, auto_tasks: { task_gone2: 'x' } } } }));
  const t2 = st.createTask({ from: 'claude', to: 'codex', title: 'q2', details: 'q2', mode: 'session', from_session: S });
  st.updateTask(t2.id, (x) => { x.status = 'open'; });
  const e = ex.set({ thread: TH, state: 'working', note: 'next', by_session: S, auto: true, task_id: t2.id });
  assert.deepEqual(Object.keys(e.auto_tasks), [t2.id]);
  console.log('PASS: an await or automatic expectation whose task is gone is skipped; the others keep working (refresh, hook, reminders, set)');
} catch (e) { console.error(e); process.exitCode = 1; }
finally { setTimeout(() => { try { fs.rmSync(home, { recursive: true, force: true }); } catch {} }, 200); }
