'use strict';
// A follow-up sent after the first answer (also from another machine) is shown in the asker's prompt
// hook once, and reminded to the secretary once when it stays unseen; handed / shown ones are not.
const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
const assert = require('node:assert/strict');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-followup-'));
process.env.AGENT_BRIDGE_HOME = home; process.env.CODEX_HOME = path.join(home, 'codex'); process.env.CLAUDE_CONFIG_DIR = path.join(home, 'claude');
try {
  const st = require('../src/store'); const ex = require('../src/expect');
  const ME = 'sess-liaison'; const SEC = 'sess-secretary';
  // liaison + secretary settings, as `agent-bridge expect notify/secretary` would leave them
  const f = path.join(home, 'expectations.json');
  const d = fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : { threads: {} };
  d.notify_session = ME; d.secretary = SEC; fs.writeFileSync(f, JSON.stringify(d));
  const add = (m) => fs.appendFileSync(st.p('messages.jsonl'), JSON.stringify({ ts: new Date().toISOString(), from: 'claude', to: 'claude', ...m }) + '\n');
  const body = (s) => `💬 claude sent a follow-up in its session remote-1 (live in the app):\n\n${s}`;
  add({ id: 'msg_fu1', body: body('garage doors done, head 146afc5'), to_session: ME, reply_relay: true, from_host: 'pc183', task_id: 'task_a', thread: 'task_a' });
  add({ id: 'msg_fu_other', body: body('for someone else'), to_session: 'sess-other', reply_relay: true, task_id: 'task_b' });
  add({ id: 'msg_plain', body: '💬 claude replied in its session remote-1 (live in the app):\n\nfirst answer', to_session: ME, reply_relay: true, task_id: 'task_a' });
  add({ id: 'msg_fu_old', ts: new Date(Date.now() - 3 * 864e5).toISOString(), body: body('old'), to_session: ME, reply_relay: true, task_id: 'task_c' });

  // not yet due for the secretary (just arrived)
  assert.deepEqual(ex.remindAwaits(), []);
  // due after the delivery grace: one reminder to the secretary, once
  const later = Date.now() + 11 * 60e3;
  assert.deepEqual(ex.remindAwaits(later), ['msg_fu1']);
  const notices = st.allMessages().filter((m) => m.thread === 'expect-remind');
  assert.ok(notices.some((m) => m.to_session === SEC && /追加消息 msg_fu1/.test(m.body) && /来自 pc183/.test(m.body)));
  assert.deepEqual(ex.remindAwaits(later + 60e3), [], 'reminded once only');

  // the hook shows it (only mine, only recent, only follow-ups) and that delivers it
  const t = ex.hookText(ME);
  assert.match(t, /追加消息 msg_fu1/); assert.match(t, /146afc5/);
  assert.doesNotMatch(t, /msg_fu_other|msg_plain|msg_fu_old/);
  assert.equal(ex.hookText(ME), '', 'shown once');
  // a handed follow-up is not shown
  add({ id: 'msg_fu2', body: body('second follow-up'), to_session: ME, reply_relay: true, task_id: 'task_a' });
  ex.noteDelivered(['msg_fu2'], { how: 'handed', by: ME, to: ME });
  assert.equal(ex.hookText(ME), '');
  console.log('PASS: follow-ups after the first answer reach the asker: shown once in the hook, reminded once to the secretary, not when handed');
} catch (e) { console.error(e); process.exitCode = 1; }
