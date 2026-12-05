'use strict';
// Model-floor redo (src/remedy.js via models.remedyAll): a below-floor turn of a work line whose
// controlled report was filed in the turn → control model-void, the line's own task branch back to its
// HEAD before the turn (backup ref, format-patch, uncommitted diff, untracked files archived), the
// original job queued again with the fixed preface and woken; the redo turn is linked back. Everything
// that is not safe is left alone and reported. Real git repository in a temp dir; control, codex queue
// and the wake link are stubbed; isolated AGENT_BRIDGE_HOME / CODEX_HOME.
const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
const assert = require('node:assert/strict'); const { spawnSync, execFileSync } = require('node:child_process');
const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-model-remedy-')));
const home = path.join(root, 'ab'); const codex = path.join(root, 'codex');
fs.mkdirSync(path.join(home, 'tasks'), { recursive: true }); fs.mkdirSync(codex);
process.env.AGENT_BRIDGE_HOME = home; process.env.CODEX_HOME = codex; process.env.CLAUDE_CONFIG_DIR = path.join(root, 'claude');
const W = '01a2d000-0000-7000-8000-00000000000a'; const LINE = `codex:${W}`;
const OTHER = '01a2d000-0000-7000-8000-00000000000b';
const LIA = 'aaaaaaaa-0000-4000-8000-000000000001';
const now = Date.now(); const at = (min) => new Date(now + min * 60000);
const iso = (d) => d.toISOString();
const unix = (d) => `${Math.floor(d.getTime() / 1000)} +0000`;

// --- a repository with the line's own worktree on its task branch
const repo = path.join(root, 'repo'); const wt = path.join(root, 'wt-line');
const g = (cwd, args, date) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@x', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@x', ...(date ? { GIT_COMMITTER_DATE: unix(date), GIT_AUTHOR_DATE: unix(date) } : {}) } }).trim();
fs.mkdirSync(repo); g(repo, ['init', '-q', '-b', 'main']);
fs.writeFileSync(path.join(repo, 'a.txt'), 'base\n'); g(repo, ['add', '.']); g(repo, ['commit', '-qm', 'base'], at(-60));
g(repo, ['worktree', 'add', '-q', '-b', 'task/t1', wt], at(-50));
const commit = (file, text, msg, d) => { fs.writeFileSync(path.join(wt, file), text); g(wt, ['add', file], d); g(wt, ['commit', '-qm', msg], d); return g(wt, ['rev-parse', 'HEAD']); };
const A = commit('a.txt', 'before turn\n', 'A before the turn', at(-40));
// the low turn: from -30 to -10 minutes; two commits, then uncommitted work and a new file
const turnStart = at(-30); const turnEnd = at(-10);
const B = commit('b.txt', 'low model work\n', 'B in the low turn', at(-25));
const C = commit('a.txt', 'low model edit\n', 'C in the low turn', at(-20));
fs.writeFileSync(path.join(wt, 'b.txt'), 'uncommitted low work\n');
fs.writeFileSync(path.join(wt, 'new.txt'), 'new in turn\n');
const old = path.join(wt, 'old-untracked.txt'); fs.writeFileSync(old, 'kept\n'); fs.utimesSync(old, at(-45), at(-45));

// --- the thread: app thread, app setting meets the floor; rollout with the low turn (cwd = worktree)
const sdir = path.join(codex, 'sessions', '2026', '12', '03'); fs.mkdirSync(sdir, { recursive: true });
const rollout = path.join(sdir, `rollout-2026-12-03T00-00-00-${W}.jsonl`);
const L = (o) => JSON.stringify(o) + '\n';
const turn = (id, s, e, model, effort, text, trigger = 'queue') =>
  L({ timestamp: iso(s), type: 'event_msg', payload: { type: 'task_started', turn_id: id, turn_attribution: { turn_id: id, turn_trigger: trigger } } }) +
  L({ timestamp: iso(s), type: 'turn_context', payload: { turn_id: id, cwd: wt, model, effort } }) +
  L({ timestamp: iso(s), type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] } }) +
  L({ timestamp: iso(e), type: 'event_msg', payload: { type: 'task_complete' } });
fs.writeFileSync(rollout, L({ type: 'session_meta', payload: { id: W, cwd: wt, originator: 'Codex Desktop' } }) +
  turn('turn-low', turnStart, turnEnd, 'gpt-6-luna', 'xhigh', '[agent-bridge:task_low1] [受控文件派工 job-1] ...'));
