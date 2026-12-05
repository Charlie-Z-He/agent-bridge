'use strict';
// Talk to a Google Antigravity conversation on this machine.
//
// Send: Antigravity ships its own CLI, `language_server.exe agentapi send-message <conversation> <text>`.
// It talks to the running Antigravity daemon, which writes its address and a local CSRF token to
// ~/.gemini/antigravity/daemon/hub_<port>.json (both change when Antigravity restarts). The token is
// passed to the child process only and never logged or returned. The message reaches the
// conversation as a system message (it shows "sender=system").
//
// Read: each conversation is a SQLite file ~/.gemini/antigravity/conversations/<id>.db opened
// read-only. Steps are protobuf blobs; the text sits at fixed field paths (checked on Antigravity
// language server 2.37.0, 2026-12-03 — undocumented, may change):
//   step_type 14 user input        -> 19.2
//   step_type 101 system message   -> 114.2.10.1  (what agentapi send-message delivers)
//   step_type 15 model response    -> 20.1  (20.3 is the model's own thinking summary, not returned)
// Tool results are stored encrypted or compressed and are not read.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

const store = require('./store');

// AGENT_BRIDGE_ANTIGRAVITY_ROOT / AGENT_BRIDGE_ANTIGRAVITY_LS: other locations (tests, other installs).
const ROOT = () => process.env.AGENT_BRIDGE_ANTIGRAVITY_ROOT || path.join(os.homedir(), '.gemini', 'antigravity');
const CONF = () => store.p('antigravity.json');      // aliases, in the bridge's own data directory
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NAME = /^[a-z0-9][\w.-]{0,39}$/i;

function exe() {
  const local = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const p = process.env.AGENT_BRIDGE_ANTIGRAVITY_LS || path.join(local, 'Programs', 'Antigravity', 'resources', 'bin', 'language_server.exe');
  if (!fs.existsSync(p)) throw Error(`Antigravity not found at ${p}`);
  return p;
}

function daemon() {
  const dir = path.join(ROOT(), 'daemon');
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => /^hub_\d+\.json$/.test(f)) : [];
  if (!files.length) throw Error('Antigravity is not running (no daemon/hub_*.json); open the Antigravity app first');
  const newest = files.map((f) => path.join(dir, f)).sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0];
  let j = null; try { j = JSON.parse(fs.readFileSync(newest, 'utf8')); } catch {}
  if (!j || !Number.isInteger(Number(j.httpPort)) || typeof j.csrfToken !== 'string' || !j.csrfToken) throw Error(`unexpected daemon file ${path.basename(newest)}`);
  return { address: `127.0.0.1:${j.httpPort}`, token: j.csrfToken };
}

// Registered names: only plain names mapping to a uuid (anything else in the file is ignored).
function aliases() {
  const raw = store.readJson(CONF(), {}).aliases;
  const out = {};
  if (raw && typeof raw === 'object') for (const [k, v] of Object.entries(raw)) if (NAME.test(k) && typeof v === 'string' && ID.test(v)) out[k.toLowerCase()] = v.toLowerCase();
  return out;
}

function setAlias(name, id) {
  const n = String(name || '').trim().toLowerCase();
  if (!NAME.test(n) || ID.test(n)) throw Error('alias must be a short plain name (letters, digits, . _ -), not a uuid');
  if (!ID.test(String(id || ''))) throw Error('conversation id must be a uuid');
  return store.withLock('antigravity', () => {
    const c = store.readJson(CONF(), {});
    c.aliases = { ...aliases(), [n]: String(id).toLowerCase() };
    store.writeJsonAtomic(CONF(), c);
    return { alias: n, conversation: String(id).toLowerCase() };
  });
}

function resolve(target) {
  const t = String(target || '').trim();
  if (ID.test(t)) return t.toLowerCase();
  const all = aliases();
  const id = Object.hasOwn(all, t.toLowerCase()) ? all[t.toLowerCase()] : null;
  if (!id) throw Error(`unknown Antigravity conversation "${t}" (give a uuid or a registered alias: ${Object.keys(aliases()).join(', ') || 'none'})`);
  return id;
}

function agentapi(args) {
  const d = daemon(); const bin = exe();
  return new Promise((ok, no) => {
    execFile(bin, ['agentapi', ...args], {
      windowsHide: true, timeout: 60000, maxBuffer: 4 << 20,
      env: { ...process.env, ANTIGRAVITY_LS_ADDRESS: d.address, ANTIGRAVITY_CSRF_TOKEN: d.token },
    }, (err, stdout, stderr) => {
      let j = null;
      try { j = JSON.parse(stdout); } catch {}
      if (j && j.error) return no(Error(`agentapi: ${j.error}`));
      // never echo the token, even if the CLI printed it
      if (err && !j) return no(Error(`agentapi failed: ${String(stderr || err.message).split(d.token).join('***').slice(0, 300)}`));
      ok(j);
    });
  });
}

