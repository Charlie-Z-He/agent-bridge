'use strict';
// Read-only list of Codex threads, from the Codex app-server protocol (`thread/list`), plus two
// local checks per thread: is its Codex-managed worktree emptied, and is there a snapshot it could
// be restored from.
//
// Protocol: `codex app-server` JSON-RPC over stdio, method thread/list — marked EXPERIMENTAL by
// Codex; checked against codex-cli 0.171.0-alpha.13. A short-lived app-server is started for each
// call and closed right after; only thread/list is called (no archive/unarchive/delete).
//
// Snapshots (not documented by Codex, inferred): before deleting a managed worktree Codex commits
// its state to refs/codex/snapshots/<name> in the main repository, where <name> is the SHA-1 of the
// worktree path written with forward slashes (e.g. <CODEX_HOME>/worktrees/4cfa/repo, with "/" separators). Checked on
// 10 worktrees, 10 matched. A snapshot can also exist for a worktree that is in use (it was taken
// earlier and the worktree restored). The restore option in the Codex app is what counts.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn, execFileSync } = require('child_process');
const store = require('./store');

const PROTOCOL_NOTE = 'thread list from the Codex app-server protocol (thread/list, experimental; checked with codex-cli 0.171.0-alpha.13)';
const SNAPSHOT_NOTE = 'snapshot_guess is inferred (SHA-1 of the worktree path → refs/codex/snapshots/<sha>), not documented by Codex; the restore option in the Codex app is what counts';

function worktreesRoot() { return path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'worktrees'); }
const slash = (p) => String(p || '').replace(/\\/g, '/');

// Talk to a temporary `codex app-server` over stdio.
function withAppServer(fn, { timeoutMs = 60000, experimental = false } = {}) {
  const bin = store.config().codex.bin;
  return new Promise((resolve, reject) => {
    const p = spawn(bin, ['app-server', '--listen', 'stdio://'], { windowsHide: true, shell: store.needsShell(bin) });
    let buf = ''; const waiting = new Map(); let n = 0; let done = false;
    const finish = (err, val) => { if (done) return; done = true; clearTimeout(timer); try { p.kill(); } catch {} err ? reject(err) : resolve(val); };
    const timer = setTimeout(() => finish(new Error('codex app-server did not answer in time')), timeoutMs);
    p.on('error', (e) => finish(new Error(`could not start codex app-server (${bin}): ${e.message}`)));
    p.on('exit', () => { for (const w of waiting.values()) w({ error: { message: 'codex app-server exited' } }); waiting.clear(); });
    p.stderr.on('data', () => {});
    p.stdout.on('data', (d) => {
      buf += d; let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        let m; try { m = JSON.parse(line); } catch { continue; }
        if (m.id != null && waiting.has(m.id)) { waiting.get(m.id)(m); waiting.delete(m.id); }
      }
    });
    const call = (method, params) => new Promise((res, rej) => {
      const id = ++n;
      waiting.set(id, (m) => (m.error ? rej(new Error(`${method}: ${m.error.message || JSON.stringify(m.error)}`)) : res(m.result)));
      p.stdin.write(JSON.stringify({ id, method, params }) + '\n');
    });
    (async () => {
      await call('initialize', { clientInfo: { name: 'agent-bridge', title: 'agent-bridge (read-only thread list)', version: '1' }, ...(experimental ? { capabilities: { experimentalApi: true } } : {}) });
      p.stdin.write(JSON.stringify({ method: 'initialized' }) + '\n');
      return fn(call);
    })().then((v) => finish(null, v), (e) => finish(e));
  });
}

async function fetchThreads({ cwd, archived, search, limit }) {
  const sets = archived === true ? [true] : archived === false ? [false] : [false, true];
  return withAppServer(async (call) => {
    const out = [];
    for (const a of sets) {
      let cursor = null;
      do {
        const r = await call('thread/list', {
          archived: a, cursor, limit: Math.min(100, limit), sortKey: 'updated_at', useStateDbOnly: true,
          cwd: cwd || null, searchTerm: search || null,
          sourceKinds: ['cli', 'vscode', 'exec', 'appServer', 'subAgentThreadSpawn', 'unknown'],
        });
        for (const t of r.data || []) out.push({ ...t, _archived: a });
        cursor = r.nextCursor || null;
      } while (cursor && out.filter((t) => t._archived === a).length < limit);
    }
    return out;
  });
}

// Main repositories to look for snapshots in: the thread cwds that are not managed worktrees,
// reduced to their git top level.
function snapshotIndex(threads, extraRepos = []) {
  const root = slash(worktreesRoot()).toLowerCase();
  const repos = new Set();
  for (const c of [...extraRepos, ...threads.map((t) => t.cwd)]) {
    if (!c || slash(c).toLowerCase().startsWith(root) || !fs.existsSync(c)) continue;
    try { repos.add(slash(execFileSync('git', ['-C', c, 'rev-parse', '--show-toplevel'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim())); } catch {}
  }
  const idx = new Map();
  for (const repo of repos) {
    let lines = '';
    try { lines = execFileSync('git', ['-C', repo, 'for-each-ref', 'refs/codex/snapshots', '--format=%(refname:lstrip=3)%09%(committerdate:iso-strict)%09%(subject)'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }); } catch { continue; }
    for (const l of lines.split(/\r?\n/).filter(Boolean)) {
      const [name, date, subject] = l.split('\t');
      idx.set(name, { repo, ref: `refs/codex/snapshots/${name}`, date, subject });
    }
  }
  return idx;
}

// "ok" | "emptied" (only the .codex-worktree-name marker is left) | "missing" | null (not a managed worktree)
function worktreeState(cwd) {
  const root = worktreesRoot();
  const rel = path.relative(root, cwd || '');
  if (!cwd || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  const top = path.join(root, rel.split(path.sep)[0]);
  if (fs.existsSync(cwd)) return 'ok';
  let entries = []; try { entries = fs.readdirSync(top); } catch { return 'missing'; }
  return entries.every((e) => e === '.codex-worktree-name') ? 'emptied' : 'missing';
}

async function list({ cwd, archived, search, limit = 50, repos = [] } = {}) {
  const raw = await fetchThreads({ cwd, archived, search, limit });
  const snaps = snapshotIndex(raw, repos);
  const threads = raw.map((t) => {
    const wt = worktreeState(t.cwd);
    const s = wt ? snaps.get(crypto.createHash('sha1').update(slash(t.cwd)).digest('hex')) : null;
    return {
      id: t.id, title: t.name || null, preview: t.name ? undefined : String(t.preview || '').replace(/\s+/g, ' ').slice(0, 80),
      archived: t._archived, updated: t.updatedAt ? new Date(t.updatedAt * 1000).toISOString() : null,
      source: t.source, parent: t.parentThreadId || undefined, cwd: t.cwd, worktree: wt,
      snapshot_guess: s ? { ref: s.ref, date: s.date, subject: s.subject } : (wt ? null : undefined),
    };
  });
  return { note: `${PROTOCOL_NOTE}. ${SNAPSHOT_NOTE}.`, count: threads.length, threads };
}

module.exports = { list, worktreeState, withAppServer, PROTOCOL_NOTE, SNAPSHOT_NOTE };
