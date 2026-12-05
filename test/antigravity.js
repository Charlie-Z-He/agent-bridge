'use strict';
// Antigravity send/read (src/antigravity.js) without Antigravity: a fake daemon file, a fake
// conversation database, and a copy of node standing in for language_server.exe (a --require stub
// answers `agentapi send-message` and appends the "model" answer). Isolated homes; nothing is sent
// to a real Antigravity.
const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-antigravity-'));
const home = path.join(root, 'ab'); const ag = path.join(root, 'gemini'); fs.mkdirSync(home); fs.mkdirSync(path.join(ag, 'conversations'), { recursive: true });
const TOKEN = 'csrf-SECRET-7f3a';
const CONV = '11111111-1111-4111-8111-111111111117';
const BIN = path.resolve(__dirname, '../bin/agent-bridge.js');
Object.assign(process.env, { AGENT_BRIDGE_HOME: home, AGENT_BRIDGE_ANTIGRAVITY_ROOT: ag, CODEX_HOME: path.join(root, 'codex'), CLAUDE_CONFIG_DIR: path.join(root, 'claude') });
delete process.env.CLAUDE_CODE_SESSION_ID;

// protobuf: length-delimited fields only
const vint = (n) => { const o = []; do { let b = n & 127; n = Math.floor(n / 128); if (n) b |= 128; o.push(b); } while (n); return Buffer.from(o); };
const fld = (f, v) => { const b = Buffer.isBuffer(v) ? v : Buffer.from(v, 'utf8'); return Buffer.concat([vint(f * 8 + 2), vint(b.length), b]); };
const nest = (pathNums, text) => pathNums.reduceRight((inner, f) => fld(f, inner), Buffer.from(text, 'utf8'));
const user = (t) => [14, nest([19, 2], t)];
const system = (t) => [101, nest([114, 2, 10, 1], t)];
const answer = (t, thinking) => [15, fld(20, Buffer.concat([fld(1, t), fld(3, thinking || 'private thoughts')]))];
const dbFile = path.join(ag, 'conversations', `${CONV}.db`);
{
  const db = new DatabaseSync(dbFile);
  db.exec('CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB)');
  const put = db.prepare('INSERT INTO steps VALUES(?,?,?,?)');
  const rows = [user('第一条'), answer('回答一'), [7, Buffer.from([0xff, 0xff, 0xff])], system('来自桥接'), answer('回答二'), [15, Buffer.from([0x0a, 0x99])], user('第三条'), answer('回答三')];
  rows.forEach(([t, p], i) => put.run(i, t, 3, p));
  db.close();
}
// the stand-in for language_server.exe
const ls = path.join(root, 'ls', 'language_server.exe'); fs.mkdirSync(path.dirname(ls)); fs.copyFileSync(process.execPath, ls);
const calls = path.join(root, 'calls.jsonl'); const stub = path.join(root, 'stub.js');
fs.writeFileSync(stub, `
const fs=require('fs'); const a=process.argv.slice(1); if (a[0]) a[0]=require('path').basename(a[0]);
if (a[0]==='agentapi') {
  const tokenOk=process.env.ANTIGRAVITY_CSRF_TOKEN===${JSON.stringify(TOKEN)};
  fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify({args:a, address:process.env.ANTIGRAVITY_LS_ADDRESS, tokenOk, tokenInArgs:a.join(' ').includes(${JSON.stringify(TOKEN)})})+'\\n');
  const text=a[3]||'';
  if (text.includes('CRASH')) { process.stderr.write('boom token='+process.env.ANTIGRAVITY_CSRF_TOKEN); process.exit(3); }
  if (text.includes('REFUSE')) { console.log(JSON.stringify({error:'conversation busy'})); process.exit(1); }
  if (!text.includes('NOANSWER')) {
    const {DatabaseSync}=require('node:sqlite'); const db=new DatabaseSync(${JSON.stringify(dbFile)});
    const n=db.prepare('SELECT MAX(idx) m FROM steps').get().m;
    const vint=(n)=>{const o=[];do{let b=n&127;n=Math.floor(n/128);if(n)b|=128;o.push(b);}while(n);return Buffer.from(o);};
    const fld=(f,v)=>{const b=Buffer.isBuffer(v)?v:Buffer.from(v,'utf8');return Buffer.concat([vint(f*8+2),vint(b.length),b]);};
    db.prepare('INSERT INTO steps VALUES(?,?,?,?)').run(n+1,101,3,fld(114,fld(2,fld(10,fld(1,text)))));
    db.prepare('INSERT INTO steps VALUES(?,?,?,?)').run(n+2,15,3,fld(20,fld(1,'收到：'+text)));
    db.close(); console.log(JSON.stringify({ok:true})); process.exit(0);
  } else { console.log(JSON.stringify({ok:true})); process.exit(0); }
}
`);
process.env.AGENT_BRIDGE_ANTIGRAVITY_LS = ls;
process.env.NODE_OPTIONS = `--require "${stub.split(path.sep).join('/')}"`;
const log = () => (fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);

