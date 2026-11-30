'use strict';
// Waking a Claude worker before a hand-off (managed channel, role mode). Interface agreed with the
// main line ("Claude 派工前由秘书唤醒"; control side channel_wake.py audits):
//
//   register  bridge_wake / `agent-bridge wake`: only the named secretary (collaboration.secretary of
//             the bound control policy); one valid controlled job for the target (bridge task open, job
//             bridged/offering for that task), line not stopped, target without its own live listener;
//             at most 3 registrations per job, at least 10 minutes apart, each usable once within 5
//             minutes. Written atomically to wakes.json ({"schema":1,"registrations":[...]}) before the
//             fixed sentence is returned; the same request id returns the same registration (validity
//             not extended). An unreadable ledger raises an alarm and stops new registrations.
//   watch     tick() (node): records when each Claude hand-off first started waiting for its target's
//             own listener; after 5 minutes reminds the secretary once; 5 minutes after the third
//             registration, still waiting, escalates to the liaison once. Before each: job still valid,
//             still waiting, line not stopped, no own listener. Kept in wake-watch.json (survives restarts).
//   status    listen-status: what the bridge sees of a Claude conversation's listener (own / proxy / none
//             / unknown), whether it is busy, and the hand-offs waiting for it.
// The wake itself is sent by the secretary with the desktop app's cross-session message; the bridge can
// neither send nor see it - the control side's audit-direct compares those calls with wakes.json.
const crypto = require('crypto');
const store = require('./store');

const BODY = '请在本会话启动常驻监听，等待桥接受控派工，无需回复。';
const BODY_SHA = crypto.createHash('sha256').update(BODY, 'utf8').digest('hex');
const MAX = 3; const GAP_MS = 10 * 60e3; const VALID_MS = 5 * 60e3; const REMIND_MS = 5 * 60e3;
const LEDGER = () => store.p('wakes.json');
const WATCH = () => store.p('wake-watch.json');
const fail = (msg) => Object.assign(new Error(msg), { code: 'MANAGED_ROUTE' });

