'use strict';
// The node: one long-running process per machine in multi-host mode (agent-bridge node).
//   - pushes local messages addressed to other machines to the hub
//   - pulls this machine's mailbox: messages land in the local log (so /listen wakes as usual),
//     tool calls from other machines run here if this machine allows them, answers to our own
//     calls are handed to the waiting caller
//   - checks watched Codex threads every few seconds (notifications may be for other machines)
// It only makes outgoing connections to the hub. If this machine also has hub.json, the hub runs
// in the same process.
const fs = require('fs');
const store = require('./store');
const remote = require('./remote');
const watch = require('./watch');

const stateFile = () => store.p('node-state.json');
const loadState = () => store.readJson(stateFile(), {});
const saveState = (s) => store.writeJsonAtomic(stateFile(), s);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function run({ log = (s) => console.log(`[${new Date().toISOString().slice(11, 19)}] ${s}`) } = {}) {
  const cfg = remote.hubCfg();
  const me = store.hostName();
  store.ensure(); fs.mkdirSync(store.p('rpc'), { recursive: true });

  const other = store.readJson(store.p('node-status.json'), null);
  if (other && other.pid !== process.pid && store.alive(other.pid)) throw new Error(`a node is already running here (pid ${other.pid})`);
  const status = { pid: process.pid, host: me, hub: cfg.hub.url, started: store.now(), last_ok: null, error: null };
  const writeStatus = () => { try { store.writeJsonAtomic(store.p('node-status.json'), status); } catch {} };
  writeStatus();
  const cleanup = () => { try { const s = store.readJson(store.p('node-status.json'), null); if (s && s.pid === process.pid) fs.unlinkSync(store.p('node-status.json')); } catch {} };
  process.on('exit', cleanup);
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => process.exit(0));

  let hubServer = null;
  if (require('./hub').loadCfg()) {
    hubServer = await require('./hub').serve({ log: (s) => log(`hub: ${s}`) });
  }
  log(`node "${me}" connected to hub ${cfg.hub.url}${hubServer ? ' (and running the hub)' : ''}`);

  const state = loadState();
  const logFile = store.p('messages.jsonl');
  if (state.pushed_offset == null) { try { state.pushed_offset = fs.statSync(logFile).size; } catch { state.pushed_offset = 0; } }
  if (state.since == null) state.since = 0;
  saveState(state);

  // Ids already in the local log, so a message is never appended twice.
  const seen = new Set(store.allMessages().map((m) => m.id));

  // ---- push: local messages addressed to other machines ----
  async function pushOnce() {
    let size = 0; try { size = fs.statSync(logFile).size; } catch { return; }
    if (size < state.pushed_offset) state.pushed_offset = 0; // log was replaced
    if (size === state.pushed_offset) return;
    const fd = fs.openSync(logFile, 'r');
    const buf = Buffer.alloc(size - state.pushed_offset);
    try { fs.readSync(fd, buf, 0, buf.length, state.pushed_offset); } finally { fs.closeSync(fd); }
    const end = buf.lastIndexOf(0x0a); // only complete lines
    if (end < 0) return;
    const envs = [];
    for (const line of buf.slice(0, end + 1).toString('utf8').split('\n')) {
      if (!line.trim()) continue;
      let m; try { m = JSON.parse(line); } catch { continue; }
      seen.add(m.id);
      if (m.to_host && m.to_host !== me) {
        envs.push({ kind: 'msg', id: m.id, to_host: m.to_host, msg: m });
      }
    }
    for (let i = 0; i < envs.length; i += 100) {
      const r = await remote.post('/push', { envelopes: envs.slice(i, i + 100) });
      for (const x of r.results || []) if (x.error) log(`could not deliver ${x.id}: ${x.error}`);
    }
    state.pushed_offset += end + 1; saveState(state);
    if (envs.length) log(`sent ${envs.length} message(s) to other machines`);
  }

  // ---- handle one envelope from our mailbox ----
  async function handle(env) {
    if (env.kind === 'msg') {
      const m = env.msg || {};
      if (!m.id || seen.has(m.id)) return;
      m.from_host = env.from_host;  // set by the hub from the sender's token
      m.to_host = me;
      // Host-to-session addressing: in the role mode only learnt from verified senders (and never
      // overwriting a binding with unverified data); otherwise as before.
      if (!require('./controlled').rolesOn()) store.rememberSession(m.from_session, env.from_host);
      // What the sending machine says about its sender is checked here, not taken over.
      // Notices, routing and sender marks from another machine are never taken over as they are.
      const claimedVerified = m.source_verified === true; delete m.source_verified; delete m.source_why; delete m.routed; delete m.notice; delete m.source_agent;
      if (require('./controlled').rolesOn() && (!m.to_session || !['claude','codex'].includes(m.to))) {
        log('refused remote envelope without a named recipient'); return;
      }
      if ((m.to === 'codex' || m.to === 'claude') && m.to_session) {
        try {
          if (require('./controlled').rolesOn()) {
            // The sender as this machine can know it: "<agent>@<host>" + its session, only if the sending
            // machine verified it and it is not one of ours; no sender session = not verifiable.
            const v = m.from_session ? require('./identity').remoteIdentity(m.from, m.from_session, env.from_host, claimedVerified) : { session: null, why: '来自另一台机器、没有发送方会话' };
            if (v.session) { m.source_verified = true; m.source_agent = v.agent; } else m.source_why = v.why;
          }
          // reply_relay: the sending machine's own answer relay (operation "reply"); anything else is a message.
          require('./controlled').requireOrdinaryAllowed(m.to,m.to_session,m.source_agent || m.from,m.from_session,!!m.source_verified,m.source_why || null,m.body,m.reply_relay ? 'reply' : 'inbox');
          if (require('./controlled').rolesOn() && m.source_verified) store.rememberSession(m.from_session, env.from_host);
          if (m.to === 'codex') require('./dispatch').deliverMessageToThread({ ...m, to_host: undefined });
        } catch (err) {
          if (err.code !== 'MANAGED_ROUTE' && err.code !== 'MANAGED_CONFIG') {
            // Preserve ordinary inbox delivery if only the optional desktop relay failed.
            store.appendMessage(m);
            seen.add(m.id);
            log(`inbox received ${m.id}; desktop relay failed: ${err.message}`);
            return;
          }
          if (m.delivery_status === 'refused') {
            // A protected sender can inspect its outgoing item's receipt without waking its thread.
            const original = store.allMessages().find(x => x.id === m.reply_to && x.to_host === env.from_host &&
              x.from === m.to && x.from_session === m.to_session);
            if (original) store.appendMessage({...m,body:'对端受控通道拒绝了这条消息，请检查原发送记录。'});
          } else {
            const digest = require('node:crypto').createHash('sha256').update(JSON.stringify([env.from_host,m.id])).digest('hex');
            const id = 'msg_refused_' + digest;
            if (!seen.has(id)) {
              store.appendMessage({id,ts:store.now(),from:m.to,to:m.from,from_host:me,to_host:env.from_host,
                to_session:m.from_session,reply_to:m.id,thread:m.thread,delivery_status:'refused',
                body:err.code === 'MANAGED_CONFIG' ? '目标节点受控通道配置无效，普通投递已暂停。请联系目标节点维护者。'
                  : '该线由受控通道管理，普通消息未投递。请用 channel_control.py send 交件。'});
              seen.add(id);
            }
          }
          seen.add(m.id);
          log(`refused remote delivery ${m.id} from ${env.from_host}: ${err.message}`);
          return;
        }
      }
      store.appendMessage(m); // to_host is this machine, so the push loop leaves it alone
      seen.add(m.id);
      log(`message from ${m.from}@${env.from_host} to ${m.to}${m.to_session ? `@${m.to_session.slice(0, 8)}` : ''}`);
    } else if (env.kind === 'rpc_result') {
      store.writeJsonAtomic(store.p('rpc', `${String(env.id).replace(/[^\w-]/g, '')}.json`), { result: env.result, error: env.error });
    } else if (env.kind === 'rpc') {
      // Run it without holding up the mailbox (a send can wait minutes for its reply).
      execRpc(env).then(
        (result) => ({ result }),
        (e) => ({ error: e.message }),
      ).then((out) => remote.post('/push', { envelopes: [{ kind: 'rpc_result', id: env.id, to_host: env.from_host, ...out }] }))
        .catch((e) => log(`could not answer ${env.id}: ${e.message}`));
    }
  }

  async function execRpc(env) {
    const from = env.from_host; const tool = env.tool; const caller = env.caller || {};
    const perm = remote.PERMS[tool];
    if (!perm) throw new Error(`${tool} cannot be called from another machine`);
    if (require('./controlled').outboundOn() && !require('./controlled').rolesOn() && perm!=='read' &&
        !['bridge_send','bridge_session_send'].includes(tool))
      throw Error('出站核实节点仅接受跨机直接交流或已授权的只读操作');
    const allowed = remote.accepted(from);
    if (!allowed.includes(perm)) {
      log(`refused ${tool} from ${from} (needs "${perm}")`);
      throw new Error(`${me} does not allow "${perm}" from ${from}. To allow it, run on ${me}: agent-bridge allow ${from} ${[...new Set([...allowed, perm])].join(',')}`);
    }
    if (!store.AGENTS.includes(caller.agent)) throw new Error('bad caller');
    const session = caller.session && /^[A-Za-z0-9_-]{1,80}$/.test(caller.session) ? caller.session : null;
    if (!require('./controlled').rolesOn()) store.rememberSession(session, from);
    const peer = store.AGENTS.find((a) => a !== caller.agent);
    // Managed channel: the caller's session counts only if its machine verified it, it is not one of
    // ours, and it is pinned to that machine (src/identity.js).
    let v = { session: null, why: null };
    if (require('./controlled').rolesOn()) { v = require('./identity').remoteIdentity(caller.agent, session, from, caller.verified === true); }
    if (['bridge_send','bridge_session_send'].includes(tool) && (require('./controlled').rolesOn() || require('./controlled').outboundOn())) {
      const args=env.args || {};
      const to=args.to || args.agent || peer;
      const sid=tool==='bridge_send' ? args.to_session : args.session;
      if (!remote.isDirectAddress(to,sid) || args.fork) throw Error('远端直聊须指定本机的完整会话号');
      require('./controlled').requireOrdinaryAllowed(to,sid,v.agent || caller.agent,session,!!v.session,v.why,args.body || args.message,'message');
      if (require('./controlled').rolesOn()) store.rememberSession(session,from);
    }
    const t = require('./mcp').tools(caller.agent, peer, { remote: from, session, verified: !!v.session, sourceAgent: v.agent || null, why: v.why }).find((x) => x.name === tool);
    log(`${tool} for ${caller.agent}@${from}`);
    return store.runAs(from, () => t.run(env.args || {}));
  }

  // ---- loops ----
  let stop = false;
  process.on('exit', () => { stop = true; });
  (async () => { for (;;) { if (stop) return; try { await pushOnce(); } catch (e) { status.error = e.message; writeStatus(); } await sleep(1000); } })();
  // Managed channel: hand-offs waiting for a Claude worker's listener (secretary reminder, liaison escalation).
  (async () => { for (;;) { if (stop) return; try { if (require('./controlled').rolesOn()) require('./wake').tick(); } catch (e) { log(`wake watch failed: ${e.message}`); } await sleep(30000); } })();
  // Per-turn model ledger of the Codex lines; alerts for turns below the model floor (src/models.js).
  (async () => { for (;;) { if (stop) return; try { if (require('./store').config().modelPolicy?.enabled !== false && require('./controlled').rolesOn()) { const m = require('./models'); await m.remedyAll(m.tick()); } } catch (e) { log(`model audit failed: ${e.message}`); } await sleep(30000); } })();
  // Managed channel: control pointers (one fixed sentence per recipient; acked on delivery evidence).
  (async () => { for (;;) { if (stop) return; try { if (require('./controlled').rolesOn()) require('./pointers').tick(); } catch (e) { log(`pointers failed: ${e.message}`); } await sleep(5000); } })();
  // Managed channel: Codex threads' held sends, verified through the app's own record of the call.
  (async () => { for (;;) { if (stop) return; try { if (require('./controlled').rolesOn() || require('./controlled').outboundOn()) await require('./codex-verify').tick(); } catch (e) { log(`codex verify failed: ${e.message}`); } await sleep(2000); } })();
  (async () => { for (;;) { if (stop) return; try { watch.check(); } catch {}
    // Managed channel: sign Claude read receipts that came after the adapter stopped waiting.
    try { if (require('./controlled').rolesOn()) require('./claude-queue').signAll(); } catch {} // attests live listeners, signs late reads
    await sleep(5000); } })();
  // Queued bridge messages whose waiting worker died (its app restarted): restart them from here.
  (async () => {
    for (;;) {
      if (stop) return;
      try { const n = require('./dispatch').adoptQueued(); if (n.length) log(`restarted ${n.length} queued message(s): ${n.join(', ')}`); } catch {}
      await sleep(30000);
    }
  })();
  // Expected vs. observed state of Codex threads (bridge_expect): compare every minute.
  (async () => {
    for (;;) {
      if (stop) return;
      try { const r = require('./expect').check(); if (r.notified && r.notified.length) log(`expectation mismatch reported for ${r.notified.length} thread(s)`); } catch (e) { log(`expect check failed: ${e.message}`); }
      await sleep((store.config().expectCheckMinutes || 1) * 60e3);
    }
  })();
  // Whether headless runs can work here (the Claude CLI's own login); sent along with every pull.
  let health = null;
  (async () => { for (;;) { if (stop) return; try { health = require('./health').machine(); status.health = health; writeStatus(); } catch {} await sleep(10 * 60e3); } })();
  for (;;) {
    try {
      const r = await remote.post('/pull', { since: state.since, wait: 25, health }, 35000);
      for (const env of r.items || []) {
        try { await handle(env); } catch (e) { log(`failed to handle ${env.kind} ${env.id}: ${e.message}`); }
        state.since = env.seq; saveState(state);
      }
      if (r.last < state.since) { state.since = r.last; saveState(state); } // the hub's mailbox was reset
      status.last_ok = store.now(); if (status.error) { log('reconnected'); status.error = null; } writeStatus();
    } catch (e) {
      if (status.error !== e.message) log(e.message);
      status.error = e.message; writeStatus();
      await sleep(3000);
    }
  }
}

module.exports = { run };
