'use strict';
// Controlled continuation notes (protocol controlled-continuation-v1).
//
// The control script (checks/channel_note.py in the docs repo) records the liaison's intent in the
// bound control DB (history kind 'continuation-note', with proof_sha256), then — still inside its own
// write transaction — calls `agent-bridge channel-note-capabilities` and `agent-bridge channel-note`
// with a packet on stdin. This side re-checks everything read-only against that DB, delivers the exact
// message into the worker's Codex native queue once, and answers with a receipt. It never writes the
// control DB, never delivers later in the background, and never sends the same sequence twice:
// a local record per (control DB, sequence) is written BEFORE the side effect.
//
// Only Codex worker lines are delivered to. Claude lines answer "not-written" (no listener receipt
// path for notes yet) — with nothing written anywhere.
const fs = require('fs');
const crypto = require('node:crypto');
const { spawnSync } = require('child_process');
const store = require('./store');
const control = require('./controlled');
const transcripts = require('./transcripts');

const PROTOCOL = 'controlled-continuation-v1';
const KIND = 'continuation-note';
const FIELDS = ['protocol', 'dispatch_id', 'sequence', 'sender', 'line', 'message', 'sha256', 'proof'];
const RECORDS = 'channel-notes.json';

const sha = (s) => crypto.createHash('sha256').update(s, 'utf8').digest('hex');

// Replaceable in tests only (test/channel-note.js): how the target thread is read and queued into.
const deps = {
  sessionInfo: (id) => transcripts.sessionInfo('codex', { id }),
  queue: (id, message) => {
    const bin = store.config().codex?.bin;
    if (!bin || store.needsShell(bin)) return { skip: 'codex queue needs an executable path' };
    return spawnSync(bin, ['queue', '--thread', id, '--message', message], { encoding: 'utf8', windowsHide: true, timeout: 15000 });
  },
};

function capabilities() { return { protocol: PROTOCOL }; }

function readRecords() { return store.readJson(store.p(RECORDS), {}); }
function key(db, seq) { return `${db}#${seq}`; }

function ack(p, status, extra = {}) {
  return { protocol: PROTOCOL, dispatch_id: p.dispatch_id, sequence: p.sequence, line: p.line, sha256: p.sha256, status, ...extra };
}

// Everything that must hold before anything is written. Throws on any mismatch (the control script
// then records "交接不确定"/"未投递" as it sees fit; nothing has happened here).
function verify(p) {
  if (!p || typeof p !== 'object' || Array.isArray(p)) throw Error('packet must be a JSON object');
  const extra = Object.keys(p).filter((k) => !FIELDS.includes(k));
  if (extra.length) throw Error('unexpected packet fields: ' + extra.join(','));
  if (p.protocol !== PROTOCOL) throw Error('protocol mismatch');
  if (!Number.isInteger(p.sequence) || p.sequence <= 0) throw Error('sequence must be a positive integer');
  for (const k of ['dispatch_id', 'sender', 'line', 'message', 'sha256', 'proof'])
    if (typeof p[k] !== 'string' || !p[k]) throw Error('missing ' + k);
  if (!/^[a-f0-9]{64}$/.test(p.sha256) || !/^[a-f0-9]{64}$/.test(p.proof)) throw Error('bad digest or proof format');
  if (sha(p.message) !== p.sha256) throw Error('message digest mismatch');
  const cfg = control.runtime();
  if (!cfg) throw Error('managed channel is not configured');
  const checked = control.readDbFor(cfg.db, (db, policy) => {
    const liaison = policy.collaboration?.liaison;
    if (p.sender !== liaison || !String(liaison).startsWith('claude:')) throw Error('sender is not the bound main liaison');
    // A worker is either listed in the policy roles or registered through a Luna opening (same rule as
    // controlled.wakeJob and the control script's role()).
    const worker = policy.roles?.[p.line] === 'worker' ||
      (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='openings'").get() &&
       db.prepare('SELECT 1 FROM openings WHERE target=?').get(p.line));
    if (!worker) throw Error('target is not a registered worker line');
    const h = db.prepare('SELECT kind,item,detail FROM history WHERE seq=?').get(p.sequence);
    if (!h || h.kind !== KIND || h.item !== p.dispatch_id) throw Error('no recorded continuation intent at this sequence');
    let d; try { d = JSON.parse(h.detail); } catch { throw Error('unreadable intent'); }
    if (d.sender !== p.sender || d.line !== p.line || typeof d.text !== 'string') throw Error('intent does not match the packet');
    if (sha(p.proof) !== d.proof_sha256) throw Error('proof does not match the recorded intent');
    const message = `【受控续做说明｜来源 ${d.sender}｜原单 ${p.dispatch_id}｜控制库序号 ${p.sequence}】\n${d.text}`;
    if (message !== p.message) throw Error('message is not the exact recorded note');
    const job = db.prepare('SELECT line,state FROM jobs WHERE id=?').get(p.dispatch_id);
    if (!job || job.line !== p.line) throw Error('original dispatch / line mismatch');
    if (job.state !== 'delivered') throw Error('original dispatch is not open (state ' + job.state + ')');
    if (db.prepare('SELECT 1 FROM reports WHERE job=?').get(p.dispatch_id)) throw Error('original dispatch already has a report');
    if (db.prepare("SELECT 1 FROM controls WHERE scope IN ('*',?,?)").get(p.line, p.sender)) throw Error('line or liaison is stopped');
    return true;
  });
  return { cfg, ok: checked };
}

