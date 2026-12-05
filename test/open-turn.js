'use strict';
// open_turn must reflect the LAST turn only: an old start whose end was never written must not keep
// the thread "in a turn" for good (a controlled hand-off waits on open_turn and would never deliver).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'bridge-openturn-'));
process.env.AGENT_BRIDGE_HOME = path.join(root, 'bridge');
process.env.CODEX_HOME = path.join(root, 'codex');
const tr = require('../src/transcripts');
try {
  const dir = path.join(process.env.CODEX_HOME, 'sessions', '2000', '01', '01');
  fs.mkdirSync(dir, { recursive: true });
  const L = (o) => JSON.stringify(o) + '\n';
  const EV = (type) => L({ type: 'event_msg', payload: { type } });
  const make = (id, events) => {
    const f = path.join(dir, `rollout-2000-01-01T00-00-00-${id}.jsonl`);
    fs.writeFileSync(f, L({ type: 'session_meta', payload: { id, cwd: root, originator: 'Codex Desktop' } }) + events.map(EV).join(''));
    const old = new Date(Date.now() - 3600e3); fs.utimesSync(f, old, old);
    return tr.sessionInfo('codex', { id });
  };
  const A = '00000000-0000-4000-8000-0000000000a1', B = '00000000-0000-4000-8000-0000000000b2',
        C = '00000000-0000-4000-8000-0000000000c3', D = '00000000-0000-4000-8000-0000000000d4';
  // Unpaired starts in the past, last turn completed → idle.
  assert.equal(make(A, ['task_started', 'task_started', 'task_started', 'task_complete', 'task_started', 'task_complete']).open_turn, false);
  // Last event is a start → a turn is open.
  assert.equal(make(B, ['task_started', 'task_complete', 'task_started']).open_turn, true);
  // Aborted last turn → idle.
  assert.equal(make(C, ['task_started', 'task_started', 'turn_aborted']).open_turn, false);
  // No turn at all → idle.
  assert.equal(make(D, []).open_turn, false);
  console.log('PASS open_turn follows the last turn event only');
} finally { fs.rmSync(root, { recursive: true, force: true }); }