(async () => {
  try {
    const a = require('../src/antigravity');
    a._pollMs = 100;
    // aliases: plain names to uuids, kept in the bridge's own data directory; junk in the file ignored
    assert.deepEqual(a.aliases(), {});
    assert.deepEqual(a.setAlias('Neon', CONV.toUpperCase()), { alias: 'neon', conversation: CONV });
    assert.ok(fs.existsSync(path.join(home, 'antigravity.json')), 'stored under AGENT_BRIDGE_HOME');
    assert.throws(() => a.setAlias('../x', CONV), /short plain name/);
    assert.throws(() => a.setAlias(CONV, CONV), /not a uuid/);
    assert.throws(() => a.setAlias('x', 'not-a-uuid'), /must be a uuid/);
    const f = JSON.parse(fs.readFileSync(path.join(home, 'antigravity.json'), 'utf8'));
    f.aliases.evil = 'C:/Windows'; f.aliases['__proto__'] = CONV; fs.writeFileSync(path.join(home, 'antigravity.json'), JSON.stringify(f));
    assert.deepEqual(a.aliases(), { neon: CONV });
    assert.equal(a.resolve('NEON'), CONV); assert.equal(a.resolve(CONV.toUpperCase()), CONV);
    for (const bad of ['constructor', 'toString', 'evil', '']) assert.throws(() => a.resolve(bad), /unknown Antigravity conversation/, bad);
    console.log('✔ aliases: case-insensitive, uuid only, prototype names and junk ignored, in the bridge data directory');

    // read: user/system/assistant text at the fixed fields; thinking, other step types and broken blobs skipped
    let r = a.read('neon', { last: 3 });
    assert.deepEqual(r.messages.map((m) => [m.idx, m.role, m.text]), [[4, 'assistant', '回答二'], [6, 'user', '第三条'], [7, 'assistant', '回答三']]);
    assert.equal(r.last_idx, 7);
    r = a.read('neon', { after: 2 });
    assert.deepEqual(r.messages.map((m) => m.role), ['system', 'assistant', 'user', 'assistant']);
    assert.ok(!JSON.stringify(a.read('neon', { last: 50 })).includes('private thoughts'), 'thinking not returned');
    assert.equal(a.read('neon', { after: 'x', last: 'y' }).messages.length, 6, 'bad numbers fall back to the defaults');
    assert.throws(() => a.read('00000000-0000-4000-8000-000000000000'), /no conversation file/);
    console.log('✔ read: user / system / assistant at the fixed fields; thinking, other steps and broken payloads skipped');

    // no daemon file: clear error, nothing run
    await assert.rejects(a.send('neon', 'hi'), /Antigravity is not running/); assert.equal(log().length, 0);
    fs.mkdirSync(path.join(ag, 'daemon'));
    fs.writeFileSync(path.join(ag, 'daemon', 'hub_1111.json'), '{"httpPort": 1111}');
    await assert.rejects(a.send('neon', 'hi'), /unexpected daemon file/); assert.equal(log().length, 0);
    await new Promise((res) => setTimeout(res, 50));
    fs.writeFileSync(path.join(ag, 'daemon', 'hub_2222.json'), JSON.stringify({ httpPort: 2222, csrfToken: TOKEN }));
    // no conversation file: refused before anything is sent
    await assert.rejects(a.send('11111111-1111-4111-8111-111111111111', 'hi'), /no conversation file/); assert.equal(log().length, 0);
    await assert.rejects(a.send('neon', '   '), /empty message/); assert.equal(log().length, 0);

    // send + wait: the newest daemon file; the token only in the child's environment; the settled answer comes back
    r = await a.send('neon', '你好 Neon', { wait_seconds: 10 });
    assert.equal(r.reply, '收到：你好 Neon'); assert.equal(r.after_idx, 7); assert.equal(r.last_idx, 9);
    let c = log().pop();
    assert.deepEqual(c.args, ['agentapi', 'send-message', CONV, '你好 Neon']);
    assert.equal(c.address, '127.0.0.1:2222'); assert.equal(c.tokenOk, true); assert.equal(c.tokenInArgs, false);
    assert.ok(!JSON.stringify(r).includes(TOKEN));
    // send without waiting / no answer within the wait
    r = await a.send('neon', 'NOANSWER ping'); assert.equal(r.sent, true); assert.equal(r.reply, null);
    r = await a.send('neon', 'NOANSWER again', { wait_seconds: 1 }); assert.equal(r.reply, null); assert.match(r.note, /read later with after=/);
    // errors: reported, the token never echoed
    await assert.rejects(a.send('neon', 'REFUSE'), /agentapi: conversation busy/);
    await assert.rejects(a.send('neon', 'CRASH'), (e) => /agentapi failed/.test(e.message) && !e.message.includes(TOKEN) && e.message.includes('***'));
    console.log('✔ send: newest daemon file, token only in the child environment (never echoed), settled answer returned, errors reported');

    // the CLI and the MCP tool
    const cli = (...args) => spawnSync(process.execPath, [BIN, 'antigravity', ...args], { env: process.env, encoding: 'utf8', timeout: 60000 });
    let o = cli('aliases'); assert.equal(o.status, 0, o.stderr); assert.deepEqual(JSON.parse(o.stdout), { neon: CONV });
    o = cli('read', 'neon', '--last', '2'); assert.equal(o.status, 0, o.stderr); assert.equal(JSON.parse(o.stdout).messages.length, 2);
    o = cli('bogus'); assert.notEqual(o.status, 0); assert.match(o.stdout + o.stderr, /usage: agent-bridge antigravity/);
    const tool = require('../src/mcp').tools('claude', 'codex').find((t) => t.name === 'bridge_antigravity');
    assert.equal((await tool.run({ action: 'read', to: 'neon', last: 1 })).messages.length, 1);
    assert.deepEqual(await tool.run({ action: 'aliases' }), { neon: CONV });
    await assert.rejects(tool.run({ action: 'nope' }), /unknown action/);
    console.log('✔ CLI (antigravity aliases/read/usage) and MCP tool bridge_antigravity');

    // role mode: a caller the bridge cannot verify (here: a plain process) is refused, nothing sent
    fs.writeFileSync(path.join(root, 'runtime.json'), JSON.stringify({ python: process.execPath, script: path.join(root, 'none.py'), db: path.join(root, 'db') }));
    fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ managedChannel: { config: path.join(root, 'runtime.json'), lines: [], rolesEnabled: true } }));
    const n = log().length;
    o = cli('send', 'neon', 'from a plain shell'); assert.notEqual(o.status, 0); assert.match(o.stdout + o.stderr, /无法确认调用方身份/);
    o = cli('read', 'neon'); assert.notEqual(o.status, 0);
    await assert.rejects(tool.run({ action: 'send', to: 'neon', message: 'x' }), /身份|identity|verify|核实/i);
    assert.equal(log().length, n, 'nothing reached Antigravity');
    console.log('✔ role mode: unverified callers refused (CLI and MCP), nothing sent');
    console.log('\nANTIGRAVITY OK');
  } catch (e) { console.error(e); process.exitCode = 1; }
  finally { setTimeout(() => { try { fs.rmSync(root, { recursive: true, force: true }); } catch {} }, 300); }
})();
