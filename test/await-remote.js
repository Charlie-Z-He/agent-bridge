'use strict';
// A question sent into a session on another machine with expect_reply: the task lives on that
// machine, the reply arrives here. The await is kept here (no local task), finds the reply by task
// id + sending host, shows it in the asker's hook, and reminds once when nothing comes back in time.
const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
const assert = require('node:assert/strict');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-await-remote-'));
process.env.AGENT_BRIDGE_HOME = home; process.env.CODEX_HOME = path.join(home, 'codex'); process.env.CLAUDE_CONFIG_DIR = path.join(home, 'claude');
try {
  const st = require('../src/store'); const ex = require('../src/expect');
  const S = 'sess-asker'; const TH = 'remote-thread-1'; const T = 'task_remote1';
  const rec = ex.awaitReply({ task_id: T, thread: TH, asked_by: S, question: 'remote question', remote: { host: 'PC2', to: 'claude' } });
  assert.deepEqual(rec.remote, { host: 'pc2', to: 'claude' });
  let rows = ex.refreshAwaits();
  assert.equal(rows.length, 1); assert.ok(!rows[0].invalid, 'no local task is not "task missing"');
  assert.match(rows[0].queue_state, /跨机等待/);
  assert.equal(ex.awaitFindings().length, 0, 'nothing to remind yet');
  // nothing after the time limit: one reminder
  const late = Date.now() + 31 * 60e3;
  const f = ex.awaitFindings(late);
  assert.equal(f.length, 1); assert.equal(f[0].code, 'no_reply'); assert.ok(f[0].due);
  // a message with the same task id from another host, or to another session, is not the reply
  const add = (m) => fs.appendFileSync(st.p('messages.jsonl'), JSON.stringify({ ts: new Date().toISOString(), from: 'claude', to: 'claude', ...m }) + '\n');
  add({ id: 'msg_wronghost', body: 'not it', task_id: T, from_session: TH, to_session: S, from_host: 'pc9' });
  add({ id: 'msg_wrongsess', body: 'not it either', task_id: T, from_session: TH, to_session: 'someone-else', from_host: 'pc2' });
  assert.equal(ex.refreshAwaits()[0].reply, null);
  // the real reply
  add({ id: 'msg_real', body: 'the remote answer', task_id: T, from_session: TH, to_session: S, from_host: 'pc2' });
  rows = ex.refreshAwaits();
  assert.equal(rows[0].reply.msg_id, 'msg_real'); assert.equal(rows[0].queue_state, '已答');
  assert.equal(ex.awaitFindings(Date.now() + 2 * 60e3)[0].code, 'undelivered');
  assert.match(ex.hookText(S), /the remote answer/, 'the asker\'s hook shows it');
  assert.equal(ex.awaitFindings(late).length, 0, 'shown in the hook = delivered: no more reminders');
  // an older process marked it "task missing": the next refresh clears that
  { const f2 = path.join(home, 'expect-awaits.json'); const a2 = JSON.parse(fs.readFileSync(f2, 'utf8')); a2[0].invalid = 'task missing'; fs.writeFileSync(f2, JSON.stringify(a2)); }
  assert.ok(!ex.refreshAwaits()[0].invalid, 'a stale "task missing" mark is cleared');
  // a local await still needs its task
  assert.throws(() => ex.awaitReply({ task_id: 'task_nope', thread: TH, asked_by: S, question: 'x' }));
  console.log('PASS: a cross-machine question keeps a local await: reply matched by task + host, shown in the hook, one reminder when nothing comes back');
} catch (e) { console.error(e); process.exitCode = 1; }
finally { setTimeout(() => { try { fs.rmSync(home, { recursive: true, force: true }); } catch {} }, 200); }
