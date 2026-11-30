'use strict';
const testTree = require('./process-tree-fixture')();
Object.assign(process.env, testTree);
// S3 / P1-1..P1-4 / P2-1: controlled hand-off into a Claude conversation. A Python stand-in for
// channel_control.py (bridge-check / bridge-handoff; intent + attempt persisted in a SQLite jobs
// table like the real one) calls the real adapter (bin/claude-queue.cmd) and verifies receipts with
// its own HMAC code (claude-read-v1). Conversations: test/lib-conversation.js topology.
const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
const assert = require('node:assert/strict');
const { spawnSync, spawn } = require('node:child_process');
const crypto = require('node:crypto');
const { setup, conversation } = require('./lib-conversation');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-claude-queue-test-'));
const BIN = path.resolve(__dirname, '../bin/agent-bridge.js');
const CMD = path.resolve(__dirname, '../bin/claude-queue.cmd');
const S = 'dddddddd-0000-4000-8000-0000000000d4';     // the managed Claude worker conversation
const SEC = 'eeeeeeee-0000-4000-8000-0000000000e5';   // the secretary
const home = path.join(root, 'ab'); const claudeDir = path.join(root, 'claude');
const env = { ...testTree, SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, PATHEXT: process.env.PATHEXT, AGENT_BRIDGE_HOME: home, CODEX_HOME: path.join(root, 'codex'), CLAUDE_CONFIG_DIR: claudeDir, AGENT_BRIDGE_DEPTH: '0' };
Object.assign(process.env, { AGENT_BRIDGE_HOME: home, CLAUDE_CONFIG_DIR: claudeDir, CODEX_HOME: env.CODEX_HOME });
const convs = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(pred, what, ms = 90000) { const end = Date.now() + ms; while (Date.now() < end) { const v = pred(); if (v) return v; await sleep(250); } throw new Error(`timed out: ${what}`); }

