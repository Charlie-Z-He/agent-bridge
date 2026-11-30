'use strict';
// The hub: a small relay that lets agent-bridge nodes on several machines reach each other.
// It only stores and forwards "envelopes" (messages, remote tool calls and their results) in one
// mailbox per machine; all real work happens on the machines themselves (src/node.js).
//
// Security model (LAN): the hub listens on one address you choose (never all interfaces unless you
// say so), every request needs that machine's token (only a hash is stored here), a machine can
// be pinned to its IP, bodies are size-limited, and the sender of an envelope is set by the hub
// from the token, so a machine cannot pretend to be another one. Keep the port closed to
// everything but your machines with the Windows firewall (agent-bridge hub firewall).
//
// <home>/hub.json:   { listen: "192.0.2.10:7788", hosts: { name: { token_sha256, ips: [], added } } }
// <home>/hub/<host>.jsonl  that machine's mailbox (pruned after 7 days)
const http = require('http');
const fs = require('fs');
const crypto = require('crypto');
const store = require('./store');

const MAX_BODY = 4 * 1024 * 1024;
const KEEP_MS = 7 * 24 * 3600e3;
const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/;

const cfgFile = () => store.p('hub.json');
function loadCfg() { return store.readJson(cfgFile(), null); }
function saveCfg(c) { store.ensure(); store.writeJsonAtomic(cfgFile(), c); }
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');

function checkName(name) {
  name = String(name || '').toLowerCase();
  if (!NAME_RE.test(name)) throw new Error(`host name must be 1-40 chars of a-z 0-9 _ - (got "${name}")`);
  return name;
}

function parseListen(listen) {
  const m = String(listen || '').match(/^\[?([^\]]+?)\]?:(\d{1,5})$/);
  if (!m) throw new Error(`listen must look like 192.0.2.10:7788 (got "${listen}")`);
  return { host: m[1], port: Number(m[2]) };
}
const anyAddr = (h) => ['0.0.0.0', '::', '*'].includes(h);

function init({ listen, allowAny = false }) {
  const { host } = parseListen(listen);
  if (anyAddr(host) && !allowAny) throw new Error('refusing to listen on all interfaces; give this machine\'s LAN address (or pass --allow-any)');
  const c = loadCfg() || { hosts: {} };
  c.listen = listen; c.allow_any = !!allowAny;
  saveCfg(c);
  return c;
}

// Returns the new token. It is shown once; only its hash is kept.
function addHost(name, { ips = [] } = {}) {
  const c = loadCfg(); if (!c) throw new Error('run "agent-bridge hub init --listen <lan-ip>:<port>" first');
  name = checkName(name);
  const token = crypto.randomBytes(24).toString('base64url');
  c.hosts[name] = { token_sha256: sha(token), ips: ips.filter(Boolean), added: store.now() };
  saveCfg(c);
  return token;
}
function removeHost(name) {
  const c = loadCfg(); if (!c) return false;
  name = String(name).toLowerCase();
  if (!c.hosts[name]) return false;
  delete c.hosts[name]; saveCfg(c);
  return true;
}

// ---------- mailboxes ----------
const boxes = new Map(); // host -> { items: [], seq }
const waiters = new Map(); // host -> Set<fn>
const lastSeen = new Map();
const health = new Map(); // host -> what its node last reported (e.g. Claude CLI login)
const boxFile = (h) => store.p('hub', `${h}.jsonl`);

function box(h) {
  if (boxes.has(h)) return boxes.get(h);
  const items = [];
  try {
    for (const line of fs.readFileSync(boxFile(h), 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try { items.push(JSON.parse(line)); } catch {}
    }
  } catch {}
  const cutoff = Date.now() - KEEP_MS;
  const kept = items.filter((e) => Date.parse(e.hub_ts) >= cutoff);
  if (kept.length !== items.length) {
    fs.mkdirSync(store.p('hub'), { recursive: true });
    fs.writeFileSync(boxFile(h), kept.map((e) => JSON.stringify(e) + '\n').join(''));
  }
  const b = { items: kept, seq: items.length ? items[items.length - 1].seq : 0 };
  boxes.set(h, b);
  return b;
}

function deliver(to, env) {
  const b = box(to);
  env.seq = ++b.seq; env.hub_ts = store.now();
  b.items.push(env);
  fs.mkdirSync(store.p('hub'), { recursive: true });
  fs.appendFileSync(boxFile(to), JSON.stringify(env) + '\n');
  for (const fn of waiters.get(to) || []) fn();
}

// ---------- http ----------
function clientIp(req) { return String(req.socket.remoteAddress || '').replace(/^::ffff:/, ''); }

function authenticate(req, cfg) {
  const m = String(req.headers.authorization || '').match(/^Bearer (\S+)$/);
  if (!m) return null;
  const h = sha(m[1]);
  for (const [name, info] of Object.entries(cfg.hosts || {})) {
    const a = Buffer.from(info.token_sha256, 'hex'); const b = Buffer.from(h, 'hex');
    if (a.length === b.length && crypto.timingSafeEqual(a, b)) {
      if (info.ips && info.ips.length && !info.ips.includes(clientIp(req))) return { name, badIp: true };
      return { name };
    }
  }
  return null;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > MAX_BODY) { reject(Object.assign(new Error('body too large'), { status: 413 })); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); } catch { reject(Object.assign(new Error('bad json'), { status: 400 })); } });
    req.on('error', reject);
  });
}