function deliver(p) {
  const { cfg } = verify(p);
  const k = key(cfg.db, p.sequence);
  // Idempotent per (control DB, sequence): a recorded outcome is returned as it is; a record left in
  // "sending" (crash or lost answer after the side effect may have happened) is never re-sent.
  const prior = readRecords()[k];
  if (prior) {
    if (prior.sha256 !== p.sha256 || prior.dispatch_id !== p.dispatch_id || prior.line !== p.line)
      throw Error('sequence already used for a different note');
    if (prior.status === 'accepted') return ack(p, 'accepted', { receipt_id: prior.receipt_id });
    if (prior.status === 'not-written') return ack(p, 'not-written', { reason: prior.reason });
    throw Error('earlier attempt for this sequence has an unknown outcome; reconcile, do not resend');
  }
  const record = (patch) => store.withLock('channel-notes', () => {
    const all = readRecords();
    all[k] = { ...(all[k] || {}), ...patch, at: store.now() };
    store.writeJsonAtomic(store.p(RECORDS), all);
  });
  const base = { dispatch_id: p.dispatch_id, sequence: p.sequence, line: p.line, sha256: p.sha256, db: cfg.db };
  const notWritten = (reason) => { record({ ...base, status: 'not-written', reason }); return ack(p, 'not-written', { reason }); };

  const pl = control.parseLine(p.line);
  if (!pl || p.line !== `${pl.agent}:${pl.id}`) return notWritten('line not in qualified form');
  if (pl.agent !== 'codex') return notWritten('Claude lines have no note delivery path yet');
  let s;
  try { s = deps.sessionInfo(pl.id); } catch (e) { return notWritten('target session not found'); }
  if (!s || s.id !== pl.id || s.delivery !== 'queue') return notWritten('target is not an exact desktop queue thread');
  if (s.busy || s.open_turn) return notWritten('target thread is busy');
  record({ ...base, status: 'sending' });
  const r = deps.queue(pl.id, p.message);
  if (r && r.skip) {   // refused before spawning anything: nothing written
    record({ ...base, status: 'not-written', reason: r.skip });
    return ack(p, 'not-written', { reason: r.skip });
  }
  const out = `${r.stdout || ''}${r.stderr || ''}`;
  const m = /Queued message ([A-Za-z0-9_.:-]{1,120}) for thread ([\w-]+)/.exec(out);
  if (r.error || r.status !== 0 || !m || m[2] !== pl.id) {
    // The queue call may or may not have written: leave "sending" in place (no resend) and fail.
    record({ ...base, status: 'sending', error: String(r.error?.message || out || r.status).slice(0, 300) });
    throw Error('codex queue outcome unknown; reconcile by sequence');
  }
  const receipt = `codex-queue:${m[1]}`;
  record({ ...base, status: 'accepted', receipt_id: receipt });
  return ack(p, 'accepted', { receipt_id: receipt });
}

// Local delivery record for a sequence (for reconciliation).
function receipt(db, seq) {
  return readRecords()[key(db, seq)] || null;
}

module.exports = { capabilities, verify, deliver, receipt, PROTOCOL, _deps: deps };