const fs = require('node:fs');
const control = require('./controlled');
const boot = crypto.randomUUID();
function readLedger() {
  try {
    const d=JSON.parse(fs.readFileSync(LEDGER(),'utf8'));
    if (d.schema!==1 || !Array.isArray(d.registrations)) return null;
    const ids=new Set(), requests=new Set(), last=new Map();
    for (const r of d.registrations) {
      if (!r || typeof r!=='object' || typeof r.job!=='string' || typeof r.task_id!=='string') return null;
      const prior=last.get(r.job), at=Date.parse(r.at);
      if (!/^wake_[a-f0-9]{20}$/.test(r.id) || !/^[\w.-]{8,80}$/.test(r.request_id) ||
          !r.job || !r.task_id || !sessionOf(r.target) || !sessionOf(r.secretary) || r.body_sha256!==BODY_SHA ||
          !Number.isFinite(at) || Date.parse(r.expires_at)!==at+VALID_MS || ids.has(r.id) || requests.has(r.request_id) ||
          r.attempt!==(prior?.attempt || 0)+1 || r.attempt>MAX || prior && at-Date.parse(prior.at)<GAP_MS) return null;
      ids.add(r.id); requests.add(r.request_id); last.set(r.job,r);
    }
    return d;
  } catch { return null; }
}
function watchData() {
  try { return JSON.parse(fs.readFileSync(WATCH(),'utf8')); }
  catch(e) { if(e.code==='ENOENT') return {}; throw e; }
}
function collab() { return control.collaboration(); }
function sessionOf(q) { const m=/^claude:([\w.-]+)$/.exec(String(q||'')); return m ? m[1] : null; }
function tell(key,session,body) {
  if (!session) throw fail('没有绑定的通知收件人');
  const id='msg_wake_'+crypto.createHash('sha256').update(JSON.stringify([key,session])).digest('hex');
  store.withLock('wake-notice',()=>{
    if (!store.allMessages().some(m=>m.id===id && m.to_session===session && m.notice && m.body===body))
      store.sendMessage({id,notice:true,from:'codex',to:'claude',to_session:session,thread:'wake',body});
  });
}
function alarm(key,text) {
  tell(key,sessionOf(collab().liaison),text);
}
let audited=null;
function checkAudit(force=false) {
  const cfg=control.wakeConfig();
  if (!cfg.since || !cfg.log) throw fail('唤醒审计起点或秘书日志未配置');
  const rt=control.runtime();
  const stamp=f=>{const s=fs.statSync(f,{bigint:true}); return [s.ino,s.size,s.mtimeNs].join(':');};
  const sig=JSON.stringify([rt.db,cfg.since,cfg.log,stamp(cfg.log),stamp(LEDGER())]);
  if (!force && sig===audited) return;
  const r=control.call(rt,'audit-direct',{},['--wake-only']);
  if (r.secretary_wakes?.configured!==true) throw fail('唤醒审计未就绪');
  audited=sig;
}
function waitingJob(target,job,snapshot) {
  const tasks=snapshot || store.listTasks({status:'open',limit:1e6,includeDeliveries:true}).filter(t=>
    t.to==='claude' && t.controlled?.id===job && t.controlled.line===target);
  if(tasks.length!==1) return {why:'目标没有这件在等的派工单或绑定不唯一'};
  try { control.wakeJob(tasks[0],target); return {task:tasks[0]}; }
  catch(e) { return {why:e.message}; }
}
// Strict read of this one registration: an inaccessible/corrupt file or an unverifiable live PID
// must not be mistaken for an absent listener.
function observe(sid) {
  let l;
  try { l=JSON.parse(fs.readFileSync(store.p('listeners','claude@'+sid+'.json'),'utf8')); }
  catch(e) { return {listener:e.code==='ENOENT'?'none':'unknown',since:null}; }
  if (!l || l.session!==sid || !Number.isInteger(l.pid) || l.pid<=0) return {listener:'unknown',since:null};
  if (!store.alive(l.pid)) return {listener:'none',since:null};
  const v=require('./identity').sessionOfProcess(l.pid);
  if (!v.session || !v.proc?.birth || !l.reader_birth || v.proc.birth!==l.reader_birth) return {listener:'unknown',since:null};
  return {listener:l.mode==='follow' && l.reader===sid && v.session===sid?'own':'proxy',since:l.started};
}
// caller: the verified secretary ("claude:<id>"). → { id, attempt, expires_at, body }
function register(caller, { target, job, request_id }) {
  if (!require('./controlled').rolesOn()) throw fail('受控通道未启用');
  const sec = collab().secretary;
  if (!sec || caller !== sec) throw fail('只有登记的秘书可以登记唤醒');
  const sid = sessionOf(target);
  if (!sid || typeof job !== 'string' || !job || typeof request_id !== 'string' || !/^[\w.-]{8,80}$/.test(request_id)) throw fail('需要 target（claude:<会话号>）、job（控制单号）和 request_id（8 到 80 位）');

  return store.withLock('wakes', () => {
    const d = readLedger();
    if (!d) { alarm('ledger-unreadable', '唤醒登记 wakes.json 无法读取，已暂停新的唤醒登记，请处理。'); throw fail('唤醒登记无法读取，暂停新登记'); }
    try { checkAudit(true); } catch(e) { alarm('audit-failed','唤醒审计失败，已暂停新登记，请处理。'); throw e; }
    const w = waitingJob(target, job);
    if (!w.task) throw fail(w.why);
    const observed = observe(sid).listener;
    if (observed==='unknown') throw fail('监听状态未知，暂停登记');
    if (observed==='own') throw fail('目标已有自己的常驻监听，无需唤醒');
    const prev = d.registrations.find((r) => r.request_id === request_id);
    if (prev) {
      if (prev.target !== target || prev.job !== job) throw fail('同一请求号已用于另一件派工单');
      if (Date.now()>=Date.parse(prev.expires_at)) throw fail('此登记已过期，禁止据此发送');
      return { id: prev.id, attempt: prev.attempt, expires_at: prev.expires_at, body: BODY, repeated: true };
    }

    const mine = d.registrations.filter((r) => r.job === job).sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
    if (mine.length >= MAX) throw fail(`这件派工单已登记 ${MAX} 次唤醒，不能再登记`);
    const last = mine[mine.length - 1];
    if (last && Date.now() - Date.parse(last.at) < GAP_MS) throw fail(`距上次登记不足 10 分钟（可在 ${new Date(Date.parse(last.at) + GAP_MS).toISOString()} 之后再登记）`);
    const current=waitingJob(target,job);
    if (current.task?.id!==w.task.id) throw fail(current.why || '派工单已改变');
    const at = new Date();
    const r = { id: `wake_${crypto.randomBytes(10).toString('hex')}`, job, task_id: w.task.id, secretary: sec, target, at: at.toISOString(), attempt: mine.length + 1, body_sha256: BODY_SHA, request_id, expires_at: new Date(at.getTime() + VALID_MS).toISOString() };
    d.registrations.push(r);
    store.writeJsonAtomic(LEDGER(), d);
    return { id: r.id, attempt: r.attempt, expires_at: r.expires_at, body: BODY };
  });
}

