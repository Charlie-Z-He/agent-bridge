'use strict';
// A withdrawn (cancelled) question stays in the history only: no no_reply reminder when its thread
// stops, no "undelivered" reminder for an answer cached earlier, neither through check/remind nor the
// prompt hook. Other awaits on the same thread are still judged one by one (by task_id).
const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
const assert = require('node:assert/strict');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-await-cancelled-'));
process.env.AGENT_BRIDGE_HOME = home; process.env.CODEX_HOME = path.join(home, 'codex'); process.env.CLAUDE_CONFIG_DIR = path.join(home, 'claude');
try {
  const st = require('../src/store'); const ex = require('../src/expect');
  const S = 'sess-asker'; const TH = '00000000-0000-7000-8000-00000000bbbb';
  // a Codex thread that stopped an hour ago
  const sdir = path.join(home, 'codex', 'sessions', '2026', '01', '01'); fs.mkdirSync(sdir, { recursive: true });
  const tf = path.join(sdir, `rollout-2026-01-01T00-00-00-${TH}.jsonl`);
  const old = new Date(Date.now() - 3600e3);
  fs.writeFileSync(tf, JSON.stringify({ timestamp: old.toISOString(), type: 'session_meta', payload: { id: TH, cwd: home, originator: 'Codex Desktop' } }) + '\n');
  fs.utimesSync(tf, old, old);
  const ask = (title, status) => { const t = st.createTask({ from: 'claude', to: 'codex', title, details: title, mode: 'session', from_session: S }); st.updateTask(t.id, (x) => { x.session = { id: TH, delivery: 'queue' }; x.status = status; }); return t.id; };
  const A = ask('withdrawn, never answered', 'cancelled');
  const B = ask('withdrawn after an answer came', 'cancelled');
  const C = ask('answered nothing, finished', 'done');          // counter-example: still reminded
  const D = ask('answer waiting, not cancelled', 'done');       // counter-example: still reminded
  const ans = (task, body) => st.sendMessage({ from: 'codex', from_session: TH, to: 'claude', to_session: S, task_id: task, thread: task, body });
  ans(B, 'old answer to B'); ans(D, 'answer to D');
  const at = new Date(Date.now() - 3000e3).toISOString();
  fs.writeFileSync(path.join(home, 'expect-awaits.json'), JSON.stringify([A, B, C, D].map((id) => ({ task_id: id, thread: TH, asked_by: S, asked_at: at, question: id, reply: null, delivered: null, reminded: {} }))));
  // B's answer is cached as the await's reply (it came before the withdrawal)
  const rows = ex.refreshAwaits();
  assert.ok(rows.find((x) => x.task_id === B).reply, 'B has its cached answer');
  assert.equal(rows.find((x) => x.task_id === A).queue_state, '已撤回', 'history keeps the withdrawal');
  // age the cached answers past every grace period
  const a2 = JSON.parse(fs.readFileSync(path.join(home, 'expect-awaits.json'), 'utf8'));
  for (const x of a2) if (x.reply) x.reply.at = at;
  fs.writeFileSync(path.join(home, 'expect-awaits.json'), JSON.stringify(a2));
  const f = ex.awaitFindings();
  const by = (id) => f.filter((x) => x.task_id === id).map((x) => x.code);
  assert.deepEqual(by(A), [], 'cancelled, thread stopped: no no_reply');
  assert.deepEqual(by(B), [], 'cancelled with a cached answer: no undelivered');
  assert.deepEqual(by(C), ['no_reply'], 'counter-example: a finished question without an answer still gets no_reply');
  assert.deepEqual(by(D), ['undelivered'], 'counter-example: an undelivered answer to a live question still reminds');
  // check / remind: only C and D
  ex.remindAwaits();
  const marked = JSON.parse(fs.readFileSync(path.join(home, 'expect-awaits.json'), 'utf8')).filter((x) => Object.keys(x.reminded || {}).length).map((x) => x.task_id).sort();
  assert.deepEqual(marked, [C, D].sort());
  const notes = st.allMessages().filter((m) => m.thread === 'expect-remind').map((m) => m.body).join('\n');
  assert.ok(!notes.includes(A) && !notes.includes(B), 'no reminder text names A or B');
  // the prompt hook does not bring A or B up either
  const hook = ex.hookText(S) || '';
  assert.ok(!hook.includes(A) && !hook.includes(B) && !hook.includes('old answer to B'), hook);
  // still in the history
  assert.equal(JSON.parse(fs.readFileSync(path.join(home, 'expect-awaits.json'), 'utf8')).filter((x) => x.task_id === A || x.task_id === B).length, 2);
  console.log('PASS: cancelled awaits: history only (no no_reply, no reminder for a cached answer, not in check/remind/hook); other awaits on the same thread still reminded per task_id');
} catch (e) { console.error(e); process.exitCode = 1; }
finally { setTimeout(() => { try { fs.rmSync(home, { recursive: true, force: true }); } catch {} }, 200); }
