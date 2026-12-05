'use strict';
// Per-turn model ledger (src/models.js): one append-only record per finished turn of each watched
// Codex line (roles from the control policy + modelPolicy.lines), verdict against the floor, one alert
// per below-floor / unknown turn to the liaison and the secretary, exemptions, turns before "since"
// recorded without alerts, headless resumes linked to their bridge task by time. Isolated home and
// CODEX_HOME; the control policy is stubbed in-process.
const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
const assert = require('node:assert/strict'); const { spawnSync } = require('node:child_process');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-model-ledger-'));
const home = path.join(root, 'ab'); const codex = path.join(root, 'codex');
fs.mkdirSync(path.join(home, 'tasks'), { recursive: true });
process.env.AGENT_BRIDGE_HOME = home; process.env.CODEX_HOME = codex; process.env.CLAUDE_CONFIG_DIR = path.join(root, 'claude');
const W = '01a2e000-0000-7000-8000-00000000000a';   // worker
const S = '01a2e000-0000-7000-8000-00000000000b';   // service (Luna allowed)
const M = '01a2e000-0000-7000-8000-00000000000c';   // main (hub): exempt window
const X = '01a2e000-0000-7000-8000-00000000000d';   // extra line from modelPolicy.lines
const N = '01a2e000-0000-7000-8000-00000000000e';   // line added later, only in specs / openings (no role)
const LIA = 'aaaaaaaa-0000-4000-8000-000000000001'; const SEC = 'aaaaaaaa-0000-4000-8000-000000000002';
const sdir = path.join(codex, 'sessions', '2026', '12', '03'); fs.mkdirSync(sdir, { recursive: true });
const file = (id) => path.join(sdir, `rollout-2026-12-03T00-00-00-${id}.jsonl`);
const L = (o) => JSON.stringify(o) + '\n';
let n = 0;
const turn = (at, model, effort, trigger, { text = 'hi', end = 'task_complete', ctxModel = true } = {}) => {
  const id = `turn-${++n}`; const t = new Date(at).toISOString();
  return L({ timestamp: t, type: 'event_msg', payload: { type: 'task_started', turn_id: id, turn_attribution: { turn_id: id, turn_trigger: trigger } } }) +
    (ctxModel ? L({ timestamp: t, type: 'turn_context', payload: { turn_id: id, model, effort } })
      : L({ timestamp: t, type: 'turn_context', payload: { turn_id: id, collaboration_mode: { settings: { model, reasoning_effort: effort } } } })) +
    L({ timestamp: t, type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] } }) +
    (end ? L({ timestamp: new Date(Date.parse(at) + 60000).toISOString(), type: 'event_msg', payload: { type: end } }) : '');
};
const meta = (id) => L({ type: 'session_meta', payload: { id, cwd: root, originator: 'Codex Desktop' } });
const old = '2026-12-01T10:00:00Z';                  // before "since": recorded, no alert
const now = Date.now(); const ago = (m) => new Date(now - m * 60000).toISOString();
fs.writeFileSync(file(W), meta(W) +
  turn(old, 'gpt-6-luna', 'high', 'queue') +                                     // #1 old below: no alert
  turn(ago(50), 'gpt-6.2-sol', 'high', 'queue', { text: '[agent-bridge:task_aaa111] do it' }) + // #2 ok, task by marker
  turn(ago(40), 'gpt-6-luna', 'xhigh', 'exec') +                                 // #3 below, headless, task by time
  turn(ago(30), 'gpt-6.2-astra', 'medium', 'composer') +                         // #4 ok (higher model)
  turn(ago(25), 'gpt-6.2-sol', 'medium', 'queue', { ctxModel: false }) +         // #5 below (effort), collaboration_mode
  turn(ago(20), 'mystery-1', 'high', 'queue', { end: null }) +                   // #6 unknown, never ended…
  turn(ago(15), 'openai-apikey/gpt-6.2-sol', 'xhigh', 'queue'));                 // #7 ok (provider prefix); #6 → unfinished
fs.writeFileSync(file(S), meta(S) + turn(ago(10), 'gpt-6-luna', 'xhigh', 'queue'));
fs.writeFileSync(file(M), meta(M) + turn(ago(35), 'gpt-6-luna', 'xhigh', 'exec') + turn(ago(5), 'gpt-6-luna', 'xhigh', 'exec'));
fs.writeFileSync(file(X), meta(X) + turn(ago(8), 'gpt-6.2-sol', 'low', 'queue', { end: null }));   // running, below: alerted, recorded as running
// bridge tasks: one whose worker started 3s before turn #3 (headless resume), one a controlled job
fs.writeFileSync(path.join(home, 'tasks', 'task_bbb222.json'), JSON.stringify({ id: 'task_bbb222', mode: 'session', to: 'codex', session: { id: W }, created: ago(41), dispatch: { started: new Date(Date.parse(ago(40)) - 3000).toISOString() }, controlled: { id: 'job-7' } }));
fs.writeFileSync(path.join(home, 'tasks', 'task_ccc333.json'), JSON.stringify({ id: 'task_ccc333', mode: 'session', to: 'codex', session: { id: W }, created: ago(90), dispatch: { started: ago(90) } }));
fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ modelPolicy: {
  since: '2026-12-02T00:00:00Z', lines: [`codex:${X}`],
  exempt: [{ line: `codex:${M}`, from: ago(36), to: ago(34), reason: 'main thread, reviewed separately' }],
} }));

