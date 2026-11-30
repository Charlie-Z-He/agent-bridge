'use strict';
// Gap 1 — recognising a Codex thread (managed channel, role mode). The Codex app gives its MCP servers
// no thread id, but it records every MCP tool call in the calling thread's own transcript: one
// event_msg / item_completed record with the thread id, the tool, its arguments and its full result,
// written when the call returns (measured 2026-11-29 on this machine: 949 of 949 bridge calls,
// record time = completed_at_ms + 0..3 ms; 22 with status "failed"; no thread split over files).
//
// So: a Codex thread's bridge_send / bridge_session_send is first HELD; the tool result is a pending id.
// Then the bridge looks in the transcript of the thread the caller named (my_session) for the app's
// record of exactly that call: item_completed, McpToolCall, server agent_bridge, same tool, same
// arguments, status completed, the pending id in the result, thread_id = the named thread. Found →
// the sender is that thread (verified), and the call runs now, through the normal role check (a Codex
// worker is verified as itself and then refused). Not found within the limit → kept back, listed in
// route-held.json, and the liaison and the Claude-side secretary get a notice; the sender is not woken.
// Each pending id is checked and run once. Only the app's structured records count, never text a model
// wrote. Limit as everywhere here: a process of the same Windows account can edit transcript files.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const store = require('./store');

const FILE = () => store.p('codex-pending.json');
const TOOLS = ['bridge_send', 'bridge_session_send'];
const limitMs = () => { try { const m = store.readJson(store.p('config.json'), {}).managedChannel; return (m && Number(m.codexVerifySeconds) > 0 ? Number(m.codexVerifySeconds) : 120) * 1000; } catch { return 120000; } };
const canon = (v) => (Array.isArray(v) ? v.map(canon) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon(v[k])])) : v);
const same = (a, b) => JSON.stringify(canon(a)) === JSON.stringify(canon(b));

// Hold a call; returns the tool result (it carries the pending id the app will record).
function hold(tool, args) {
  if (!TOOLS.includes(tool)) throw new Error(`${tool} is not held for verification`);
  const thread = args.my_session;
  if (!thread || !/^[0-9a-f-]{36}$/i.test(String(thread))) throw Object.assign(new Error('受控通道开启时，Codex 线程发信须在 my_session 里写明自己的线程号（桥接会到该线程的记录里核对这次调用）。'), { code: 'MANAGED_ROUTE' });
  const id = `pend_${crypto.randomBytes(12).toString('hex')}`;
  store.withLock('codex-pending', () => {
    const all = store.readJson(FILE(), []);
    const keep = all.filter(x => !['sent','refused','expired'].includes(x.state) || Date.now()-Date.parse(x.at)<7*864e5);
    if (keep.length >= 5000) throw Error('待核发信登记已满，请先核对存量');
    keep.push({ id, tool, thread: String(thread).toLowerCase(), args, at: store.now(), state: 'pending' });
    store.writeJsonAtomic(FILE(), keep);
  });
  return { status: 'held_for_verification', pending_id: id, note: '已收下，核实发信线程后投递（核不到则扣下并报联络线），不需要再发。' };
}

function threadFiles(thread) {
  const root = path.join(process.env.CODEX_HOME || path.join(require('os').homedir(), '.codex'), 'sessions');
  const out = [];
  const walk = (d) => { let es; try { es = fs.readdirSync(d, { withFileTypes: true }); } catch { return; } for (const e of es) { const f = path.join(d, e.name); if (e.isDirectory()) walk(f); else if (e.name.toLowerCase().endsWith(`${thread}.jsonl`)) out.push(f); } };
  walk(root);
  return out;
}
// The app's record of this call in the named thread's transcript, or null.
function findRecord(p, used) {
  for (const f of threadFiles(p.thread)) {
    let text; try { text = fs.readFileSync(f, 'utf8'); } catch { continue; }
    if (!text.includes(p.id)) continue;
    for (const line of text.split('\n')) {
      if (!line.includes(p.id) || !line.includes('"item_completed"')) continue;
      let j; try { j = JSON.parse(line); } catch { continue; }
      const pl = j && j.type === 'event_msg' && j.payload; const it = pl && pl.item;
      if (!pl || pl.type !== 'item_completed' || String(pl.thread_id || '').toLowerCase() !== p.thread) continue;
      if (!it || it.type !== 'McpToolCall' || it.server !== 'agent_bridge' || it.tool !== p.tool || it.status !== 'completed') continue;
      if (it.result?.isError || !it.id || used.has(it.id) || !same(it.arguments || {}, p.args)) continue;
      const texts = ((it.result && it.result.content) || []).filter((c) => c && c.type === 'text').map((c) => c.text);
      if (pl.completed_at_ms < Date.parse(p.at) || pl.completed_at_ms > Date.parse(p.at) + limitMs() ||
          !Number.isFinite(pl.completed_at_ms)) continue;
      if (!texts.some((t) => { try { const result=JSON.parse(t); return result.status === 'held_for_verification' && result.pending_id === p.id; } catch { return false; } })) continue;
      return { call_id: it.id, file: f };
    }
  }
  return null;
}

