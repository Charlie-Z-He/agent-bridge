'use strict';
// Test helper: the process topology of a Claude desktop conversation, with copies of node standing
// in for the programs. desktop "Claude.exe" (listed in managedChannel.trustedClaudeParents) → "claude.exe"
// (Claude Code) → a real `agent-bridge serve --as claude` with CLAUDE_CODE_SESSION_ID, plus whatever
// the test runs "inside the conversation" (tool calls, CLI commands, listeners) as children of claude.exe.
const fs = require('node:fs'); const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

function setup(root) {
  const dir = path.join(root, 'apps'); fs.mkdirSync(path.join(dir, 'desktop'), { recursive: true }); fs.mkdirSync(path.join(dir, 'code'), { recursive: true });
  const desktop = path.join(dir, 'desktop', 'Claude.exe'); const code = path.join(dir, 'code', 'claude.exe');
  fs.copyFileSync(process.execPath, desktop); fs.copyFileSync(process.execPath, code);
  return { desktop, code };
}

// The claude.exe stand-in: starts the bridge MCP server, then runs commands sent as JSON lines.
const CODE_SCRIPT = `
const cp = require('node:child_process'); const fs = require('node:fs');
const [node, bin, envJson] = process.argv.slice(1); const env = JSON.parse(envJson);
const srv = cp.spawn(node, [bin, 'serve', '--as', 'claude'], { env, stdio: ['pipe', 'ignore', 'ignore'] });
const kids = new Map();
require('node:readline').createInterface({ input: process.stdin }).on('line', (l) => {
  const j = JSON.parse(l);
  if (j.kill) { const k = kids.get(j.kill); if (k) { try { k.kill(); } catch {} } return; }
  if (j.drain) { const k = kids.get(j.drain); if (k && k.stdout) { k.stdout.pipe(fs.createWriteStream(k.outFile, { flags: 'a' })); k.stdout.resume(); } return; }
  const e = { ...env, ...(j.env || {}) };
  if (j.long) {
    // pipe: stdout goes into a pipe nobody reads until "drain" (a stalled reader of the listener's output)
    const fd = fs.openSync(j.out, 'a');
    const k = cp.spawn(node, j.args, { env: e, stdio: ['ignore', j.pipe ? 'pipe' : fd, fd] }); kids.set(j.id, k); k.outFile = j.out;
    if (j.pipe) k.stdout.pause();
    process.stdout.write(JSON.stringify({ id: j.id, pid: k.pid }) + '\\n');
    k.on('exit', () => kids.delete(j.id));
    return;
  }
  const r = cp.spawnSync(node, j.args, { env: e, encoding: 'utf8', input: j.input || '', timeout: 180000 });
  process.stdout.write(JSON.stringify({ id: j.id, out: (r.stdout || '') + (r.stderr || ''), code: r.status }) + '\\n');
});
process.stdin.on('end', () => { try { srv.kill(); } catch {} for (const k of kids.values()) { try { k.kill(); } catch {} } process.exit(0); });
`;
// The desktop stand-in: starts claude.exe and relays stdin/stdout.
const DESKTOP_SCRIPT = `
const cp = require('node:child_process');
const [code, node, bin, envJson] = process.argv.slice(1);
const c = cp.spawn(code, ['-e', process.env.AB_CODE_SCRIPT, node, bin, envJson], { stdio: ['pipe', 'pipe', 'inherit'], env: { ...process.env } });
process.stdin.pipe(c.stdin); c.stdout.pipe(process.stdout);
c.on('exit', () => process.exit(0));
`;

async function conversation(apps, sid, env, bin) {
  const childEnv = { ...env, CLAUDE_CODE_SESSION_ID: sid };
  const p = spawn(apps.desktop, ['-e', DESKTOP_SCRIPT, apps.code, process.execPath, bin, JSON.stringify(childEnv)], { stdio: ['pipe', 'pipe', 'inherit'], env: { ...env, AB_CODE_SCRIPT: CODE_SCRIPT } });
  const waiting = new Map(); let buf = ''; let n = 0;
  p.stdout.on('data', (b) => { buf += b; let i; while ((i = buf.indexOf('\n')) >= 0) { const l = buf.slice(0, i); buf = buf.slice(i + 1); try { const j = JSON.parse(l); const w = waiting.get(j.id); if (w) { waiting.delete(j.id); w(j); } } catch {} } });
  const send = (j) => new Promise((res) => { j.id = `c${++n}`; waiting.set(j.id, res); p.stdin.write(JSON.stringify(j) + '\n'); });
  // the bridge MCP server needs a moment to start
  await new Promise((r) => setTimeout(r, 1500));
  return {
    sid, process: p,
    run: (args, extra = {}) => send({ args, env: extra.env, input: extra.input }),      // → { out, code }
    tool: async (name, args, agent = 'claude') => {
      const mcp = path.resolve(__dirname, '../src/mcp.js');
      const code = `const t = require(${JSON.stringify(mcp)}).tools(${JSON.stringify(agent)}, ${JSON.stringify(agent === 'claude' ? 'codex' : 'claude')}).find(t => t.name === ${JSON.stringify(name)}); Promise.resolve().then(() => t.run(${JSON.stringify(args)})).then(r => console.log('OK ' + JSON.stringify(r)), e => console.log('REFUSED ' + e.message))`;
      const r = await send({ args: ['-e', code] });
      return r.out;
    },
    long: async (args, out, extra = {}) => {
      const r = await send({ args, out, long: true, env: extra.env, pipe: !!extra.pipe });
      return { pid: r.pid, kill: () => p.stdin.write(JSON.stringify({ kill: r.id }) + '\n'), drain: () => p.stdin.write(JSON.stringify({ drain: r.id }) + '\n') };
    },
    close: () => { try { p.stdin.end(); } catch {} setTimeout(() => { try { spawnSync('taskkill', ['/PID', String(p.pid), '/T', '/F'], { stdio: 'ignore' }); } catch {} }, 500); },
  };
}

function pinTaskDirectory(db,root,home) {
  const file=path.join(root,'control-policy.json');
  const bytes=Buffer.from(JSON.stringify({bridge_tasks:path.join(home,'tasks')}));
  fs.writeFileSync(file,bytes);
  db.exec('CREATE TABLE meta(k TEXT PRIMARY KEY,v TEXT NOT NULL)');
  const put=db.prepare('INSERT INTO meta VALUES(?,?)');
  put.run('policy',file);
  put.run('digest',require('node:crypto').createHash('sha256').update(bytes).digest('hex'));
}
module.exports = { setup, conversation, pinTaskDirectory };