fs.utimesSync(rollout, at(-9), at(-9));
const { DatabaseSync } = require('node:sqlite');
const sdb = new DatabaseSync(path.join(codex, 'state_5.sqlite'));
sdb.exec('CREATE TABLE threads(id TEXT PRIMARY KEY, originator TEXT, thread_section_id TEXT, is_pinned INTEGER, model TEXT, reasoning_effort TEXT)');
sdb.exec('CREATE TABLE thread_read_receipts(thread_id TEXT PRIMARY KEY)');
sdb.prepare('INSERT INTO threads VALUES(?,?,?,?,?,?)').run(W, 'Codex Desktop', null, 0, 'gpt-6.2-sol', 'high'); sdb.close();
fs.writeFileSync(path.join(home, 'tasks', 'task_low1.json'), JSON.stringify({ id: 'task_low1', mode: 'session', to: 'codex', session: { id: W }, created: iso(at(-31)), controlled: { id: 'job-1' } }));
fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ codex: { bin: process.execPath }, modelPolicy: { since: iso(at(-120)) } }));
// the fake `codex queue`: node runs ./queue from the working directory (argv: queue --thread id --message text)
const queued = path.join(root, 'queued.jsonl');
fs.writeFileSync(path.join(root, 'queue'), `require('fs').appendFileSync(${JSON.stringify(queued)}, JSON.stringify(process.argv.slice(2))+'\\n');`);
process.chdir(root);

