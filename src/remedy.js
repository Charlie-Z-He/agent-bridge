'use strict';
// Model-floor redo: for a turn of a work line that ran below the model floor (src/models.js), void
// the controlled reports filed in that turn (control: model-void), roll the line's own task branch back
// to where it was when the turn started, and queue the turn's original input again (with a fixed
// preface), woken in the background. Every step is checked first; whatever is not safe is not done and
// the liaison is told why. plan() has no side effects (the dry run); run() carries a plan out.
//
// Rollback only when ALL hold: the turn has ended and the thread started no later turn and is idle; the
// turn's working tree is a git worktree used by this line alone (no other line's repos entry points
// into it); it is on a named branch that is not main/master/the default branch and not checked out in
// another worktree; the HEAD before the turn comes from the worktree's reflog (last entry before the
// turn started) and is an ancestor of HEAD; HEAD has not moved since the turn ended; the turn's commits
// are in no other ref (other branches, remotes, tags) and no report other than the ones voided now
// names them. Before resetting: refs/agent-bridge/rollback/<turn_id> keeps the old HEAD, the commits go
// to a format-patch file, uncommitted changes to a diff, untracked files written during the turn are
// copied - all under ~/.agent-bridge/model-remedy/<thread>/<turn_id>/, named in the ledger.
//
// Redo only for turns that came through the bridge (a controlled job or a bridge message), into a Codex
// app thread whose own model (as the app has it) meets the floor; otherwise the liaison is told (the
// user switches the model in the app). Turns typed by the user in the app are only reported.
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const store = require('./store');
const transcripts = require('./transcripts');

const ARCHIVE = (thread, turn) => store.p('model-remedy', thread, turn);
const MAIN = new Set(['main', 'master']);

function git(cwd, ...args) {
  const r = spawnSync('git', ['--no-optional-locks', '-C', cwd, ...args], { encoding: 'utf8', windowsHide: true, maxBuffer: 256 * 1024 * 1024 });
  return { ok: r.status === 0, out: (r.stdout || '').trim(), err: (r.stderr || '').trim() };
}
const norm = (p) => { try { return fs.realpathSync.native(p).toLowerCase(); } catch { return path.resolve(p).toLowerCase(); } };

// The app's own setting for the thread (what a queued message would run with).
function threadSetting(id) {
  try {
    const dir = process.env.CODEX_HOME || path.join(require('os').homedir(), '.codex');
    const f = fs.readdirSync(dir).filter((n) => /^state_\d+\.sqlite$/.test(n)).sort((a, b) => Number(b.match(/\d+/)[0]) - Number(a.match(/\d+/)[0]))[0];
    if (!f) return null;
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(path.join(dir, f), { readOnly: true });
    try { const r = db.prepare('SELECT model, reasoning_effort FROM threads WHERE id=?').get(id); return r ? { model: r.model, effort: r.reasoning_effort } : null; }
    finally { db.close(); }
  } catch { return null; }
}

// Control policy (repos) and the reports filed on the line during the turn (read-only).
function controlView(rec) {
  const c = require('./controlled');
  const rt = c.runtime();
  if (!rt) return { repos: {}, reports: [], error: 'managed channel not configured' };
  try {
    return c.readDbFor(rt.db, (db, policy) => {
      const t0 = Date.parse(rec.started); const t1 = Date.parse(rec.ended) + 120000;
      const reports = db.prepare('SELECT reports.id, reports.job, reports.at, reports.body FROM reports JOIN jobs ON jobs.id=reports.job WHERE jobs.line=?').all(rec.line)
        .filter((r) => { const t = Date.parse(r.at); return t >= t0 && t <= t1; })
        .map((r) => { let commit = null; try { commit = JSON.parse(r.body).commit || null; } catch {} return { id: r.id, job: r.job, at: r.at, commit }; });
      const processed = new Set(db.prepare('SELECT id FROM report_processing').all().map((r) => r.id));
      const allCommits = db.prepare('SELECT id, body FROM reports').all().map((r) => { try { return { id: r.id, commit: JSON.parse(r.body).commit }; } catch { return null; } }).filter(Boolean);
      return { repos: policy.repos || {}, reports, processed: [...processed], allCommits };
    });
  } catch (e) { return { repos: {}, reports: [], error: e.message }; }
}

