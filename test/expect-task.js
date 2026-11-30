'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'bridge-expect-'));
process.env.AGENT_BRIDGE_HOME = root;
const store = require('../src/store'), ex = require('../src/expect');
try {
  store.ensure();
  ex.setNotify('sender');
  const make = (title) => {
    const t = store.createTask({title, from:'claude', from_session:'sender', to:'codex', mode:'session'});
    store.updateTask(t.id,x=>{x.session={id:'worker'};x.queued=true;});
    ex.awaitReply({task_id:t.id,thread:'worker',asked_by:'sender'});
    ex.autoWorking({thread:'worker',from_session:'sender',message:title,task_id:t.id});
    return t.id;
  };
  const a=make('A'), b=make('B');
  assert.equal(ex.otherPending(store.getTask(b))[0].state,'排队中');
  store.sendMessage({from:'codex',from_session:'worker',to:'claude',to_session:'sender',task_id:a,body:'A reply'});
  let rows=ex.refreshAwaits();
  assert.equal(rows.find(x=>x.task_id===a).queue_state,'已答');
  assert.equal(rows.find(x=>x.task_id===b).reply,null);
  assert.match(ex.render([]),/排队中/);
  // Registration can cross a whole-second boundary after the task was created.
  const d=ex.load(); d.threads.worker.set_at=new Date(Date.now()+5000).toISOString();
  store.writeJsonAtomic(store.p('expectations.json'),d);
  assert.deepEqual(ex.status()[0].awaits,[{task_id:a,state:"已答"},{task_id:b,state:"排队中"}]);
  require('../src/dispatch').withdraw(b,'sender');
  assert.deepEqual(Object.keys(ex.load().threads.worker.auto_tasks),[a]);
  require('../src/dispatch').withdraw(a,'sender');
  assert.equal(ex.load().threads.worker,undefined);
  const c=make('C');
  ex.set({thread:'worker',state:'waiting',by_session:'sender'});
  require('../src/dispatch').withdraw(c,'sender');
  assert.equal(ex.load().threads.worker.state,'waiting');
  console.log('PASS task-specific replies, queue stage, independent withdrawal and manual expectation');
} finally {fs.rmSync(root,{recursive:true,force:true});}
