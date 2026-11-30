'use strict';
// Gap 3, bridge side — control pointers ("控制库有新动态，请查一次状态。"). Interface by the main line
// (control-side bridge interface spec): the control script lists pending pointers (`pointer-list`, read-only, one per
// recipient); the bridge delivers that one fixed sentence to the recipient and, only once it has its own
// evidence of delivery, confirms with `pointer-ack --recipient R --id ID`.
//
//   - Recipients: only hub and service lines (route check as a bridge notice: target -> target);
//     worker lines are never given one. Text: always the bridge's own fixed sentence; a pointer whose text
//     differs is refused, not passed on. Pointers do not go through the controlled hand-off queue, so a
//     stop does not hold them.
//   - Claude recipient: a notice in its inbox; delivered = read by that conversation itself (receipts of
//     bridge_inbox / its own listener, src/expect.js).
//   - Codex recipient: a bridge message into the thread through the normal session queue (waits while
//     the thread is busy, merges with waiting messages, never interrupts a turn; the reply is not relayed);
//     delivered = the turn carrying it started.
//   - (recipient, id) is kept in pointers.json: listed again (after a restart, or before the ack went
//     through) it is not sent again; the ack is retried until it succeeds. Queued / busy / unsure is
//     never acked.
const store = require('./store');

const TEXT = '控制库有新动态，请查一次状态。';
const FILE = () => store.p('pointers.json');

function control(action, args = []) {
  const c = require('./controlled').runtime();
  if (!c) throw new Error('managed channel runtime not available');
  const r = require('child_process').spawnSync(c.python, ['-B', '-X', 'utf8', c.script, '--db', c.db, action, ...args], { encoding: 'utf8', windowsHide: true, timeout: 30000 });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`${action} failed: ${(r.stdout || r.stderr || '').slice(0, 500)}`);
  return JSON.parse(r.stdout || '{}');
}
const key = (p) => `${p.recipient}|${p.id}`;
function parseRecipient(r) { const m = /^(claude|codex):([\w.-]+)$/.exec(String(r || '')); return m ? { agent: m[1], session: m[2] } : null; }

// Deliver new pointers; ack delivered ones. Returns counts.
function tick() {
  return store.withLock('control-pointers', tickLocked);
}
function tickLocked() {
  const res = { sent: 0, acked: 0, refused: 0, waiting: 0 };
  let list;
  try { list = control('pointer-list').pointers || []; } catch (e) { return { ...res, error: e.message }; }
  const known = store.readJson(FILE(), {});
  const save = () => store.writeJsonAtomic(FILE(), known);
  for (const p of list) {
    if (!p || typeof p.id !== 'string' || !/^ptr_[\w-]+$/.test(p.id)) continue;
    const k = key(p);
    let rec = known[k];
    // A refused pointer is judged again only every 10 minutes (roles may change); a failed one backs
    // off 30 s, 1, 2, 4 ... up to 10 minutes - not on every 5-second round.
    const retryDue = rec && ['failed', 'refused'].includes(rec.state) && Date.now() >= Date.parse(rec.next_try || 0);
    if (!rec || retryDue) {
      const tries = rec && rec.state === 'failed' ? (rec.tries || 0) + 1 : 0;
      const who = parseRecipient(p.recipient);
      let why = null;
      if (!who) why = 'bad recipient';
      else if (p.text !== TEXT) why = 'pointer text is not the fixed sentence';
      else { try { require('./controlled').requireOrdinaryAllowed(who.agent, who.session, null); } catch (e) { why = e.message; } }
      if (why) { known[k] = { state: 'refused', why, at: store.now(), next_try: new Date(Date.now() + 600000).toISOString() }; save(); res.refused++; continue; }
      rec = known[k] = { state: 'queued', recipient: p.recipient, id: p.id, at: store.now() };
      try {
        if (who.agent === 'claude') {
          const id = 'msg_ptr_' + require('crypto').createHash('sha256').update(k).digest('hex');
          const m = store.allMessages().find(x => x.id === id && x.to_session === who.session && x.body === TEXT)
            || store.sendMessage({ id, notice: true, from: 'codex', to: 'claude', to_session: who.session, thread: 'control-pointer', body: TEXT });
          rec.msg_id = m.id;
        } else {
          const s = require('./transcripts').sessionInfo('codex', { id: who.session });
          const prior = store.listTasks({limit:1e6,includeDeliveries:true}).find(x => x.pointer_id === p.id && x.session?.id === who.session);
          const t = prior || require('./dispatch').startSessionSend({ pointerId:p.id, merge:false, from: 'claude', to: 'codex', session: s, message: TEXT, thread: 'control-pointer', queue: true, notice: true, no_reply_relay: true });
          rec.task_id = t.id;
        }
        res.sent++;
      } catch (e) { rec.state = 'failed'; rec.why = e.message; rec.tries = tries; rec.next_try = new Date(Date.now() + Math.min(600000, 30000 * 2 ** tries)).toISOString(); }
      save();
    }
    if (rec.state === 'queued' && delivered(rec)) { rec.state = 'delivered'; rec.delivered_at = store.now(); save(); }
    if (rec.state === 'delivered') {
      try { const ack = control('pointer-ack', ['--recipient', p.recipient, '--id', p.id]);
        if (!ack.acknowledged) throw new Error('控制库未确认此指针'); rec.state = 'acked'; rec.acked_at = store.now(); save(); res.acked++; }
      catch (e) { rec.ack_error = e.message; save(); }
    } else if (rec.state === 'queued') res.waiting++;
  }
  return res;
}
// The bridge's own evidence that the recipient has it.
function delivered(rec) {
  const who = parseRecipient(rec.recipient);
  if (rec.msg_id) {
    const r = store.readJson(store.p('expect-receipts.json'), {})[rec.msg_id];
    return !!r && r.by === who.session && ['inbox', 'listen'].includes(r.how);
  }
  if (rec.task_id) {
    const t = store.getTask(rec.task_id);
    return !!t && t.session?.id === who.session && !!t.dispatch?.turn_started;
  }
  return false;
}

module.exports = { tick, TEXT };
