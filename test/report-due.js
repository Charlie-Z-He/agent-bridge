'use strict';
// A handed-over controlled order whose thread has stopped must raise "report due" once per order,
// whatever expectation is registered; no alert while the thread still runs or before it worked.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'bridge-reportdue-'));
process.env.AGENT_BRIDGE_HOME = root;
const ex = require('../src/expect');
try {
  const now = Date.parse('2000-01-01T01:00:00Z');
  const handed = '2000-01-01T00:30:00.000Z';
  const base = { running: false, open_turn: false, queued: 0, delivering: null, error: null,
    awaiting_report: 'task_x', report_order: 'order-1', handed_off_at: handed, last_activity: '2000-01-01T00:50:00.000Z', quiet_minutes: 10 };
  const codes = (e, o) => ex.compare(e, o, now).filter((f) => f.level === 'alert').map((f) => f.code);
  for (const state of ['idle', 'working', 'waiting']) {
    assert.deepEqual(codes({ state, set_at: '1999-12-31T00:00:00.000Z' }, base), ['report_due:order-1'], state);
  }
  const e = { state: 'idle', set_at: '1999-12-31T00:00:00.000Z' };
  assert.deepEqual(codes(e, { ...base, report_order: 'order-2' }), ['report_due:order-2'], 'keyed by order');
  assert.deepEqual(codes(e, { ...base, open_turn: true, running: true }), [], 'still running');
  assert.deepEqual(codes(e, { ...base, delivering: 'task_y' }), [], 'being delivered');
  assert.deepEqual(codes(e, { ...base, last_activity: '2000-01-01T00:20:00.000Z', quiet_minutes: 40 }), [], 'has not worked since the hand-over');
  assert.deepEqual(codes(e, { ...base, quiet_minutes: 0 }), [], 'just stopped');
  assert.deepEqual(codes(e, { ...base, awaiting_report: undefined, report_order: undefined }), [], 'no order pending');
  assert.match(ex.compare(e, base, now)[0].text, /order-1.*尚未收到最终回报/);
  console.log('PASS report due: one alert per handed-over order once its thread has stopped');
} finally { fs.rmSync(root, { recursive: true, force: true }); }