function rollbackPlan(rec, view, voidIds) {
  const cwd = rec.cwd;
  if (!cwd || !fs.existsSync(cwd)) return { blocked: `该轮的工作目录不存在或未知（${cwd || '无'}）` };
  const top = git(cwd, 'rev-parse', '--show-toplevel');
  if (!top.ok) return { blocked: `git 读不了该轮的工作目录 ${cwd}（${top.err.split(String.fromCharCode(10))[0].trim()}）` };
  const wt = top.out;
  const others = Object.entries(view.repos).filter(([line, p]) => line !== rec.line && norm(p) === norm(wt));
  if (others.length) return { blocked: `工作树 ${wt} 还登记给 ${others.map(([l]) => l).join('、')}，不是本线独用` };
  const branch = git(wt, 'symbolic-ref', '--short', '-q', 'HEAD');
  if (!branch.ok || !branch.out) return { blocked: '工作树处于分离 HEAD，没有本线的任务分支' };
  const def = git(wt, 'symbolic-ref', '--short', '-q', 'refs/remotes/origin/HEAD').out.replace(/^origin\//, '');
  if (MAIN.has(branch.out) || branch.out === def) return { blocked: `分支 ${branch.out} 是主干，不回滚` };
  const blocks = git(wt, 'worktree', 'list', '--porcelain').out.split(/\r?\n\r?\n/).map((blk) => {
    const ls = blk.split(/\r?\n/);
    return { path: (ls.find((l) => l.startsWith('worktree ')) || '').slice(9), branch: (ls.find((l) => l.startsWith('branch ')) || '').slice(7) };
  });
  const elsewhere = blocks.filter((x) => x.branch === `refs/heads/${branch.out}` && x.path && norm(x.path) !== norm(wt));
  if (elsewhere.length) return { blocked: `分支 ${branch.out} 还检出在其他工作树` };
  const head = git(wt, 'rev-parse', 'HEAD').out;
  const t0 = Math.floor(Date.parse(rec.started) / 1000); const t1 = Math.ceil(Date.parse(rec.ended) / 1000);
  const reflog = git(wt, 'reflog', 'show', '--date=unix', '--format=%H %gd', 'HEAD');
  if (!reflog.ok) return { blocked: '读不到工作树的 HEAD 记录（reflog）' };
  const entries = reflog.out.split(/\r?\n/).filter(Boolean).map((l) => { const m = l.match(/^([0-9a-f]{40}) HEAD@\{(\d+)\}$/); return m && { sha: m[1], t: Number(m[2]) }; }).filter(Boolean);
  const before = entries.find((e) => e.t < t0);
  if (!before) return { blocked: '找不到该轮开始前的 HEAD' };
  if (entries.some((e) => e.t > t1 + 120)) return { blocked: '该轮结束后 HEAD 又有变动' };
  const pre = before.sha;
  if (!git(wt, 'merge-base', '--is-ancestor', pre, head).ok) return { blocked: '轮前 HEAD 不是当前 HEAD 的祖先（历史被改写过）' };
  const commits = pre === head ? [] : git(wt, 'rev-list', '--reverse', `${pre}..${head}`).out.split(/\r?\n/).filter(Boolean);
  if (commits.length) {
    const refs = git(wt, 'for-each-ref', '--contains', commits[0], '--format=%(refname)').out.split(/\r?\n/).filter(Boolean)
      .filter((r) => r !== `refs/heads/${branch.out}` && !r.startsWith('refs/agent-bridge/'));
    if (refs.length) return { blocked: `本轮提交已在其他引用里：${refs.slice(0, 5).join('、')}` };
    const cited = (view.allCommits || []).filter((r) => commits.includes(r.commit) && !voidIds.includes(r.id));
    if (cited.length) return { blocked: `本轮提交已被回报引用：${cited.map((r) => r.id).join('、')}` };
  }
  const status = git(wt, 'status', '--porcelain', '-z', '--untracked-files=all');
  const items = status.out.split('\0').filter(Boolean);
  const untracked = items.filter((x) => x.startsWith('?? ')).map((x) => x.slice(3))
    .filter((f) => { try { return fs.statSync(path.join(wt, f)).mtimeMs >= t0 * 1000; } catch { return false; } });
  const dirty = items.some((x) => !x.startsWith('?? '));
  if (!commits.length && !dirty && !untracked.length) return { worktree: wt, branch: branch.out, head, pre, commits, nothing: true };
  return { worktree: wt, branch: branch.out, head, pre, commits, dirty, untracked };
}

const preface = (rec, pol, job) =>
  `[model-redo:${rec.turn_id}]\n【模型门槛重做】本轮为模型门槛重做：原轮 ${rec.turn_id} 用了 ${rec.model} ${rec.effort}，低于门槛 ${pol.floor.model} ${pol.floor.effort}。` +
  `该轮的受控回报已作废，代码已回到该轮开始前。请按下面的原${job ? '单' : '消息'}重做。` +
  (job ? `回报请用新的回报号（例如 ${job}-r2，用过的回报号不能再用），dispatch_id 仍为 ${job}。` : '') + '\n\n';

// The turn's original input, for a turn that came through the bridge but not as a controlled job.
function originalText(rec) {
  const file = transcripts.findFile('codex', rec.thread);
  let text = null; let inTurn = false;
  transcripts.eachRecord(file, (r) => {
    const pl = r.payload || {};
    if (r.type === 'event_msg' && pl.type === 'task_started') { inTurn = pl.turn_id === rec.turn_id || (pl.turn_attribution && pl.turn_attribution.turn_id === rec.turn_id); return; }
    if (inTurn && r.type === 'response_item' && pl.type === 'message' && pl.role === 'user') {
      const t = (pl.content || []).map((c) => c.text || '').join('\n');
      if (t.includes('[agent-bridge')) { text = t; return false; }
    }
  }, { filter: (l) => l.includes('"task_started"') || l.includes('[agent-bridge') });
  return text;
}

// What would be done for a below-floor turn. No side effects.
function plan(rec, { drill = false } = {}) {
  const pol = require('./models').policy();
  const out = { turn_id: rec.turn_id, line: rec.line, thread: rec.thread, model: rec.model, effort: rec.effort, started: rec.started, ended: rec.ended, job: rec.job || null, trigger: rec.trigger, steps: [], blocked: [] };
  // drill: note every blocker and keep working out the remaining steps; otherwise stop at the first.
  const stop = (why) => { out.blocked.push(why); return !drill; };
  if (rec.verdict !== 'below' && !(drill && rec.verdict === 'exempt')) { out.blocked.push(`判定为 ${rec.verdict}，不处理`); return out; }
  if (rec.verdict === 'exempt') out.notes = [`豁免记录（${rec.exempt}）：仅演练`];
  if (rec.service && stop('服务线，不处理')) return out;
  if (rec.redo_of && stop(`这是 ${rec.redo_of} 的重做轮，仍低于门槛：不再自动重做`)) return out;
  if ((!rec.ended || rec.outcome === 'running') && stop('该轮尚未结束')) return out;
  if (rec.trigger === 'user' && stop('该轮是用户在应用里手动发起的：只报告，不自动回滚重做')) return out;
  const later = require('./models').query({ thread: rec.thread }).filter((r) => Date.parse(r.started) > Date.parse(rec.started));
  let info = null; try { info = transcripts.sessionInfo('codex', { id: rec.thread, idleSeconds: 60 }); } catch {}
  if ((later.length || (info && info.open_turn)) && stop(`该线在这一轮之后已有 ${later.length} 个新轮次${info && info.open_turn ? '，且有一轮正在进行' : ''}：不自动处理`)) return out;
  if (info && info.busy && !info.open_turn) out.transient = true;   // just written: try again on a later scan
  if (info && info.busy && !info.open_turn && stop(`该线不空闲（${info.busy_reasons.join('；')}）`)) return out;
  const view = controlView(rec);
  if (view.error) (out.notes = out.notes || []).push(`控制库：${view.error}`);
  const voidIds = view.reports.map((r) => r.id);
  const processed = view.reports.filter((r) => (view.processed || []).includes(r.id));
  if (processed.length && stop(`回报 ${processed.map((r) => r.id).join('、')} 已有办理记录，不自动作废`)) return out;
  if (rec.job || voidIds.length) out.steps.push({ step: 'void', reports: voidIds, jobs: [...new Set([...(rec.job ? [rec.job] : []), ...view.reports.map((r) => r.job)])] });
  const rb = rollbackPlan(rec, view, voidIds);
  if (rb.blocked) { if (stop(`回滚：${rb.blocked}`)) return out; }
  else if (!rb.nothing) out.steps.push({ step: 'rollback', worktree: rb.worktree, branch: rb.branch, from: rb.head, to: rb.pre, commits: rb.commits, uncommitted: !!rb.dirty, untracked: rb.untracked, archive: ARCHIVE(rec.thread, rec.turn_id) });
  // redo
  const app = transcripts.codexAppThread(rec.thread);
  if ((!app || !app.app) && stop('重投：不是 Codex 应用线程（无头线程）——请人工处理')) return out;
  const set = threadSetting(rec.thread);
  const v = set && require('./models').judge(set.model, set.effort, pol, false);
  if (v !== 'ok' && stop(`重投：线程在应用里设定的模型 ${set ? `${set.model} ${set.effort}` : '未知'} 不满足门槛，请用户在应用里切换后再重做`)) return out;
  if (rec.job) out.steps.push({ step: 'redo', via: 'queue+wake', job: rec.job, text: 'control:model-void 返回的原单投递正文', preface: preface(rec, pol, rec.job) });
  else {
    const text = originalText(rec);
    if (!text) { stop('重投：找不到该轮经桥接送来的原输入'); return out; }
    out.steps.push({ step: 'redo', via: 'queue+wake', task: rec.task || null, preface: preface(rec, pol, null), text_chars: text.length });
  }
  return out;
}

function archiveRollback(rec, s) {
  const dir = s.archive; fs.mkdirSync(dir, { recursive: true });
  const ref = `refs/agent-bridge/rollback/${rec.turn_id}`;
  const files = { ref };
  if (!git(s.worktree, 'update-ref', ref, s.from).ok) throw Error('留档引用写入失败');
  if (s.commits.length) {
    const p = git(s.worktree, 'format-patch', '--stdout', '--binary', `${s.to}..${s.from}`);
    if (!p.ok) throw Error('提交存档失败');
    fs.writeFileSync(path.join(dir, 'commits.patch'), p.out + '\n'); files.commits = path.join(dir, 'commits.patch');
  }
  if (s.uncommitted) {
    const d = git(s.worktree, 'diff', 'HEAD', '--binary');
    if (!d.ok) throw Error('未提交改动存档失败');
    fs.writeFileSync(path.join(dir, 'uncommitted.diff'), d.out + '\n'); files.uncommitted = path.join(dir, 'uncommitted.diff');
  }
  if (s.untracked.length) {
    for (const f of s.untracked) { const to = path.join(dir, 'untracked', f); fs.mkdirSync(path.dirname(to), { recursive: true }); fs.copyFileSync(path.join(s.worktree, f), to); }
    files.untracked = path.join(dir, 'untracked');
  }
  return files;
}

// Carry out a plan made just now. Steps run in order; a failing step stops the rest.
async function run(rec, p = plan(rec)) {
  if (rec.verdict !== 'below') return { ...p, done: [], error: '只处理判定为 below 的轮次' };
  const done = []; let error = null;
  const pol = require('./models').policy();
  try {
    if (p.blocked.length) return { ...p, done, error: null };
    let redoText = null;
    for (const s of p.steps) {
      if (s.step === 'void') {
        const c = require('./controlled');
        const file = transcripts.findFile('codex', rec.thread);
        const r = c.call(c.runtime(), 'model-void', { line: rec.line, turn_id: rec.turn_id, rollout: file });
        if (r.errors) throw Error(`作废失败：${JSON.stringify(r.errors)}`);
        done.push({ step: 'void', voided: r.voided, jobs: r.jobs });
        const job = (r.redo || []).find((x) => x.job === rec.job) || (r.redo || [])[0];
        if (job) redoText = job.text;
      } else if (s.step === 'rollback') {
        const now = rollbackPlan(rec, controlView(rec), done.find((d) => d.step === 'void')?.voided || []);
        if (now.blocked || now.head !== s.from) throw Error(`回滚前复核未通过：${now.blocked || 'HEAD 已变动'}`);
        const files = archiveRollback(rec, s);
        if (s.untracked.length) for (const f of s.untracked) fs.rmSync(path.join(s.worktree, f), { force: true });
        const r = git(s.worktree, 'reset', '--hard', s.to);
        if (!r.ok) throw Error(`回滚失败：${r.err}`);
        done.push({ step: 'rollback', worktree: s.worktree, branch: s.branch, from: s.from, to: s.to, commits: s.commits.length, archive: s.archive, ...files });
      } else if (s.step === 'redo') {
        const text = s.job ? redoText : originalText(rec);
        if (!text) throw Error('重投：拿不到原投递正文');
        const cfg = store.config().codex;
        const q = spawnSync(cfg.bin, ['queue', '--thread', rec.thread, '--message', s.preface + text], { encoding: 'utf8', windowsHide: true, timeout: 30000 });
        if (q.status !== 0) throw Error(`重投失败：${(q.stderr || q.stdout || '').slice(0, 300)}`);
        let woken = false;
        try {
          const app = transcripts.codexAppThread(rec.thread);
          if (app && app.app && transcripts.codexWriterLocked(rec.thread) !== true) { const w = require('./codexwake'); await w._open(w.link(rec.thread)); woken = true; }
        } catch {}
        done.push({ step: 'redo', via: 'queue', woken, job: s.job || null });
      }
    }
  } catch (e) { error = e.message; }
  return { ...p, done, error };
}

module.exports = { plan, run, rollbackPlan, preface, ARCHIVE };