try {
  const c = require('../src/controlled');
  c.runtime = () => ({ db: 'stub' });
  const policyNow = { roles: { [`codex:${W}`]: 'worker', [`codex:${S}`]: 'service', [`codex:${M}`]: 'hub', [`claude:${LIA}`]: 'hub' }, specs: {} };
  c.readDbFor = (_db, fn) => fn(null, policyNow);   // read on every scan
  c.collaboration = () => ({ liaison: `claude:${LIA}`, secretary: `claude:${SEC}` });
  const m = require('../src/models'); const st = require('../src/store');

  // floor logic
  const p = m.policy(); const j = (mo, e, s = false) => m.judge(mo, e, p, s);
  assert.equal(j('gpt-6.2-sol', 'high'), 'ok'); assert.equal(j('gpt-6.2-sol', 'xhigh'), 'ok'); assert.equal(j('gpt-6.2-astra', 'low'), 'ok');
  assert.equal(j('gpt-6.2-sol', 'medium'), 'below'); assert.equal(j('gpt-6-luna', 'xhigh'), 'below'); assert.equal(j('gpt-6.1-sol', 'ultra'), 'below');
  assert.equal(j('mystery', 'high'), 'unknown'); assert.equal(j('gpt-6.2-sol', 'weird'), 'unknown'); assert.equal(j('gpt-6-luna', 'low', true), 'ok');
  console.log('✔ floor: higher model passes, same model needs the effort, lower fails, unknown flagged, service lines pass');

  const recs = m.tick();
  const by = (id) => recs.filter((r) => r.thread === id);
  const w = by(W);
  assert.deepEqual(w.map((r) => r.verdict), ['below', 'ok', 'below', 'ok', 'below', 'unknown', 'ok']);
  assert.deepEqual(w.map((r) => r.trigger), ['queue', 'queue', 'resume', 'user', 'queue', 'queue', 'queue']);
  assert.equal(w[1].task, 'task_aaa111'); assert.equal(w[2].task, 'task_bbb222'); assert.equal(w[2].job, 'job-7');
  assert.equal(w[4].model, 'gpt-6.2-sol'); assert.equal(w[4].effort, 'medium');
  assert.equal(w[5].outcome, 'unfinished'); assert.equal(w[6].model, 'openai-apikey/gpt-6.2-sol');
  assert.ok(w.every((r) => r.role === 'worker' && r.service === false && r.line === `codex:${W}`));
  assert.deepEqual(by(S).map((r) => [r.role, r.service, r.verdict]), [['service', true, 'ok']]);
  assert.deepEqual(by(M).map((r) => r.verdict), ['exempt', 'below']);
  assert.equal(by(M)[0].exempt, 'main thread, reviewed separately');
  assert.deepEqual(by(X), [], 'tick returns finished turns only');
  assert.deepEqual(m.query({ thread: X }).map((r) => [r.outcome, r.ended, r.verdict]), [['running', null, 'below']], 'a running turn is recorded when first seen');
  console.log('✔ ledger: one record per finished turn, verdict, trigger, task by marker or by time, job, unfinished turns, service and hub lines, exemption');

  // alerts: below/unknown after "since", to liaison and secretary, once each; running turns too; not exempt/old
  const alerts = () => st.allMessages().filter((x) => x.thread === 'model-audit');
  const a1 = alerts();
  assert.deepEqual([...new Set(a1.map((x) => x.to_session))].sort(), [LIA, SEC].sort());
  const bodies = [...new Set(a1.map((x) => x.body))];
  assert.equal(bodies.length, 5, bodies.join('\n---\n'));   // W #3, #5, #6; M second; X running
  assert.ok(bodies.some((b) => b.includes('gpt-6-luna xhigh') && b.includes('task_bbb222') && b.includes('job-7') && b.includes('resume')));
  assert.ok(bodies.some((b) => b.includes('mystery-1') && b.includes('不在档位表里')));
  assert.ok(bodies.some((b) => b.includes(`codex:${X}`) && b.includes('仍在进行')));
  assert.ok(!bodies.some((b) => b.includes(old.slice(0, 10))), 'no alert for turns before since');
  assert.ok(a1.every((x) => x.from === 'codex' && x.to === 'claude'));   // (the notice mark itself is only written in role mode)

  // incremental: nothing new, no repeated alerts; the running turn is recorded once it ends, not re-alerted
  assert.deepEqual(m.tick(), []); assert.equal(alerts().length, a1.length);
  fs.appendFileSync(file(X), L({ timestamp: new Date().toISOString(), type: 'event_msg', payload: { type: 'task_complete' } }));
  fs.appendFileSync(file(W), turn(ago(1), 'gpt-6.2-sol', 'high', 'queue'));
  const r2 = m.tick();
  assert.deepEqual(r2.map((r) => [r.thread, r.verdict, r.outcome]), [[W, 'ok', 'complete'], [X, 'below', 'complete']]);
  assert.equal(alerts().length, a1.length, 'no second alert for the same turn');
  // a rolled-over transcript (new file for the same thread) is read from its start
  const rolled = path.join(sdir, `rollout-2026-12-03T09-00-00-${S}.jsonl`);
  fs.writeFileSync(rolled, meta(S) + turn(ago(0.5), 'gpt-6.2-sol', 'high', 'queue'));
  const fut = new Date(Date.now() + 1000); fs.utimesSync(rolled, fut, fut);
  assert.deepEqual(m.tick().map((r) => [r.thread, r.model]), [[S, 'gpt-6.2-sol']]);
  console.log('✔ alerts: liaison + secretary, once per turn (running turns too), none for exempt or old turns; incremental scans, rolled-over transcripts');

  // a line added to the policy later (specs only, no role): picked up on the next scan as a worker;
  // its turn started long ago and is still running below the floor: recorded and alerted
  fs.writeFileSync(file(N), meta(N) + turn('2026-12-01T09:00:00Z', 'gpt-6-luna', 'high', 'queue', { end: null }));
  policyNow.specs[`codex:${N}`] = ['spec'];
  assert.deepEqual(m.tick(), []);
  assert.deepEqual(m.query({ thread: N }).map((r) => [r.role, r.outcome, r.verdict]), [['worker', 'running', 'below']]);
  assert.ok(alerts().some((x) => x.body.includes(`codex:${N}`) && x.body.includes('仍在进行')), 'started before since, still running: alerted');
  fs.appendFileSync(file(N), L({ timestamp: new Date().toISOString(), type: 'event_msg', payload: { type: 'task_complete' } }));
  assert.deepEqual(m.tick().map((r) => [r.thread, r.outcome]), [[N, 'complete']]);
  policyNow.specs = {};
  console.log('✔ lines read from the bound policy on every scan (specs/openings lines as workers); running turns recorded, then again when finished; a turn running across "since" alerted');

  // query + CLI
  assert.equal(m.query({ thread: W.toUpperCase() }).length, 8);
  assert.equal(m.query({ thread: W.slice(0, 13) }).length, 14, 'a prefix matches every thread that starts with it (W 8, S 2, M 2, X 1, N 1)');
  assert.deepEqual(m.query({ thread: `codex:${W}`, below: true }).map((r) => r.verdict), ['below', 'below', 'below', 'unknown']);
  assert.equal(m.query({ thread: W, below: true, since: '2026-12-02' }).length, 3);
  const ledger = fs.readFileSync(path.join(home, 'model-ledger.jsonl'), 'utf8').trim().split('\n');
  assert.equal(ledger.length, 16);   // W 7 + S 1 + M 2 + X running; W 1 + X finished; S 1 (rolled over); N running + N finished
  assert.deepEqual(m.query({ thread: X }).map((r) => r.outcome), ['complete'], 'queries show the latest record of a turn');
  const o = spawnSync(process.execPath, [path.join(__dirname, '..', 'bin', 'agent-bridge.js'), 'models', W, '--below', '--json'], { env: process.env, encoding: 'utf8' });
  assert.equal(o.status, 0, o.stderr); assert.equal(JSON.parse(o.stdout).length, 4);
  const o2 = spawnSync(process.execPath, [path.join(__dirname, '..', 'bin', 'agent-bridge.js'), 'models', M], { env: process.env, encoding: 'utf8' });
  assert.match(o2.stdout, /floor for work lines: gpt-6\.2-sol high/); assert.match(o2.stdout, /exempt \(main thread, reviewed separately\)/);
  console.log('✔ query by thread / prefix / line, --below, --since; CLI (text and --json)');
  console.log('\nMODEL LEDGER OK');
} catch (e) { console.error(e); process.exitCode = 1; }
finally { setTimeout(() => { try { fs.rmSync(root, { recursive: true, force: true }); } catch {} }, 300); }
