'use strict';
// Only activated by operator configuration or an explicitly managed bridge task.
const fs = require('fs');
const path = require('path');
const {spawnSync} = require('child_process');
const store = require('./store');
const transcripts = require('./transcripts');

// The ordinary CLI, both app MCP servers and restarted workers all read the same store.
function settings() {
  let raw;
  const file = store.p('config.json');
  const invalid = reason => Object.assign(new Error(
    `暂停向所有 Codex 会话投递普通消息：${file} ${reason}。请恢复最近有效配置或修正 managedChannel 后重试。`),
    {code:'MANAGED_CONFIG'});
  try { raw = fs.readFileSync(file, 'utf8'); }
  catch (err) { if (err.code === 'ENOENT') return null; throw invalid('无法读取'); }
  let doc;
  try { doc = JSON.parse(raw.replace(/^\uFEFF/, '')); } catch { throw invalid('不是有效 JSON'); }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw invalid('根须为对象');
  const m = doc.managedChannel;
  if (m === undefined) return null;
  if (!m || !Array.isArray(m.lines) || !m.lines.every(s => typeof s === 'string' && s.trim()) ||
      typeof m.config !== 'string' || !path.isAbsolute(m.config) ||
      (m.rolesEnabled !== undefined && typeof m.rolesEnabled !== 'boolean'))
    throw invalid('的 managedChannel 须含绝对 config 路径和字符串数组 lines，可选 rolesEnabled 须为布尔值');
  return m;
}
function config() {
  const m = settings();
  if (!m) throw Error('managedChannel is not configured');
  const c = JSON.parse(fs.readFileSync(m.config, 'utf8'));
  if (![c.python,c.script,c.db].every(s => typeof s === 'string' && path.isAbsolute(s)))
    throw Error('invalid managed channel runtime paths');
  return {...c, lines:m.lines, rolesEnabled:m.rolesEnabled === true};
}
function manages(line) { return settings()?.lines.includes(line) === true; }
// outboundVerify (config.json, top level): this machine verifies its own senders for messages to other
// machines even without the role mode (e.g. a second machine such as host-b), so the receiving machine can register them.
function outboundOn() { try { return store.readJson(store.p('config.json'), {}).outboundVerify === true; } catch { return false; } }
function runtime() { try { return config(); } catch { return null; } }
// collaboration {main, liaison, secretary} of the policy pinned in the bound control DB.
function collaboration() {
  return readDb(config().db, (_,policy) => policy.collaboration || {});
}
function wakeConfig() {
  return readDb(config().db, (_,policy) => ({
    since:policy.wake_audit_since,
    log:policy.logs?.[policy.collaboration?.secretary]
  }));
}
function wakeJob(t,target) {
  return readDb(config().db,(db,policy)=>{
    const worker=policy.roles?.[target]==='worker' ||
      (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='openings'").get() &&
       db.prepare('SELECT 1 FROM openings WHERE target=?').get(target));
    const r=db.prepare('SELECT state,bridge,line,token FROM jobs WHERE id=?').get(t.controlled.id);
    if (!worker || !r || r.state!=='bridged' || r.bridge!==t.id || r.line!==target ||
        t.session?.id!==target.slice(7) || t.dispatch?.read_event || tokenHash(r.token)!==t.controlled.tokenHash)
      throw Error('工作线、控制单或桥接绑定不符');
    if (db.prepare("SELECT 1 FROM controls WHERE scope IN ('*',?,?)").get(target,policy.collaboration.secretary))
      throw Error('该线或全线已停工');
    return true;
  });
}
// The stop record N for `scope` (history kind 'stop', item scope, detail [seq, words]) and whether the
// scope is still stopped (controls row for the scope with seq >= N). Read-only.
function stopRecord(dbPath, scope, seq) {
  return readDb(dbPath, db => {
    let recorded = false;
    for (const r of db.prepare("SELECT detail FROM history WHERE kind='stop' AND item=?").all(scope)) {
      try { if (JSON.parse(r.detail)[0] === seq) { recorded = true; break; } } catch {}
    }
    const row = db.prepare('SELECT seq FROM controls WHERE scope=?').get(scope);
    return { recorded, active: !!row && Number(row.seq) >= seq };
  });
}
// Is this line (or everything) stopped in the control DB? (read-only)
function stoppedLine(line) {
  return readDb(config().db, db => !!db.prepare("SELECT EXISTS(SELECT 1 FROM controls WHERE scope IN ('*', ?)) AS s").get(line).s);
}
// "codex:<id>" / "claude:<id>" / a bare id (= Codex, the older format).
function parseLine(line) {
  const m = /^(codex|claude):([\w.-]+)$/.exec(String(line || ''));
  if (m) return { agent: m[1], id: m[2] };
  if (/^[\w.-]+$/.test(String(line || ''))) return { agent: 'codex', id: String(line) };
  return null;
}
// Is the two-sided role mode on? (A broken configuration counts as on: callers then verify the
// sender, and the route check itself refuses with the configuration error.)
function rolesOn() { try { return settings()?.rolesEnabled === true; } catch { return true; } }
// sourceAgent/sourceId: who sends; verified: the bridge itself confirmed that identity (src/identity.js),
// why: the reason when it could not. sourceAgent null = a notice the bridge writes itself, checked as
// if the target sent it to itself (allowed into hub and service lines, never into worker lines).
// sourceAgent undefined = an early check before the sender is known: in role mode it checks the
// target alone (as target -> target: unregistered recipients and worker lines are refused at once);
// the full check with the verified sender follows before anything is written.
// "claude" / "codex" (this machine) or "claude@<host>" (another machine, host from the hub).
function splitAgent(a) {
  const m = /^(codex|claude)(?:@([A-Za-z0-9][\w.-]*))?$/.exec(String(a || ''));
  return m ? { agent: m[1], host: m[2] ? m[2].toLowerCase() : null } : null;
}
// Route key: "agent:session" here, "agent@host:session" (lower-case host and session) for another machine.
function routeKey(a, session) { return a.host ? `${a.agent}@${a.host}:${String(session).toLowerCase()}` : `${a.agent}:${session}`; }
function requireOrdinaryAllowed(agent, line, sourceAgent, sourceId, verified = false, why = null, body, operation) {
  const ta = splitAgent(agent);
  if (!ta) {
    if (typeof agent==='string' && agent.includes('@')) throw Object.assign(Error('无效的目标代理或主机'),{code:'MANAGED_ROUTE'});
    return;
  }
  const m = settings();
  if (m?.rolesEnabled === true) {
    // Sender is checked after resolution, before persistence/launch. Unknown identities fail closed.
    const target = routeKey(ta, line);
    if (sourceAgent !== undefined && sourceAgent !== null && !(verified && sourceId))
      throw Object.assign(Error(`无法确认发送方身份${why ? `（${why}）` : ''}，受控通道开启时不投递。请在自己的 Claude 会话里用 bridge_session_send / bridge_send 发送（命令行与 --from user 不能证明身份）；用户直接在窗口里打字、channel_control.py stop 停工不受影响。`), { code: 'MANAGED_ROUTE' });
    const sa = sourceAgent == null ? null : splitAgent(sourceAgent);
    if (sourceAgent != null && !sa) throw Object.assign(Error('无效的发送方代理'), { code: 'MANAGED_ROUTE' });
    const source = sourceAgent == null ? target : routeKey(sa, sourceId);
    // Another machine on either end: say so, with the host from the hub (never from a payload).
    const remoteHost = ta.host || (sa && sa.host);
    const remote = remoteHost && sourceAgent != null ? { direction: ta.host ? 'outbound' : 'inbound', host: remoteHost, source_verified: !!verified, operation: operation === 'reply' ? 'reply' : 'message' } : null;
    try {
      const cfg=config();
      const rule=call(cfg,'bridge-route',{source,target,target_probe:sourceAgent===undefined,...(remote ? { remote } : {})});
      if (operation && rule.require_opening_path) {
        if (operation!=='session' || typeof body!=='string') throw Error('Codex 枢纽唤醒须用普通会话消息，仅带开线申请路径');
        call(cfg,'bridge-route',{source,target,wake_path:body});
      }
      if (operation && rule.opening_reply_only && operation!=='reply') throw Error('Codex 枢纽回程仅限原任务答复中继');
      return rule;
    }
    catch (err) { if (err.code !== 'MANAGED_CONFIG') err.code = 'MANAGED_ROUTE'; throw err; }
    return;
  }
  if (agent === 'codex' ? m?.lines.includes(line) || m?.lines.includes('codex:' + line) : m?.lines.includes('claude:' + line))
    throw Object.assign(Error('该线由受控通道管理，请用 channel_control.py send 交件；用户直接打字不受影响。'),{code:'MANAGED_ROUTE'});
}
// Exits (bridge_inbox, wait, the prompt hook, bridge_thread): may message m reach conversation
// `session` of `agent` NOW? Checked against the current roles every time it is shown (no stored
// permit, P1-7); only within one process run the same sender/target pair is not asked twice.
// Notices the bridge writes itself (m.notice) go as target -> target; anything else needs a verified
// sender. Refused messages are held back and listed in route-held.json, never shown.
function allowedInto(agent, session, m, memo) {
  if (!rolesOn()) return true;
  if (!session || m.controlled) return false;   // controlled hand-offs: only the addressee's own listener (src/claude-queue.js)
  const target = agent + ':' + session;
  const src = m.notice ? null : m.from_session && m.source_verified ? (m.source_agent || m.from) + ':' + m.from_session : undefined;
  const key = (src === null ? 'notice' : src || 'unverified') + '|' + target;
  if (memo?.has(key)) return memo.get(key);
  let ok = true; let why = null;
  try {
    if (src === undefined) throw new Error(m.source_why || '消息没有核实过的发送方');
    if (src === null) requireOrdinaryAllowed(agent, session, null);
    else requireOrdinaryAllowed(agent, session, m.source_agent || m.from, m.from_session, true, null, m.body, m.reply_relay ? 'reply' : 'inbox');
  } catch (e) { ok = false; why = e.message; }
  memo?.set(key, ok);
  if (!ok) {
    try {
      store.withLock('route-held', () => {
        const h = store.readJson(store.p('route-held.json'), []);
        if (!h.some((x) => x.msg === m.id && x.to === target)) { h.push({ msg: m.id, to: target, at: store.now(), why }); store.writeJsonAtomic(store.p('route-held.json'), h.slice(-2000)); }
      });
    } catch {}
  }
  return ok;
}
// managedChannel.queueAdmins: qualified ids allowed to clear other senders' queued messages (P1-8).
// managedChannel.monitorAdmins: qualified ids that may change where alerts go (notify, secretary) and
// other callers' watches / expectations.
function isMonitorAdmin(qualified) { try { const m = settings(); return !!m && Array.isArray(m.monitorAdmins) && m.monitorAdmins.includes(qualified); } catch { return false; } }
function isQueueAdmin(qualified) { try { const m = settings(); return !!m && Array.isArray(m.queueAdmins) && m.queueAdmins.includes(qualified); } catch { return false; } }
// The control DB's job row (read-only).
function readJob(dbPath, id) {
  return readDb(dbPath, db => db.prepare('SELECT id,line,state,bridge,attempt,body FROM jobs WHERE id=?').get(id) || null);
}
function tokenHash(token) {
  return require('node:crypto').createHash('sha256').update(token,'utf8').digest('hex');
}
function readDb(dbPath, fn) {
  // Optional dependency only for managed work. Opening read-only cannot create a missing control DB.
  let DatabaseSync;
  try { ({DatabaseSync} = require('node:sqlite')); }
  catch { throw Error('受控通道需要支持 node:sqlite 的 Node；复核使用 Node 24。'); }
  const db = new DatabaseSync(dbPath,{readOnly:true});
  try {
    db.exec('PRAGMA busy_timeout=1500; BEGIN');
    const meta=Object.fromEntries(db.prepare("SELECT k,v FROM meta WHERE k IN ('policy','digest')").all().map(r=>[r.k,r.v]));
    if (!meta.policy || !path.isAbsolute(meta.policy)) throw Error('missing pinned bridge directory policy');
    const bytes=fs.readFileSync(meta.policy);
    if (tokenHash(bytes)!==meta.digest) throw Error('bridge directory policy digest mismatch');
    const dir=JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, '')).bridge_tasks;
    const home=fs.realpathSync.native(store.HOME);
    if (!dir || !path.isAbsolute(dir) || fs.realpathSync.native(path.dirname(dir))!==home ||
        fs.realpathSync.native(dir)!==path.join(home,'tasks') ||
        fs.realpathSync.native(store.p('tasks'))!==path.join(home,'tasks'))
      throw Error('control DB belongs to another bridge tasks directory');
    return fn(db,JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/,'')));
  } finally { db.close(); }
}
function eligible(c,t) {
  return readDb(c.db, db => {
    const r = db.prepare(`SELECT j.state,j.bridge,j.token,
      EXISTS(SELECT 1 FROM controls WHERE scope IN ('*', j.line)) AS stopped
      FROM jobs j WHERE j.id=? AND j.line=?`).get(t.controlled.id,t.controlled.line || t.session.id);
    if (!r || (r.bridge !== null && r.bridge !== t.id) || tokenHash(r.token) !== t.controlled.tokenHash)
      throw Error('controlled queue identity mismatch');
    if (r.bridge === t.id && ['delivered','reported'].includes(r.state)) return {state:r.state};
    if (r.stopped || !['offering','bridged'].includes(r.state))
      throw Error('controlled handoff stopped, stale or requires reconciliation');
    return {state:r.state,token:r.token};
  });
}
function views(tasks) {
  // uncertain: a Claude hand-off whose read receipt was missing; the control DB may have turned it
  // into delivered since (late receipt).
  const awaiting=t=>['awaiting_report','uncertain'].includes(t.status) && t.controlled;
  if (!tasks.some(awaiting)) return tasks;
  try {
    return readDb(config().db, db => {
      const find=db.prepare('SELECT state FROM jobs WHERE id=? AND line=? AND bridge=?');
      return tasks.map(t => {
        if (!awaiting(t)) return t;
        const row=find.get(t.controlled.id,t.controlled.line || t.session.id,t.id);
        if (row?.state==='reported') return {...t,status:'report_received',result:'已收文件回报，验收另判'};
        if (row?.state==='delivered') return t.status==='uncertain' ? {...t,status:'awaiting_report',result:'迟到的读取回执已核，等文件回报'} : t;
        return t.status==='uncertain' ? t : {...t,result:'已交接，文件回报状态待核'};
      });
    });
  } catch { return tasks.map(t=>awaiting(t) && t.status==='awaiting_report' ? {...t,result:'已交接，文件回报状态待核'} : t); }
}
function view(t) { return views([t])[0]; }
function call(c, action, packet, args=[]) {
  const r = spawnSync(c.python, ['-B','-X','utf8',c.script,'--db',c.db,action,...args], {
    input:JSON.stringify(packet),encoding:'utf8',windowsHide:true,timeout:65000
  });
  if (r.error) throw r.error;
  if (r.status !== 0) throw Error((r.stdout || r.stderr || 'handoff failed').slice(0,1500));
  return JSON.parse(r.stdout);
}
function enqueue(packet) {
  const c=config();
  readDb(c.db,()=>true); // reject a second bridge home before it creates any task
  const pl = parseLine(packet.line);
  if (!pl) throw Error('line not registered or provider adapter unavailable');
  const {agent, id} = pl;
  // Claude lines exist only in the role mode (qualified ids); Codex keeps the older bare-id form.
  if (agent === 'claude' ? !(c.rolesEnabled && packet.line === 'claude:'+id)
      : (c.rolesEnabled ? packet.line !== 'codex:'+id : !c.lines.includes(packet.line)))
    throw Error('line not registered or provider adapter unavailable');
  const session=transcripts.sessionInfo(agent,{id});
  if (session.id !== id) throw Error('not the exact target session');
  if (agent === 'codex' && session.delivery !== 'queue') throw Error('not an exact desktop queue');
  function existing() {
    const old=store.listTasks({limit:1e6,includeDeliveries:true}).find(t =>
      t.to===agent && t.controlled && t.controlled.id===packet.id && t.session.id===id);
    if (!old) return null;
    if (old.controlled.tokenHash!==tokenHash(packet.token)) throw Error('controlled id conflict');
    if (['failed','cancelled'].includes(old.status))
      throw Error('原受控件 '+old.id+' 已失败或取消；同 ID 不重发，请先对账，新派工须使用新 ID 与相应授权。');
    return {protocol:2,task_id:old.id};
  }
  const previous=existing();
  if (previous) return previous;
  call(c,'bridge-check',packet);
  return store.withLock('controlled-enqueue', () => {
    const raced=existing();
    if (raced) return raced;
    const task=require('./dispatch').startSessionSend({from:agent,to:agent,session,
      message:'Controlled file dispatch '+packet.id, queue:true, merge:false, native:false,
      controlled:{id:packet.id,tokenHash:tokenHash(packet.token),...(c.rolesEnabled ? {line:packet.line} : {})}, thread:packet.id});
    return {protocol:2,task_id:task.id};
  });
}
async function run(t) {
  function finish(status,result) {
    return store.updateTask(t.id,x=>{
      if (x.status!=='open') return;
      x.status=status; x.result=result;
      const field=['awaiting_report','uncertain'].includes(status) ? 'handed_off_at' : 'finished';
      x.dispatch={...x.dispatch,[field]:store.now()};
    });
  }
  try {
    const agent = t.to;
    if (!t.controlled) requireOrdinaryAllowed(agent,t.session.id);
    const c=config();
    if (!t.controlled || (c.rolesEnabled ? t.controlled.line!==agent+':'+t.session.id : !(agent==='codex' && c.lines.includes(t.session.id))) || t.merge!==false || t.native_queue ||
        t.release || t.parts || t.session.fork) throw Error('managed line requires one unmerged bridge queue task');
    let delay=4000;
    for (;;) {
      let previousFile;
      let previousStat;
      for (;;) {
        const live=store.getTask(t.id);
        if (live.status !== 'open') return live;
        const {state}=eligible(c,t);
        if (state==='delivered') return finish('awaiting_report','已交接、等文件回报：'+t.controlled.id);
        if (state==='reported') return finish('report_received','已收文件回报，验收另判');
        if (agent === 'claude') {
          // Only the conversation's own live listener, while the conversation is not busy (S3).
          if (require('./claude-queue').ready(t.session.id).ok) break;
        } else {
          // Never infer idle from an old cached busy result. Quiet sessions need a fresh idle check.
          const stat=previousFile && fs.statSync(previousFile,{throwIfNoEntry:false});
          const unchanged=stat && previousStat && stat.mtimeMs===previousStat.mtimeMs && stat.size===previousStat.size;
          if (!unchanged || delay >= 16000) {
            const s=transcripts.sessionInfo('codex',{id:t.session.id});
            if (s.id!==t.session.id || s.delivery!=='queue') throw Error('target changed');
            if (!s.open_turn && !s.busy) break;
            previousFile=s.file; previousStat=fs.statSync(s.file);
          }
        }
        await new Promise(resolve=>setTimeout(resolve,delay));
        delay=Math.min(16000,delay*2);
      }
      const latest=config();
      if (latest.rolesEnabled!==c.rolesEnabled || (!latest.rolesEnabled && !latest.lines.includes(t.session.id)) || latest.db!==c.db || latest.script!==c.script || latest.python!==c.python)
        throw Error('managed channel configuration changed; reconcile before handoff');
      if (store.getTask(t.id).status!=='open') return store.getTask(t.id);
      const packet={id:t.controlled.id,token:eligible(latest,t).token,line:t.controlled.line || t.session.id,task_id:t.id};
      let bin;
      if (agent === 'claude') {
        bin = latest.claude_queue_bin;
        if (typeof bin !== 'string' || !path.isAbsolute(bin)) throw Error('managed channel runtime lacks an absolute claude_queue_bin');
      } else {
        bin=store.config().codex.bin;
        if (store.needsShell(bin)) throw Error('managed queue requires executable without shell');
      }
      // From here a side effect is possible: if the call itself fails (timeout, crash), the outcome is
      // unknown and is settled from the control DB / receipts, never reported as failed (P2-1).
      let result;
      try { result=call(c,'bridge-handoff',packet,['--bin',bin]); }
      catch (err) {
        // What did the control script get to? A job with an attempt (intent / uncertain / delivered)
        // may have been sent → uncertain; still offering / bridged / frozen = refused before any
        // side effect → failed. Unreadable → uncertain.
        let state = null;
        try { const row = readJob(latest.db, t.controlled.id); state = row && row.bridge === t.id ? row.state : null; } catch {}
        if (['offering','bridged','frozen'].includes(state)) return finish('failed',String(err.message).slice(0,1500));
        return finish('uncertain','交接调用异常，结果未知（以控制库与读取回执对账，不重投）：'+String(err.message).slice(0,500));
      }
      // Only "delivered" counts as handed over (the control script decides, from the read receipt for Claude).
      if (result.state === 'delivered') return finish('awaiting_report','已交接、等文件回报：'+(result.id || t.controlled.id));
      if (result.state === 'bridged' && result.retryable) { await new Promise(resolve=>setTimeout(resolve,delay)); delay=Math.min(16000,delay*2); continue; }
      if (result.state === 'uncertain') return finish('uncertain','交接结果不确定（缺有效的读取回执）；保留原收件，不重投，等对账：'+t.controlled.id);
      throw Error('unexpected hand-off result: '+JSON.stringify(result).slice(0,300));
    }
  } catch (e) {
    return finish('failed',String(e.message));
  }
}
module.exports={enqueue,run,manages,rolesOn,outboundOn,splitAgent,runtime,collaboration,wakeJob,wakeConfig,call,stopRecord,stoppedLine,parseLine,requireOrdinaryAllowed,allowedInto,isQueueAdmin,isMonitorAdmin,readJob,view,views,readDbFor:readDb};
