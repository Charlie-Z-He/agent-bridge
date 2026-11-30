'use strict';
// Talking to the hub (multi-host mode), and forwarding a tool call to another machine.
// A forwarded call is answered by that machine's node (src/node.js); the answer comes back to this
// machine's node, which drops it in <home>/rpc/<id>.json for the caller to pick up.
const fs = require('fs');
const store = require('./store');

// What each tool needs the target machine to allow (agent-bridge allow <host> <perms>).
const PERMS = {
  bridge_whoami: 'read', bridge_sessions_list: 'read', bridge_session_read: 'read', bridge_thread: 'read',
  bridge_task_list: 'read', bridge_task_get: 'read', bridge_watch: 'read', bridge_codex_threads: 'read',
  bridge_send: 'message',
  bridge_session_send: 'send', bridge_queue: 'send',
  bridge_task_create: 'task', bridge_task_claim: 'task', bridge_task_update: 'task',
};
const ALL_PERMS = ['read', 'message', 'send', 'task'];
const DEFAULT_ACCEPT = ['read', 'message'];

function hubCfg() {
  const c = store.multiHost();
  if (!c) throw new Error('this machine is not joined to a hub (agent-bridge join --hub <url> --token <token>)');
  return c;
}

async function post(path, body, timeoutMs = 15000) {
  const c = hubCfg();
  let res;
  try {
    res = await fetch(String(c.hub.url).replace(/\/+$/, '') + path, {
      method: 'POST',
      headers: { authorization: `Bearer ${c.hub.token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body || {}),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    throw new Error(`cannot reach the hub at ${c.hub.url}: ${e.cause ? e.cause.code || e.cause.message : e.message}`);
  }
  const out = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`hub ${path}: ${res.status} ${out.error || ''}`.trim());
  return out;
}

function nodeStatus() {
  const s = store.readJson(store.p('node-status.json'), null);
  return s && store.alive(s.pid) ? s : null;
}

function accepted(fromHost) {
  const c = store.readJson(store.p('config.json'), {});
  const acc = c.accept || {};
  return acc[fromHost] || acc['*'] || DEFAULT_ACCEPT;
}

// Run `tool` with `args` on machine `host`, as `caller` ({agent, session}). Resolves to its result.
function isDirectAddress(agent,sid) {
  return ['codex','claude'].includes(agent) && typeof sid==='string' &&
    /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(sid);
}
async function call(host, tool, args, caller, timeoutSec = 30) {
  host = String(host).toLowerCase();
  if (!PERMS[tool]) throw new Error(`${tool} only works on this machine`);
  if (!nodeStatus()) throw new Error('agent-bridge node is not running on this machine, so the answer could not be received. Start it with: agent-bridge node');
  const id = store.newId('rpc');
  const ctl=require('./controlled');
  if (['bridge_send','bridge_session_send'].includes(tool) && (ctl.rolesOn() || ctl.outboundOn())) {
    const agent = args.to || args.agent || (caller.agent === 'claude' ? 'codex' : 'claude');
    const sid = tool==='bridge_send' ? args.to_session : args.session;
    if (!isDirectAddress(agent,sid) || args.fork || !caller.verified || !caller.session)
      throw Error('出站核实：直接消息需要已核实发送方、代理和完整目标会话号');
    ctl.requireOrdinaryAllowed(agent+'@'+host,sid,caller.agent,caller.session,true,null,args.body || args.message,'message');
  }
  const clean = { ...args }; delete clean.host; delete clean.my_session;
  const r = await post('/push', { envelopes: [{ kind: 'rpc', id, to_host: host, tool, args: clean, caller }] });
  const first = (r.results || [])[0] || {};
  if (first.error) throw new Error(first.error);
  const file = store.p('rpc', `${id}.json`);
  const deadline = Date.now() + timeoutSec * 1000;
  while (Date.now() < deadline) {
    if (fs.existsSync(file)) {
      const out = store.readJson(file, null);
      if (out) {
        try { fs.unlinkSync(file); } catch {}
        if (out.error) throw new Error(`${host}: ${out.error}`);
        return out.result;
      }
    }
    await new Promise((res) => setTimeout(res, 250));
  }
  throw new Error(`no answer from ${host} within ${timeoutSec}s. Is "agent-bridge node" running there? (bridge_hosts shows who is online)`);
}

async function hosts() {
  const r = await post('/hosts', {});
  for (const h of r.hosts || []) {
    const c = h.health && h.health.claude_cli;
    if (c && c.logged_in === false) {
      h.warning = `Claude CLI on ${h.host} is not signed in: sending into its Claude conversations that are not listening (/listen), and dispatching Claude tasks there, will fail until someone runs "claude" then /login on ${h.host}.`;
    }
  }
  return { this_machine: store.hostName(), ...r };
}

// The node's startup entry (agent-bridge autostart on).
function startupVbs() {
  const path = require('path'); const os = require('os');
  return path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup', 'agent-bridge-node.vbs');
}
// Start it through Explorer, so it does not belong to the calling app's process tree: a node
// started from inside Claude or Codex would be killed when that app restarts.
function launchNode() {
  const fs = require('fs');
  const vbs = startupVbs();
  if (process.platform !== 'win32' || !fs.existsSync(vbs)) return false;
  require('child_process').spawn('explorer.exe', [vbs], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
  return true;
}
// Restart the node if it is gone (called from the prompt hook, listeners and MCP servers).
// At most one attempt per minute across all processes.
function ensureNode() {
  try {
    if (!store.multiHost() || nodeStatus()) return null;
    // The startup entry runs the node for the default home only (not for test or custom homes).
    if (require('path').resolve(store.HOME) !== require('path').join(require('os').homedir(), '.agent-bridge')) return null;
    const mark = store.p('node-restart.json');
    const last = store.readJson(mark, {});
    if (last.at && Date.now() - Date.parse(last.at) < 60e3) return null;
    store.writeJsonAtomic(mark, { at: store.now(), by: process.pid });
    return launchNode() ? 'restarted' : null;
  } catch { return null; }
}

module.exports = { isDirectAddress, PERMS, ALL_PERMS, DEFAULT_ACCEPT, post, call, hosts, accepted, nodeStatus, hubCfg, launchNode, ensureNode, startupVbs };