// --- control stub: policy repos, reports in the turn, model-void
const control = { repos: { [LINE]: wt, 'codex:someone-else': repo }, reports: [{ id: 'job-1-r1', job: 'job-1', at: iso(at(-12)), body: JSON.stringify({ commit: C }) }], processed: [], calls: [] };
const c = require('../src/controlled');
c.runtime = () => ({ db: 'stub', python: 'x', script: 'x' });
c.rolesOn = () => false;
c.collaboration = () => ({ liaison: `claude:${LIA}` });
c.readDbFor = (_db, fn) => fn({ prepare: (sql) => ({
  all: () => (/FROM reports JOIN jobs/.test(sql) ? control.reports : /FROM report_processing/.test(sql) ? control.processed.map((id) => ({ id })) : control.reports.map((r) => ({ id: r.id, body: r.body }))),
}) }, { roles: { [LINE]: 'worker' }, repos: control.repos });
c.call = (_rt, action, packet, args = []) => {
  control.calls.push({ action, packet, args });
  if (args.includes('link')) return { turn_id: packet.turn_id, redo_turn: packet.redo_turn_id };
  return { voided: control.reports.map((r) => r.id), jobs: ['job-1'], redo: [{ job: 'job-1', text: '[受控文件派工 job-1]\n这是一条按已核用户授权转交的工作单。请用固定文件回报。\n{"id":"job-1"}' }] };
};
const w = require('../src/codexwake'); const woken = []; w._open = async (u) => { woken.push(u); };
const m = require('../src/models'); const st = require('../src/store'); const rem = require('../src/remedy');
const alerts = () => st.allMessages().filter((x) => x.thread === 'model-audit').map((x) => x.body);
const head = () => g(wt, ['rev-parse', 'HEAD']);
const ledger = () => fs.readFileSync(path.join(home, 'model-ledger.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));

(async () => {
  try {
    const recs = m.tick();
    assert.deepEqual(recs.map((r) => [r.turn_id, r.verdict, r.job, r.cwd]), [['turn-low', 'below', 'job-1', wt]]);
    const rec = recs[0];

    // dry run: says everything, changes nothing
    const p = rem.plan(rec, { drill: true });
    assert.deepEqual(p.blocked, []);
    assert.deepEqual(p.steps.map((s) => s.step), ['void', 'rollback', 'redo']);
    assert.deepEqual(p.steps[0].reports, ['job-1-r1']);
    assert.equal(p.steps[1].from, C); assert.equal(p.steps[1].to, A); assert.deepEqual(p.steps[1].commits, [B, C]);
    assert.equal(p.steps[1].uncommitted, true); assert.deepEqual(p.steps[1].untracked, ['new.txt']);
    assert.match(p.steps[2].preface, /\[model-redo:turn-low\]/); assert.match(p.steps[2].preface, /job-1-r2/); assert.match(p.steps[2].preface, /dispatch_id 仍为 job-1/);
    assert.equal(head(), C); assert.equal(control.calls.length, 0); assert.ok(!fs.existsSync(queued));
    const o = spawnSync(process.execPath, [path.join(__dirname, '..', 'bin', 'agent-bridge.js'), 'models', 'plan', 'turn-low'], { env: process.env, encoding: 'utf8', cwd: root });
    assert.equal(o.status, 0, o.stderr); assert.equal(JSON.parse(o.stdout)[0].dry_run, true);
    console.log('✔ dry run: void job-1-r1, roll task/t1 back C→A (2 commits, uncommitted diff, new.txt), queue job-1 again — nothing changed');

    // the real thing
    const out = await m.remedyAll(recs);
    assert.equal(out.length, 1); assert.equal(out[0].error, null, JSON.stringify(out[0]));
    assert.deepEqual(control.calls.map((x) => x.action), ['model-void']);
    assert.deepEqual(control.calls[0].packet, { line: LINE, turn_id: 'turn-low', rollout });
    assert.equal(head(), A, 'branch back at the HEAD before the turn');
    assert.equal(g(repo, ['rev-parse', 'refs/agent-bridge/rollback/turn-low']), C, 'old HEAD kept');
    assert.equal(g(repo, ['rev-parse', 'main']), g(repo, ['rev-list', '--max-parents=0', 'main']), 'main untouched');
    const dir = rem.ARCHIVE(W, 'turn-low');
    const patch = fs.readFileSync(path.join(dir, 'commits.patch'), 'utf8');
    assert.match(patch, /B in the low turn/); assert.match(patch, /C in the low turn/);
    assert.match(fs.readFileSync(path.join(dir, 'uncommitted.diff'), 'utf8'), /uncommitted low work/);
    assert.equal(fs.readFileSync(path.join(dir, 'untracked', 'new.txt'), 'utf8'), 'new in turn\n');
    assert.ok(!fs.existsSync(path.join(wt, 'new.txt')), 'file written in the turn removed (archived)');
    assert.ok(fs.existsSync(old), 'untracked file from before the turn left alone');
    assert.equal(g(wt, ['status', '--porcelain', '--untracked-files=no']), '', 'tracked files clean');
    const q = fs.readFileSync(queued, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(q.length, 1); assert.deepEqual(q[0].slice(0, 3), ['--thread', W, '--message']);
    assert.ok(q[0][3].startsWith('[model-redo:turn-low]\n【模型门槛重做】')); assert.ok(q[0][3].includes('[受控文件派工 job-1]\n'));
    assert.deepEqual(woken, [`codex://threads/wake/${W}`]);
    const rem1 = ledger().find((x) => x.kind === 'remedy');
    assert.deepEqual(rem1.done.map((d) => d.step), ['void', 'rollback', 'redo']);
    assert.equal(rem1.done[1].ref, 'refs/agent-bridge/rollback/turn-low'); assert.equal(rem1.done[1].archive, dir);
    assert.ok(alerts().some((b) => b.includes('模型门槛重做') && b.includes('job-1-r1') && b.includes('task/t1') && b.includes('已重投原单 job-1并后台唤醒')));
    // handled once
    assert.deepEqual(await m.remedyAll(recs), []);
    console.log('✔ run: control voided the report, task branch back at A (backup ref, patch, diff, untracked archived; main untouched), job queued again with the preface and woken; once only');

    // the redo turn: linked in the ledger and in control, not remedied again
    fs.appendFileSync(rollout, turn('turn-redo', at(-5), at(-4), 'gpt-6.2-sol', 'high', q[0][3])); fs.utimesSync(rollout, at(-1.05), at(-1.05));
    const r2 = m.tick();
    assert.deepEqual(r2.map((r) => [r.turn_id, r.verdict, r.redo_of]), [['turn-redo', 'ok', 'turn-low']]);
    await m.remedyAll(r2);
    assert.deepEqual(control.calls.at(-1), { action: 'model-void', packet: { line: LINE, turn_id: 'turn-low', redo_turn_id: 'turn-redo' }, args: ['--mode', 'link'] });
    assert.deepEqual(m.history('turn-low').map((x) => x.kind), ['turn', 'remedy', 'redo-link']);
    console.log('✔ redo turn linked to the original (ledger + control)');

    // --- what is not safe is left alone (each: fresh low turn after the redo)
    const fresh = (id, s, e, extra = {}) => {
      fs.appendFileSync(rollout, turn(id, s, e, extra.model || 'gpt-6-luna', 'xhigh', extra.text || `[agent-bridge:task_x] ${id}`, extra.trigger));
      fs.utimesSync(rollout, at(-1.05), at(-1.05));   // idle for over a minute
      const recs2 = m.tick(); const r = recs2.find((x) => x.turn_id === id); assert.ok(r, id); return r;
    };
    const untouched = async (r, why) => {
      const h = head(); const n = control.calls.length; const nq = fs.readFileSync(queued, 'utf8').length;
      const res = await rem.run(r);
      assert.ok(res.blocked.some((b) => why.test(b)), `${r.turn_id}: ${JSON.stringify(res.blocked)}`);
      assert.equal(head(), h); assert.equal(control.calls.length, n); assert.equal(fs.readFileSync(queued, 'utf8').length, nq);
    };
    // (dated after the real rollback above, which moved HEAD now)
    // a commit of the turn already on another branch
    const t1 = at(2.0); const D = commit('d.txt', 'd\n', 'D', at(2.1)); g(repo, ['branch', 'copied', D]);
    let r = fresh('turn-copied', t1, at(2.2));
    await untouched(r, /已在其他引用里/);
    g(repo, ['branch', '-D', 'copied']);
    // a later turn exists
    const r0 = r; fresh('turn-after', at(2.3), at(2.4), { model: 'gpt-6.2-sol' });
    await untouched(r0, /新轮次/);
    // worktree shared with another line
    r = fresh('turn-shared', at(2.5), at(2.6));
    control.repos[`codex:${OTHER}`] = wt;
    await untouched(r, /不是本线独用/);
    delete control.repos[`codex:${OTHER}`];
    // the report of the turn already processed by someone
    control.reports.push({ id: 'job-1-r9', job: 'job-1', at: iso(at(2.65)), body: '{}' }); control.processed.push('job-1-r9');
    await untouched(r, /已有办理记录/);
    control.processed.length = 0; control.reports.pop();
    // the app's own setting of the thread is below the floor: nothing (the user switches the model first)
    const db2 = new DatabaseSync(path.join(codex, 'state_5.sqlite')); db2.prepare('UPDATE threads SET model=? WHERE id=?').run('gpt-6-luna', W); db2.close();
    await untouched(r, /应用里设定的模型 gpt-6-luna/);
    // typed by the user in the app: report only
    const r3 = fresh('turn-user', at(3.0), at(3.1), { trigger: 'composer' });
    await untouched(r3, /手动发起/);
    // a redo turn that is still below: no second redo
    const r4 = fresh('turn-redo-low', at(3.2), at(3.3), { text: '[model-redo:turn-user] again' });
    await untouched(r4, /重做轮，仍低于门槛/);
    // just written (the scan sees the turn right as it ends): kept pending, tried again on a later scan
    const r6 = fresh('turn-busy', at(3.36), at(3.38));
    const nAlerts = alerts().length;
    fs.utimesSync(rollout, new Date(), new Date());
    assert.deepEqual(await m.remedyAll([r6]), []);
    assert.equal(alerts().length, nAlerts, 'no verdict yet');
    assert.ok(JSON.parse(fs.readFileSync(path.join(home, 'model-ledger-state.json'), 'utf8')).pending[`${W}:turn-busy`]);
    fs.utimesSync(rollout, at(-1.05), at(-1.05));
    const later2 = await m.remedyAll([]);
    assert.deepEqual(later2.map((x) => x.turn_id), ['turn-busy']);
    assert.ok(later2[0].blocked.some((b) => /应用里设定的模型/.test(b)), JSON.stringify(later2[0].blocked));
    assert.deepEqual(await m.remedyAll([]), [], 'handled once');
    // switched off
    const cfg = JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8')); cfg.modelPolicy.autoRollback = false;
    fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify(cfg));
    const r5 = fresh('turn-off', at(3.4), at(3.5));
    const n = control.calls.length; assert.deepEqual(await m.remedyAll([r5]), []); assert.equal(control.calls.length, n);
    console.log('✔ left alone and reported: commit in another ref, later turn, shared worktree, processed report, thread set below the floor, user-typed turn, low redo turn; autoRollback false');
    console.log('\nMODEL REMEDY OK');
  } catch (e) { console.error(e); process.exitCode = 1; }
  finally { process.chdir(os.tmpdir()); setTimeout(() => { try { fs.rmSync(root, { recursive: true, force: true }); } catch {} }, 500); }
})();
