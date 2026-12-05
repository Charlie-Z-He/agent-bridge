'use strict';
// Controlled continuation notes (src/channel-note.js): checked read-only against the bound control DB,
// delivered once into the worker's Codex queue, idempotent per sequence, never re-sent when the outcome
// is unknown, refused for wrong sender / line / closed or reported dispatch / stop / tampered text.
const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-channel-note-'));
const home = path.join(root, '.agent-bridge');
process.env.AGENT_BRIDGE_HOME = home; process.env.CODEX_HOME = path.join(root, 'codex'); process.env.CLAUDE_CONFIG_DIR = path.join(root, 'claude');
const sha = (s) => crypto.createHash('sha256').update(s, 'utf8').digest('hex');
try {
  fs.mkdirSync(path.join(home, 'tasks'), { recursive: true });
  const { DatabaseSync } = require('node:sqlite');
  const LIAISON = 'claude:liaison-1'; const LINE = 'codex:worker-1'; const OTHER = 'codex:worker-2';
  const policyFile = path.join(root, 'policy.json');
  const policyBytes = JSON.stringify({ bridge_tasks: path.join(home, 'tasks'), collaboration: { liaison: LIAISON, secretary: 'claude:sec' },
    roles: { [LIAISON]: 'hub', [LINE]: 'worker', [OTHER]: 'worker', 'claude:sec': 'service' } });
  fs.writeFileSync(policyFile, policyBytes);
  const dbFile = path.join(root, 'control.sqlite');
  const db = new DatabaseSync(dbFile);
  db.exec(`CREATE TABLE meta(k TEXT PRIMARY KEY, v TEXT); CREATE TABLE history(seq INTEGER PRIMARY KEY, kind TEXT, item TEXT, detail TEXT);
    CREATE TABLE jobs(id TEXT PRIMARY KEY, line TEXT, state TEXT, bridge TEXT, token TEXT, attempt INTEGER, body TEXT);
    CREATE TABLE reports(job TEXT); CREATE TABLE controls(scope TEXT PRIMARY KEY, seq INTEGER);`);
  db.prepare('INSERT INTO meta VALUES (?,?),(?,?)').run('policy', policyFile, 'digest', sha(policyBytes));
  db.prepare("INSERT INTO jobs(id,line,state) VALUES ('d-open',?,'delivered'),('d-closed',?,'reported'),('d-rep',?,'delivered')").run(LINE, LINE, LINE);
  db.prepare("INSERT INTO reports VALUES ('d-rep')").run();
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ managedChannel: { config: path.join(root, 'runtime.json'), lines: [LINE], rolesEnabled: true } }));
  fs.writeFileSync(path.join(root, 'runtime.json'), JSON.stringify({ python: process.execPath, script: process.execPath, db: dbFile }));

  let seq = 100;
  function intent(dispatch, text, { line = LINE, sender = LIAISON } = {}) {
    seq += 1; const proof = crypto.randomBytes(32).toString('hex');
    db.prepare('INSERT INTO history VALUES (?,?,?,?)').run(seq, 'continuation-note', dispatch, JSON.stringify({ sender, line, text, proof_sha256: sha(proof) }));
    const message = `【受控续做说明｜来源 ${sender}｜原单 ${dispatch}｜控制库序号 ${seq}】\n${text}`;
    return { protocol: 'controlled-continuation-v1', dispatch_id: dispatch, sequence: seq, sender, line, message, sha256: sha(message), proof };
  }
  const cn = require('../src/channel-note');
  let queued = []; let session = { id: 'worker-1', delivery: 'queue', busy: false };
  cn._deps.sessionInfo = () => session;
  cn._deps.queue = (id, message) => { queued.push({ id, message }); return { status: 0, stdout: `Queued message q-${queued.length} for thread ${id}.\n`, stderr: '' }; };

  assert.deepEqual(cn.capabilities(), { protocol: 'controlled-continuation-v1' });

  // normal delivery, exact text, receipt
  const p1 = intent('d-open', '环境已恢复，请按原单继续。');
  const a1 = cn.deliver(p1);
  assert.equal(a1.status, 'accepted'); assert.equal(a1.receipt_id, 'codex-queue:q-1');
  assert.equal(a1.sequence, p1.sequence); assert.equal(a1.sha256, p1.sha256); assert.equal(a1.line, LINE);
  assert.equal(queued.length, 1); assert.equal(queued[0].id, 'worker-1'); assert.equal(queued[0].message, p1.message);
  assert.ok(!('proof' in a1));
  // idempotent: same sequence again → same receipt, no second queue write
  assert.equal(cn.deliver(p1).receipt_id, 'codex-queue:q-1'); assert.equal(queued.length, 1);
  assert.equal(cn.receipt(dbFile, p1.sequence).status, 'accepted');
  assert.ok(!fs.readFileSync(path.join(home, 'channel-notes.json'), 'utf8').includes(p1.proof), 'proof never stored');

  const refuses = (p, re) => { const n = queued.length; assert.throws(() => cn.deliver(p), re); assert.equal(queued.length, n, 'nothing queued'); };
  // tampered message / digest / proof / sender / line / extra field
  { const p = intent('d-open', '原阻塞已解除，请按原单继续。'); refuses({ ...p, message: p.message + '再加一句', sha256: sha(p.message + '再加一句') }, /exact recorded note/); }
  { const p = intent('d-open', '原阻塞已解除，请按原单继续。'); refuses({ ...p, sha256: 'a'.repeat(64) }, /digest mismatch/); }
  { const p = intent('d-open', '原阻塞已解除，请按原单继续。'); refuses({ ...p, proof: 'b'.repeat(64) }, /proof/); }
  { const p = intent('d-open', '原阻塞已解除，请按原单继续。', { sender: 'claude:someone-else' }); refuses(p, /main liaison/); }
  { const p = intent('d-open', '原阻塞已解除，请按原单继续。', { line: OTHER }); refuses(p, /line mismatch/); }
  { const p = intent('d-open', '原阻塞已解除，请按原单继续。'); refuses({ ...p, extra: 1 }, /unexpected packet fields/); }
  // closed or already reported dispatch, unknown sequence
  refuses(intent('d-closed', '原阻塞已解除，请按原单继续。'), /not open/);
  refuses(intent('d-rep', '原阻塞已解除，请按原单继续。'), /already has a report/);
  { const p = intent('d-open', '原阻塞已解除，请按原单继续。'); refuses({ ...p, sequence: 99999 }, /no recorded continuation intent/); }
  // stopped line
  db.prepare("INSERT INTO controls VALUES (?, 1)").run(LINE);
  refuses(intent('d-open', '原阻塞已解除，请按原单继续。'), /stopped/);
  db.prepare('DELETE FROM controls').run();

  // busy thread → not-written, nothing queued, recorded
  session = { id: 'worker-1', delivery: 'queue', busy: true };
  { const p = intent('d-open', '原阻塞已解除，请按原单继续。'); const n = queued.length; const a = cn.deliver(p);
    assert.equal(a.status, 'not-written'); assert.equal(queued.length, n); assert.equal(cn.deliver(p).status, 'not-written'); }
  session = { id: 'worker-1', delivery: 'queue', busy: false };

  // queue call with unknown outcome → throws, and the same sequence is never re-sent
  { const p = intent('d-open', '原阻塞已解除，请按原单继续。');
    const ok = cn._deps.queue; cn._deps.queue = (id, m) => { queued.push({ id, m }); return { status: 1, stdout: '', stderr: 'boom' }; };
    assert.throws(() => cn.deliver(p), /outcome unknown/);
    cn._deps.queue = ok; const n = queued.length;
    assert.throws(() => cn.deliver(p), /unknown outcome; reconcile/); assert.equal(queued.length, n, 'no blind resend'); }

  // a sequence already used for another note cannot be reused for different text
  { const p = intent('d-open', '原阻塞已解除，请按原单继续。'); cn.deliver(p);
    const other = { ...p, message: p.message.replace('原阻塞已解除', '环境已恢复'), }; other.sha256 = sha(other.message);
    assert.throws(() => cn.deliver(other)); }

  // a worker line registered through a Luna opening (not listed in policy roles) is delivered to;
  // a line that is in neither place is refused before anything is written
  { const OPENED = 'codex:worker-opened'; const UNKNOWN = 'codex:worker-unknown';
    db.prepare("INSERT INTO jobs(id,line,state) VALUES ('d-opened',?,'delivered'),('d-unknown',?,'delivered')").run(OPENED, UNKNOWN);
    refuses(intent('d-opened', '环境已恢复，请按原单继续。', { line: OPENED }), /not a registered worker line/);
    db.exec('CREATE TABLE openings(id TEXT PRIMARY KEY, target TEXT)');
    db.prepare('INSERT INTO openings VALUES (?,?)').run('open-1', OPENED);
    session = { id: 'worker-opened', delivery: 'queue', busy: false };
    const n = queued.length; const a = cn.deliver(intent('d-opened', '环境已恢复，请按原单继续。', { line: OPENED }));
    assert.equal(a.status, 'accepted'); assert.equal(queued.length, n + 1); assert.equal(queued[n].id, 'worker-opened');
    refuses(intent('d-unknown', '环境已恢复，请按原单继续。', { line: UNKNOWN }), /not a registered worker line/); }

  db.close();
  console.log('PASS: continuation notes are checked against the control DB, queued once with a receipt, idempotent per sequence, never re-sent after an unknown outcome, refused on any mismatch');
} catch (e) { console.error(e); process.exitCode = 1; }
