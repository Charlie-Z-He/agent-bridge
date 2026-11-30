'use strict';
// Start a fresh CLI/MCP/worker process with an empty application environment.
// Override only home resolution for isolation; an attempted launch trips a counting stub.
const fs=require('node:fs'), os=require('node:os'), path=require('node:path');
const assert=require('node:assert/strict');
const {spawnSync}=require('node:child_process');
const root=fs.mkdtempSync(path.join(os.tmpdir(),'bridge-managed-test-'));
const line='00000000-0000-4000-8000-000000000101';
const home=path.join(root,'.agent-bridge');
const sessionDir=path.join(root,'.codex','sessions','2000','01','01');
const script=path.resolve(__dirname,'../bin/agent-bridge.js');
function child(code) {
  const setup=`
    const home=${JSON.stringify(root)};
    require('node:os').homedir=()=>home;
    if(Object.keys(process.env).some(k=>/^(AGENT_BRIDGE|CODEX|CLAUDE)/.test(k))) throw Error('unexpected settings');
    const cp=require('node:child_process');
    cp.spawn=cp.spawnSync=()=>{require('node:fs').appendFileSync(home+'/launches','1');throw Error('unexpected launch')};
  `;
  return spawnSync(process.execPath,['-e',setup+code],{cwd:root,env:{},encoding:'utf8',timeout:10000});
}
try {
  fs.mkdirSync(path.join(home,'tasks'),{recursive:true});
  fs.mkdirSync(sessionDir,{recursive:true});
  fs.writeFileSync(path.join(sessionDir,'rollout-fixture-'+line+'.jsonl'),JSON.stringify({
    type:'session_meta',payload:{id:line,cwd:root,originator:'Codex Desktop'}
  })+'\n');
  fs.writeFileSync(path.join(home,'config.json'),JSON.stringify({managedChannel:{
    config:path.join(root,'deliberately-missing.json'),lines:[line]
  }}));
  const cli=JSON.stringify(script), sid=JSON.stringify(line);
  const blocked=child(`process.argv=[process.execPath,${cli},'say','codex',${sid},'--expect-reply','test'];require(${cli})`);
  assert.notEqual(blocked.status,0);
  assert.match(blocked.stderr,/channel_control.py send/);
  const mcp=JSON.stringify(path.resolve(__dirname,'../src/mcp.js'));
  const refused=child(`require(${mcp}).tools('claude','codex').find(t=>t.name==='bridge_session_send')
    .run({agent:'codex',session:${sid},message:'test',expect_reply:true}).catch(e=>{console.error(e.message);process.exitCode=1})`);
  assert.notEqual(refused.status,0);
  assert.match(refused.stderr,/channel_control.py send/);
  assert.deepEqual(fs.readdirSync(path.join(home,'tasks')),[]);
  const tid='task_workerfixture', task=path.join(home,'tasks',tid+'.json');
  fs.writeFileSync(task,JSON.stringify({id:tid,status:'open',mode:'session',to:'codex',
    session:{id:line,delivery:'queue'},details:'ordinary',queued:true,dequeued:false}));
  const worker=child(`process.argv=[process.execPath,${cli},'run-task','task_workerfixture'];require(${cli})`);
  assert.notEqual(worker.status,0);
  assert.match(JSON.parse(fs.readFileSync(task)).result || '',/channel_control.py send/,worker.stderr || worker.stdout);
  for(const file of ['messages.jsonl','expect-awaits.json','watches.json'])
    assert.equal(fs.existsSync(path.join(home,file)),false,file);
  assert.equal(fs.existsSync(path.join(root,'launches')),false);
  const configFile=path.join(home,'config.json'), good=fs.readFileSync(configFile);
  const check=JSON.stringify(path.resolve(__dirname,'../src/controlled.js'));
  for (const bad of ['{','null','[]',JSON.stringify({managedChannel:{lines:[line],config:'relative'}}),
      JSON.stringify({managedChannel:{config:root,lines:[line],rolesEnabled:'false'}})]) {
    fs.writeFileSync(configFile,bad);
    for (const id of [line,'ordinary-session']) {
      const r=child(`require(${check}).requireOrdinaryAllowed('codex',${JSON.stringify(id)})`);
      assert.notEqual(r.status,0);
      assert.match(r.stderr,/暂停向所有 Codex 会话投递普通消息.*恢复最近有效配置/);
    }
  }
  fs.writeFileSync(configFile,good);
  assert.equal(child(`require(${check}).requireOrdinaryAllowed('codex','ordinary-session')`).status,0);
  assert.equal(fs.existsSync(path.join(root,'launches')),false);
  console.log('PASS: empty-env CLI / MCP / queued worker; zero launches, messages and reply reminders');
} finally {
  fs.rmSync(root,{recursive:true,force:true});
}