(async () => {
  try {
    fs.mkdirSync(path.join(home, 'tasks'), { recursive: true });
    const pdir = path.join(claudeDir, 'projects', 'p'); fs.mkdirSync(pdir, { recursive: true });
    const tfile = path.join(pdir, `${S}.jsonl`);
    const quiet = () => { fs.writeFileSync(tfile, JSON.stringify({ type: 'user', sessionId: S, cwd: root, entrypoint: 'claude-desktop', message: { role: 'user', content: 'hi' }, timestamp: '2000-01-01T00:00:00Z' }) + '\n'); const old = new Date(Date.now() - 3600e3); fs.utimesSync(tfile, old, old); };
    quiet();
    fs.writeFileSync(path.join(pdir, `${SEC}.jsonl`), JSON.stringify({ type: 'user', sessionId: SEC, cwd: root, message: { role: 'user', content: 'hi' }, timestamp: '2000-01-01T00:00:00Z' }) + '\n');
    const key = path.join(root, 'claude-read.key'); fs.writeFileSync(key, crypto.randomBytes(32));
    const db = path.join(root, 'control.db');
    const py = spawnSync('python', ['-c', 'import sys;print(sys.executable)'], { encoding: 'utf8' }).stdout.trim();
    const ctl = path.join(root, 'control_stub.py');
    fs.writeFileSync(ctl, `
import sys, json, sqlite3, subprocess, os, hashlib, hmac, secrets, argparse
p = argparse.ArgumentParser(); p.add_argument("--db"); p.add_argument("action"); p.add_argument("--bin"); p.add_argument("--task"); a = p.parse_args()
c = sqlite3.connect(a.db, isolation_level=None, timeout=30)
HEADER = "[受控文件派工 {}]\\n这是一条按已核用户授权转交的工作单。请用固定文件回报。\\n"
def text(j, attempt): return HEADER.format(j["id"]) + json.dumps(json.loads(j["body"]) | {"delivery_attempt": attempt}, ensure_ascii=False, sort_keys=True, separators=(",", ":")) + "\\n"
def job(id_):
    r = c.execute("select id,line,state,bridge,token,attempt,body from jobs where id=?", (id_,)).fetchone()
    return dict(zip(["id","line","state","bridge","token","attempt","body"], r))
def verify(task_id, j):
    t = json.load(open(os.path.join(${JSON.stringify(path.join(home, 'tasks'))}, task_id + ".json"), encoding="utf8"))
    d = t["dispatch"]
    fields = ["claude-read-v1", task_id, j["id"], j["line"], j["attempt"], hashlib.sha256(text(j, j["attempt"]).encode()).hexdigest(), d["reader"], d["reader_pid"], d["read_at"]]
    raw = json.dumps(fields, ensure_ascii=False, separators=(",", ":")).encode()
    return d.get("reader") == j["line"].split(":", 1)[1] and hmac.compare_digest(hmac.new(open(${JSON.stringify(key)}, "rb").read(), raw, "sha256").hexdigest(), d.get("read_mac", ""))
if a.action == "bridge-check": print(json.dumps({"eligible": True})); sys.exit(0)
if a.action == "bridge-route": print(json.dumps({"allowed": True})); sys.exit(0)  # this test is about hand-offs, not roles
if a.action == "verify":
    j = job(c.execute("select id from jobs where bridge=?", (a.task,)).fetchone()[0])
    try: ok = verify(a.task, j)
    except Exception: ok = False
    print(json.dumps({"ok": ok})); sys.exit(0)
if a.action == "bridge-handoff":
    pk = json.load(sys.stdin); attempt = secrets.token_hex(8)
    c.execute("update jobs set state='intent', attempt=?, bridge=? where id=?", (attempt, pk["task_id"], pk["id"]))
    j = job(pk["id"])
    rc = subprocess.run([a.bin, "queue", "--session", pk["line"].split(":", 1)[1]], input=text(j, attempt).encode(), capture_output=True, timeout=40,
                        env=os.environ | {"CHANNEL_BRIDGE_TASK_ID": pk["task_id"]}).returncode
    open(${JSON.stringify(path.join(root, 'adapter-codes.log'))}, "a").write(str(rc) + "\\n")
    if os.environ.get("STUB_CRASH_AFTER_SEND"): sys.exit(3)
    if rc == 75: c.execute("update jobs set state='bridged', attempt=null where id=?", (pk["id"],)); print(json.dumps({"id": pk["id"], "state": "bridged", "retryable": True})); sys.exit(0)
    if rc == 0 and verify(pk["task_id"], job(pk["id"])): c.execute("update jobs set state='delivered' where id=?", (pk["id"],)); print(json.dumps({"id": pk["id"], "state": "delivered"})); sys.exit(0)
    c.execute("update jobs set state='uncertain' where id=?", (pk["id"],)); print(json.dumps({"id": pk["id"], "state": "uncertain", "retryable": False})); sys.exit(0)
`);
    const { DatabaseSync } = require('node:sqlite');
    const d0 = new DatabaseSync(db);
    require('./lib-conversation').pinTaskDirectory(d0,root,home);
    d0.exec('CREATE TABLE jobs (id TEXT PRIMARY KEY, line TEXT, state TEXT, bridge TEXT, token TEXT, attempt TEXT, body TEXT); CREATE TABLE controls (seq INTEGER, scope TEXT PRIMARY KEY, words TEXT, at TEXT);');
    d0.close();
    const sql = (q, ...args) => { const d = new DatabaseSync(db); try { return d.prepare(q).run(...args); } finally { d.close(); } };
    fs.writeFileSync(path.join(root, 'runtime.json'), JSON.stringify({ python: py, script: ctl, db, claude_queue_bin: CMD, claude_read_key: key }));
    const apps = setup(root);
    fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ managedChannel: { config: path.join(root, 'runtime.json'), lines: [], rolesEnabled: true, trustedClaudeParents: [apps.desktop] } }));
    const st = require('../src/store'); const cq = require('../src/claude-queue');
    const msgs = () => (fs.existsSync(path.join(home, 'messages.jsonl')) ? fs.readFileSync(path.join(home, 'messages.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : []);
    const codes = () => (fs.existsSync(path.join(root, 'adapter-codes.log')) ? fs.readFileSync(path.join(root, 'adapter-codes.log'), 'utf8').trim().split(/\s+/).filter(Boolean) : []);
    const HEADER = (id) => `[受控文件派工 ${id}]\n这是一条按已核用户授权转交的工作单。请用固定文件回报。\n`;
    // a controlled job + bridge task, as channel_control.py send / channel-enqueue leave them
    const makeJob = (id) => {
      const token = crypto.randomBytes(12).toString('hex');
      sql("INSERT INTO jobs (id,line,state,token,body) VALUES (?,?,'bridged',?,?)", id, `claude:${S}`, token, JSON.stringify({ id, instruction: `按规格完成第一节（${id}），用固定文件回报。` }));
      const t = st.createTask({ from: 'claude', to: 'claude', title: 'c', details: `Controlled file dispatch ${id}`, mode: 'session' });
      st.updateTask(t.id, (x) => { x.session = { id: S, delivery: 'listen' }; x.controlled = { id, tokenHash: crypto.createHash('sha256').update(token).digest('hex'), line: `claude:${S}` }; x.no_reply_relay = true; x.queued = true; x.dequeued = true; x.merge = false; x.thread = id; });
      sql('UPDATE jobs SET bridge=? WHERE id=?', t.id, id);
      return t.id;
    };
    // put a job into "intent" with an attempt (what bridge-handoff does before calling the adapter) → the body
    const intent = (id, attempt) => { sql("UPDATE jobs SET state='intent', attempt=? WHERE id=?", attempt, id); return HEADER(id) + JSON.stringify({ delivery_attempt: attempt, id, instruction: `按规格完成第一节（${id}），用固定文件回报。` }) + '\n'; };
    const adapter = (taskId, body, extraEnv = {}) => spawnSync('cmd.exe', ['/d', '/c', CMD, 'queue', '--session', S], { env: { ...env, CHANNEL_BRIDGE_TASK_ID: taskId, ...extraEnv }, input: body, encoding: 'utf8', timeout: 90000 });
    const adapterAsync = (taskId, body) => new Promise((res) => { const p = spawn('cmd.exe', ['/d', '/c', CMD, 'queue', '--session', S], { env: { ...env, CHANNEL_BRIDGE_TASK_ID: taskId } }); p.stdin.end(body); p.on('exit', (code) => res(code)); });
    const runTask = (id, extraEnv = {}) => spawnSync(process.execPath, [BIN, 'run-task', id], { env: { ...env, ...extraEnv }, encoding: 'utf8', timeout: 180000 });
    const listener = () => st.listListeners('claude').find((l) => l.session === S);
    const verify = (t) => JSON.parse(spawnSync(py, [ctl, '--db', db, 'verify', '--task', t], { encoding: 'utf8' }).stdout).ok;
    const ofTask = (t) => msgs().filter((m) => m.task_id === t);

    // 1 nobody listens → 75, nothing written
    const t1 = makeJob('D-1'); let r = adapter(t1, intent('D-1', 'a1'));
    assert.equal(r.status, 75, r.stderr); assert.equal(msgs().length, 0);
    assert.equal(adapter(t1,intent('D-1','a1').trimEnd()).status,1);
    assert.equal(msgs().length,0);
    // 2 the secretary listens for S (its own conversation is SEC) → not S's own listener → 75
    const csec = await conversation(apps, SEC, env, BIN); convs.push(csec);
    const secOut = path.join(root, 'sec.out'); const secL = await csec.long([BIN, 'wait', '--as', 'claude', '--session', S, '--follow'], secOut);
    await until(() => listener() && listener().reader === SEC, 'secretary listener');
    r = adapter(t1, intent('D-1', 'a1')); assert.equal(r.status, 75, r.stderr); assert.equal(msgs().length, 0);
    secL.kill(); await until(() => !listener(), 'secretary listener gone');
    // 3 S's own listener: end to end through the controlled worker and the control stand-in
    const cs = await conversation(apps, S, env, BIN); convs.push(cs);
    const ownOut = path.join(root, 'own.out'); const out = () => (fs.existsSync(ownOut) ? fs.readFileSync(ownOut, 'utf8') : '');
    let own = await cs.long([BIN, 'wait', '--as', 'claude', '--session', S, '--follow'], ownOut);
    await until(() => listener() && listener().reader === S, 'own listener');
    sql("UPDATE jobs SET state='bridged', attempt=null WHERE id='D-1'");
    runTask(t1);
    assert.equal(st.getTask(t1).status, 'awaiting_report', st.getTask(t1).result); assert.equal(codes().pop(), '0');
    await until(() => /受控文件派工 D-1/.test(out()), 'shown by the own listener');
    assert.equal(ofTask(t1).length, 1); assert.equal(verify(t1), true, 'receipt verifies (independent Python HMAC)');
    // tampering with the receipt → no longer verifies
    const saved = fs.readFileSync(path.join(home, 'tasks', `${t1}.json`), 'utf8');
    for (const change of [(x) => { x.dispatch.reader_pid += 1; }, (x) => { x.dispatch.read_at = '2001-01-01T00:00:00.000Z'; }, (x) => { x.dispatch.reader = SEC; }, (x) => { x.dispatch.read_mac = '0'.repeat(64); }]) {
      st.updateTask(t1, change); assert.equal(verify(t1), false); fs.writeFileSync(path.join(home, 'tasks', `${t1}.json`), saved);
    }
    // 4 P1-1: wrong attempt, changed text, job not in intent → refused before writing (1), zero writes
    const t4 = makeJob('D-4'); let n = msgs().length;
    const good4 = intent('D-4', 'a4');
    assert.equal(adapter(t4, good4.replace('"delivery_attempt":"a4"', '"delivery_attempt":"zz"')).status, 1);
    assert.equal(adapter(t4, good4.replace('第一节', '第二节')).status, 1);
    sql("UPDATE jobs SET state='bridged' WHERE id='D-4'"); assert.match(adapter(t4, good4).stderr, /不是本次交接意图/);
    assert.equal(msgs().length, n);
    // 5 P1-2: a crash before the write leaves nothing; a crash right after it leaves exactly one
    // message, which the listener may read before anything else is recorded; calling again for the
    // same attempt writes nothing new and completes; two concurrent calls write one message
    const t5 = makeJob('D-5'); const b5 = intent('D-5', 'a5');
    r = adapter(t5, b5, { AGENT_BRIDGE_TEST_CRASH: 'before-append' }); assert.equal(ofTask(t5).length, 0);
    r = adapter(t5, b5, { AGENT_BRIDGE_TEST_CRASH: 'after-append' }); assert.equal(ofTask(t5).length, 1);
    assert.ok(!st.getTask(t5).dispatch.controlled_msg, 'crashed before registering');
    await until(() => st.getTask(t5).dispatch.read_event && st.getTask(t5).dispatch.read_event.printed, 'read before registering');
    assert.equal(adapter(t5, b5).status, 0); assert.equal(ofTask(t5).length, 1);
    sql("UPDATE jobs SET state='delivered' WHERE id='D-5'");
    const t5b = makeJob('D-5b'); const b5b = intent('D-5b', 'a5b');
    const [ca, cb] = await Promise.all([adapterAsync(t5b, b5b), adapterAsync(t5b, b5b)]);
    assert.equal(ofTask(t5b).length, 1, 'concurrent calls, one message'); assert.ok([ca, cb].includes(0), `${ca} ${cb}`);
    sql("UPDATE jobs SET state='delivered' WHERE id='D-5b'");
    // 6 P1-3: a batch of an ordinary message and a controlled one that cannot be shown yet (line
    // stopped): the ordinary one is shown and read (cursor moves on, also through bridge_inbox);
    // once the stop is lifted the controlled one is shown, exactly once
    sql("INSERT INTO controls (seq,scope,words,at) VALUES (1,?,'停工','now')", `claude:${S}`);
    const t6 = makeJob('D-6'); const b6 = intent('D-6', 'a6');
    assert.equal(adapter(t6, b6).status, 2, 'written, held while stopped');
    st.sendMessage({ notice: true, from: 'codex', to: 'claude', to_session: S, body: 'ordinary: a thread stopped' });
    await until(() => /ordinary: a thread stopped/.test(out()), 'ordinary message shown');
    await cs.tool('bridge_inbox', {});
    await sleep(2500); assert.ok(!/受控文件派工 D-6/.test(out()), 'not shown while stopped');
    sql('DELETE FROM controls');
    await until(() => /受控文件派工 D-6/.test(out()), 'shown after the stop is lifted');
    await sleep(2500); assert.equal((out().match(/受控文件派工 D-6/g) || []).length, 1);
    // P1-4: the listener exits right after the read; the receipt is still signed (attested at hand-off)
    own.kill(); await until(() => { const l = listener(); return !l || l.pid !== own.pid; }, 'listener gone');
    assert.equal(cq.signAll() >= 1, true); assert.equal(verify(t6), true, 'late receipt, listener no longer alive');
    // 7 P1-4: withdrawal and first read are one sequence: withdrawn before the read → never shown;
    // after the read → cannot be withdrawn
    own = await cs.long([BIN, 'wait', '--as', 'claude', '--session', S, '--follow'], ownOut);
    await until(() => { const l = listener(); return l && l.reader === S && l.pid === own.pid; }, 'listener back');
    sql("INSERT INTO controls (seq,scope,words,at) VALUES (2,'*','全线停工','now')");
    const t7 = makeJob('D-7'); assert.equal(adapter(t7, intent('D-7', 'a7')).status, 2);
    const d = require('../src/dispatch');
    assert.deepEqual(d.clear({ taskIds: [t7], any: true }).cleared, [t7]);
    sql('DELETE FROM controls'); await sleep(4000); assert.ok(!/受控文件派工 D-7/.test(out()), 'withdrawn: never shown');
    const sk = d.clear({ taskIds: [t6], any: true }); assert.ok(!sk.cleared.includes(t6));
    // 8 P2-1: the control call fails after the adapter ran → uncertain (not failed); the receipt is signed later
    const t8 = makeJob('D-8'); runTask(t8, { STUB_CRASH_AFTER_SEND: '1' });
    assert.equal(st.getTask(t8).status, 'uncertain', st.getTask(t8).result);
    // 9 busy target → 75; key absent → the listener still reads, no signature until the key is back
    const t9 = makeJob('D-9'); fs.appendFileSync(tfile, JSON.stringify({ type: 'assistant', sessionId: S, message: { role: 'assistant', content: 'working' }, timestamp: new Date().toISOString() }) + '\n');
    assert.equal(adapter(t9, intent('D-9', 'a9')).status, 75); assert.equal(ofTask(t9).length, 0); quiet();
    fs.renameSync(key, key + '.away');
    assert.equal(adapter(t9, intent('D-9', 'a9b')).status, 2);
    await until(() => st.getTask(t9).dispatch.read_event && st.getTask(t9).dispatch.read_event.printed, 'read without the key');
    assert.equal(cq.signPending(t9), false); fs.renameSync(key + '.away', key); assert.equal(cq.signPending(t9), true);
    sql("UPDATE jobs SET attempt='a9b' WHERE id='D-9'"); assert.equal(verify(t9), true);
    // 10 controlled messages never show up in bridge_inbox, the hook or bridge_thread
    const ib = await cs.tool('bridge_inbox', { include_read: true }); assert.ok(!/受控文件派工/.test(ib), ib);
    const th = await cs.tool('bridge_thread', { thread: t6 }); assert.ok(!/受控文件派工/.test(th), th);
    console.log('PASS: S3/P1-1..P1-4/P2-1: no/secretary listener, busy -> 75, zero writes; own listener -> 0, receipt verifies, tampering fails; wrong attempt/text/state refused before writing; crash before/after the write, read before registering, repeated and concurrent calls -> one message; batch with a held controlled message: shown once after the stop; listener exits after the read -> still signed; withdrawn before read never shown, after read not withdrawable; failed control call -> uncertain; key absent -> read but unsigned; never in inbox/thread');
  } catch (e) { console.error(e); process.exitCode = 1; }
  finally {
    for (const c of convs) c.close();
    setTimeout(() => { try { fs.rmSync(root, { recursive: true, force: true }); } catch {} process.exit(); }, 1500);
  }
})();