function serve({ log = () => {} } = {}) {
  const cfg0 = loadCfg();
  if (!cfg0 || !cfg0.listen) throw new Error('no hub configured on this machine (agent-bridge hub init)');
  const { host, port } = parseListen(cfg0.listen);
  if (anyAddr(host) && !cfg0.allow_any) throw new Error('hub.json listens on all interfaces without allow_any');
  let failures = 0;

  const server = http.createServer(async (req, res) => {
    const send = (status, obj) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
    try {
      if (req.method !== 'POST') return send(405, { error: 'POST only' });
      const cfg = loadCfg(); // re-read, so added/removed machines apply without a restart
      const who = authenticate(req, cfg);
      if (!who || who.badIp) {
        failures++;
        log(`rejected ${req.url} from ${clientIp(req)}${who ? ` (token of ${who.name} from an unexpected IP)` : ''}`);
        await new Promise((r) => setTimeout(r, Math.min(2000, 200 * failures))); // slow down guessing
        return send(401, { error: 'unauthorized' });
      }
      failures = 0;
      lastSeen.set(who.name, { at: store.now(), ip: clientIp(req) });
      const body = await readBody(req);

      if (req.url === '/push') {
        const envs = Array.isArray(body.envelopes) ? body.envelopes : [];
        const results = [];
        for (const e of envs.slice(0, 200)) {
          const to = String(e.to_host || '').toLowerCase();
          if (!cfg.hosts[to]) { results.push({ id: e.id, error: `unknown host ${to}` }); continue; }
          if (!['msg', 'rpc', 'rpc_result'].includes(e.kind)) { results.push({ id: e.id, error: 'bad kind' }); continue; }
          deliver(to, { ...e, to_host: to, from_host: who.name }); // the sender is whoever owns the token
          results.push({ id: e.id, ok: true });
        }
        return send(200, { results });
      }
      if (req.url === '/pull') {
        if (body.health && typeof body.health === 'object' && JSON.stringify(body.health).length < 4000) health.set(who.name, body.health);
        const since = Number(body.since) || 0;
        const wait = Math.min(Math.max(Number(body.wait) || 0, 0), 25) * 1000;
        const take = () => box(who.name).items.filter((e) => e.seq > since).slice(0, 200);
        let items = take();
        if (!items.length && wait) {
          await new Promise((resolve) => {
            const set = waiters.get(who.name) || new Set(); waiters.set(who.name, set);
            const done = () => { set.delete(done); clearTimeout(timer); resolve(); };
            const timer = setTimeout(done, wait);
            set.add(done); req.on('close', done);
          });
          items = take();
        }
        return send(200, { host: who.name, items, last: box(who.name).seq });
      }
      if (req.url === '/hosts') {
        return send(200, {
          you: who.name,
          hosts: Object.keys(cfg.hosts).map((n) => ({ host: n, last_seen: (lastSeen.get(n) || {}).at || null, online: !!lastSeen.get(n) && Date.now() - Date.parse(lastSeen.get(n).at) < 60e3, health: health.get(n) || null })),
        });
      }
      return send(404, { error: 'not found' });
    } catch (e) {
      return send(e.status || 500, { error: e.message });
    }
  });
  server.requestTimeout = 60e3; server.headersTimeout = 10e3;
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => { log(`hub listening on ${host}:${server.address().port}`); resolve(server); });
  });
}

// PowerShell firewall rule: only the listed machines may reach the hub port, on private networks.
function firewallCommand() {
  const c = loadCfg(); if (!c) throw new Error('no hub configured');
  const { port } = parseListen(c.listen);
  const ips = [...new Set(Object.values(c.hosts).flatMap((h) => h.ips || []))];
  const remote = ips.length ? ips.join(',') : 'LocalSubnet';
  return [
    'Remove-NetFirewallRule -DisplayName "agent-bridge hub" -ErrorAction SilentlyContinue',
    `New-NetFirewallRule -DisplayName "agent-bridge hub" -Direction Inbound -Protocol TCP -LocalPort ${port} -RemoteAddress ${remote} -Profile Private -Action Allow`,
  ].join('\n');
}

module.exports = { init, addHost, removeHost, serve, loadCfg, firewallCommand, parseListen, checkName };