// --- minimal protobuf walk -------------------------------------------------------------------
function varint(b, i) {
  let r = 0, m = 1;
  for (;;) {
    if (i >= b.length) throw 0;
    const x = b[i++];
    r += (x & 127) * m; m *= 128;
    if (!(x & 128)) return [r, i];
    if (m > 2 ** 63) throw 0;
  }
}
function fields(b) {
  const out = [];
  let i = 0;
  while (i < b.length) {
    let k; [k, i] = varint(b, i);
    const f = Math.floor(k / 8), w = k % 8;
    if (f === 0) throw 0;
    if (w === 0) [, i] = varint(b, i);
    else if (w === 1) i += 8;
    else if (w === 5) i += 4;
    else if (w === 2) { let l; [l, i] = varint(b, i); if (i + l > b.length) throw 0; out.push([f, b.subarray(i, i + l)]); i += l; }
    else throw 0;
  }
  if (i !== b.length) throw 0;
  return out;
}
function at(b, pathNums) {
  let cur = [b];
  for (const n of pathNums) {
    const next = [];
    for (const c of cur) { let fs_; try { fs_ = fields(c); } catch { continue; } for (const [f, v] of fs_) if (f === n) next.push(v); }
    cur = next;
    if (!cur.length) return null;
  }
  const s = Buffer.from(cur[0]).toString('utf8');
  return s.includes('�') ? null : s;
}
const KINDS = { 14: ['user', [19, 2]], 101: ['system', [114, 2, 10, 1]], 15: ['assistant', [20, 1]] };

function convFile(id) {
  const file = path.join(ROOT(), 'conversations', `${id}.db`);
  if (!fs.existsSync(file)) throw Error(`no conversation file for ${id}`);
  return file;
}

function read(target, { after = -1, last = 6 } = {}) {
  const id = resolve(target);
  after = Number.isFinite(Number(after)) ? Math.trunc(Number(after)) : -1;
  last = Math.max(1, Math.min(Number.isFinite(Number(last)) ? Math.trunc(Number(last)) : 6, 200));
  const file = convFile(id);
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const rows = db.prepare('SELECT idx, step_type, status, step_payload FROM steps WHERE idx > ? ORDER BY idx').all(after);
    const msgs = [];
    for (const r of rows) {
      const k = KINDS[r.step_type];
      if (!k || !r.step_payload) continue;
      const text = at(Buffer.from(r.step_payload), k[1]);
      if (text) msgs.push({ idx: r.idx, role: k[0], status: r.status, text });
    }
    const maxIdx = rows.length ? rows[rows.length - 1].idx : after;
    return { conversation: id, last_idx: maxIdx, messages: after >= 0 ? msgs : msgs.slice(-last) };
  } finally { db.close(); }
}

function lastIdx(id) {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(convFile(id), { readOnly: true });
  try { const r = db.prepare('SELECT MAX(idx) AS m FROM steps').get(); return r && r.m != null ? r.m : -1; } finally { db.close(); }
}

// Send, then (wait_seconds > 0) poll the conversation until a model response newer than the send appears.
async function send(target, text, { wait_seconds = 0 } = {}) {
  const id = resolve(target);
  if (!String(text || '').trim()) throw Error('empty message');
  const before = lastIdx(id);
  await module.exports._agentapi(['send-message', id, String(text)]);
  const res = { conversation: id, sent: true, after_idx: before, reply: null };
  const waitS = Math.max(0, Math.min(Number(wait_seconds) || 0, 600));
  const deadline = Date.now() + waitS * 1000;
  // An answer may still be streaming: return it once it is unchanged between two polls.
  let seen = null;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, module.exports._pollMs));
    const r = read(id, { after: before });
    const ans = r.messages.filter((m) => m.role === 'assistant');
    if (!ans.length) continue;
    const text = ans.map((m) => m.text).join('\n\n');
    if (text === seen) { res.reply = text; res.last_idx = r.last_idx; break; }
    seen = text;
  }
  if (!res.reply && seen) { res.partial = seen; }
  if (!res.reply && wait_seconds) res.note = `no reply yet; read later with after=${before}`;
  return res;
}

module.exports = { send, read, setAlias, aliases, resolve, _agentapi: agentapi, _pollMs: 5000, _fields: fields };