// Save the observation before crossing into the control process. A crash after the
// SQLite commit only repeats an idempotent receipt; notices are armed by that commit.
function flushHealth(w) {
  const pending=w.pending_health || {};
  if (!Object.keys(pending).length) return;
  const r=control.call(control.runtime(),'wake-health',{});
  for (const key of Object.keys(pending)) {
    if (!r.recorded?.includes(key)) throw fail('异常登记缺控制库回执');
    delete pending[key];
  }
  store.writeJsonAtomic(WATCH(),w);
}
function health(w,key,detail) {
  w.pending_health ||= {};
  w.pending_health[key] ||= detail;
}
let previousScanMs=0;
function observedStep(sameBoot,gap,scanMs) {
  return sameBoot && gap>=0 && gap<=60000+scanMs ? Math.min(gap,60000) : 0;
}
// Node: remind the secretary / escalate to the liaison. Returns counts.
function tick(now=Date.now()) {
  const res={reminded:0,escalated:0};
  if (!control.rolesOn()) return res;
  const started=performance.now();
  if (!control.wakeConfig().since) {
    return store.withLock('wake-watch',()=>{
      const w=watchData();
      if (!w.missing_since_reported) {
        health(w,'missing-audit-since',{at:new Date(now).toISOString()});
        w.missing_since_reported=true;
        store.writeJsonAtomic(WATCH(),w);
      }
      flushHealth(w);
      return res;
    });
  }
  store.withLock('wake-watch',()=>flushHealth(watchData()));
  const ledger=readLedger();
  if (!ledger) {alarm('ledger-unreadable','唤醒登记 wakes.json 无法读取，已暂停新的唤醒登记，请处理。'); return res;}
  try {checkAudit();} catch(e) {alarm('audit-failed','唤醒审计失败，已暂停新登记，请处理。'); return res;}
  const tasks=store.listTasks({status:'open',limit:1e6,includeDeliveries:true}).filter(t=>t.to==='claude' && t.controlled);
  const byJob=new Map();
  for (const t of tasks) {
    const key=JSON.stringify([t.controlled.line,t.controlled.id]);
    if (!byJob.has(key)) byJob.set(key,[]);
    byJob.get(key).push(t);
  }
  return store.withLock('wake-watch',()=>{
    const w=watchData(); w.jobs ||= {};
    const live=new Set(tasks.map(t=>t.id));
    for(const id of Object.keys(w.jobs)) if(!live.has(id)) delete w.jobs[id];
    for(const t of tasks) {
      const job=t.controlled.id,target=t.controlled.line,sid=sessionOf(target);
      if (!sid) continue;
      const e=w.jobs[t.id] ||= {job,target};
      const valid=waitingJob(target,job,byJob.get(JSON.stringify([target,job]))).task;
      const observed=valid && observe(sid).listener;
      const gap=now-e.last_sample;
      // Allow time spent actively scanning the previous batch; never credit offline
      // time or more than one minute for a single observation pair.
      const step=observedStep(e.boot===boot && e.last_sample!=null,gap,previousScanMs);
      if (valid && observed==='unknown') {
        e.unknown_ms=(e.unknown_ms || 0)+(e.was_unknown ? step : 0);
        e.was_unknown=true; e.since=null; e.elapsed_ms=0;
        e.last_sample=now; e.boot=boot;
        if (e.unknown_ms>=600000 && !e.unknown_reported) {
          health(w,t.id,{job,target,at:new Date(now).toISOString(),observed_ms:e.unknown_ms});
          e.unknown_reported=true;
        }
        continue;
      }
      const wasUnknown=e.was_unknown;
      e.was_unknown=false; e.unknown_ms=0;
      if (!valid || observed==='own') {
        e.since=null; e.elapsed_ms=0; e.last_sample=null; continue;
      }
      e.elapsed_ms=(e.elapsed_ms || 0)+(wasUnknown ? 0 : step);
      e.since ||= new Date(now).toISOString();
      e.last_sample=now; e.boot=boot;
      const third=ledger.registrations.find(r=>r.job===job && r.attempt===MAX);
      const escalate=third && now>=Date.parse(third.expires_at);
      if (escalate ? e.escalated_at : (e.reminded_at || e.elapsed_ms<REMIND_MS)) continue;
      if (!waitingJob(target,job).task || !['none','proxy'].includes(observe(sid).listener)) continue;
      if (escalate) {
        tell('escalate:'+t.id,sessionOf(collab().liaison),`工作线 ${target} 的派工单 ${job} 已登记 3 次唤醒，第 3 次登记 5 分钟后仍无自己的常驻监听，请处理。`);
        e.escalated_at=store.now(); res.escalated++;
      } else {
        tell('remind:'+t.id,sessionOf(collab().secretary),`工作线 ${target} 有派工单 ${job} 等候其常驻监听已满 5 分钟，请按唤醒规程登记后唤醒。`);
        e.reminded_at=store.now(); res.reminded++;
      }
    }
    store.writeJsonAtomic(WATCH(),w);
    flushHealth(w);
    previousScanMs=performance.now()-started;
    return res;
  });
}
function listenStatus(target) {
  const sid=sessionOf(target);
  if (!sid || !control.rolesOn()) throw fail('需要角色模式及目标 Claude 会话号');
  const {listener,since}=observe(sid);
  const out={target,measured_at:store.now(),listener,since,listening:listener==='unknown'?null:listener!=='none',
    own:listener==='unknown'?null:listener==='own',busy:null,waiting_jobs:[]};
  try {out.busy=!!require('./transcripts').sessionInfo('claude',{id:sid}).busy;} catch {}
  const w=watchData().jobs || {};
  out.waiting_jobs=store.listTasks({status:'open',limit:1e6,includeDeliveries:true})
    .filter(t=>t.to==='claude' && t.controlled?.line===target && waitingJob(target,t.controlled.id).task)
    .map(t=>({job:t.controlled.id,task_id:t.id,since:w[t.id]?.since || null,observed_wait_ms:w[t.id]?.elapsed_ms || 0}));
  return out;
}

module.exports = { register, tick, listenStatus, BODY, BODY_SHA, readLedger, observedStep };