// Check held calls; run the verified ones once; keep back the expired ones. Returns counts.
async function tick(now = Date.now()) {
  const res = { verified: 0, refused: 0, expired: 0 };
  const due = [];
  store.withLock('codex-pending', () => {
    const all = store.readJson(FILE(), []);
    const used = new Set(all.filter((x) => x.call_id).map((x) => x.call_id));
    for (const p of all) {
      if (p.state === 'verified' && now-Date.parse(p.verified_at)>Math.max(limitMs(),600000)) {
        p.state='uncertain'; due.push(p); continue;
      }
      if (p.state !== 'pending') continue;
      const rec = findRecord(p, used);
      if (rec) { p.state = 'verified'; p.call_id = rec.call_id; p.verified_at = store.now(); used.add(rec.call_id); due.push(p); }
      else if (now - Date.parse(p.at) > limitMs()) { p.state = 'expired'; p.expired_at = store.now(); due.push(p); }
    }
    store.writeJsonAtomic(FILE(), all);
  });
  for (const p of due) {
    if (p.state === 'uncertain') { keptBack(p,'核实后未记下交接结果，请对账，禁止自动重发'); continue; }
    if (p.state === 'expired') { res.expired++; keptBack(p, '核不到该线程对这次调用的应用记录'); continue; }
    const args = { ...p.args }; delete args.wait_seconds;
    let outcome;
    try {
      const ctl = require('./controlled');
      if (!ctl.rolesOn() && !ctl.outboundOn()) throw new Error('角色模式与出站核实均已停用，待核调用不投递');
      const host = args.host && String(args.host).toLowerCase();
      if (host && host !== store.hostName()) {
        // to another machine: forwarded as the verified thread
        delete args.host; const a2 = { ...args }; delete a2.my_session;
        outcome = { ok: true, result: await require('./remote').call(host, p.tool, a2, { agent: 'codex', session: p.thread, verified: true }, 60) };
      } else {
        const t = require('./mcp').tools('codex', 'claude', { verifiedThread: p.thread }).find((x) => x.name === p.tool);
        outcome = { ok: true, result: await t.run(args) };
      }
      res.verified++;
    } catch (e) { outcome = { ok: false, error: e.message }; res.refused++; keptBack(p, e.message, { notify: false }); }
    store.withLock('codex-pending', () => {
      const all = store.readJson(FILE(), []);
      const x = all.find((y) => y.id === p.id); if (x) { x.state = outcome.ok ? 'sent' : 'refused'; x.outcome = outcome.ok ? { task_id: outcome.result && outcome.result.task_id, msg_id: outcome.result && outcome.result.id } : { error: outcome.error }; }
      store.writeJsonAtomic(FILE(), all);
    });
  }
  return res;
}
function keptBack(p, why, { notify = true } = {}) {
  try {
    store.withLock('route-held', () => {
      const h = store.readJson(store.p('route-held.json'), []);
      h.push({ pending: p.id, from: `codex:${p.thread}`, tool: p.tool, at: store.now(), why });
      store.writeJsonAtomic(store.p('route-held.json'), h.slice(-2000));
    });
  } catch {}
  if (!notify) return;
  // Not woken: the sender. Told: the liaison and the Claude-side secretary (fixed text, no message body).
  let d = {}; try { d = require('./expect').load(); } catch {}
  for (const to of [...new Set([d.notify_session, d.secretary].filter(Boolean))]) {
    try { store.sendMessage({ notice: true, from: 'codex', to: 'claude', to_session: to, thread: 'codex-verify', body: `Codex 线程 ${p.thread} 的发信 ${p.id} 未能核实，已扣下，未投递（${why}）。` }); } catch {}
  }
}

module.exports = { hold, tick, findRecord, threadFiles, TOOLS };
