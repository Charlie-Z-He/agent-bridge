'use strict';
// A real process tree rooted at the suite. Hide the runner's ancestors from
// the CIM snapshot so a developer's Claude desktop cannot become a test identity.
const cp = require('node:child_process');
const assert = require('node:assert/strict');

function isolate(rootPid) {
  const spawnSync = cp.spawnSync;
  cp.spawnSync = function(command, args, ...rest) {
    const result = spawnSync.call(this, command, args, ...rest);
    if (!/powershell\.exe$/i.test(command) || !Array.isArray(args) ||
        !args.some(arg => typeof arg === 'string' && arg.startsWith('Get-CimInstance Win32_Process |')) ||
        result.status !== 0) return result;
    const rows = [].concat(JSON.parse(result.stdout));
    const visible = new Set([rootPid]);
    let before;
    do {
      before = visible.size;
      for (const row of rows) if (visible.has(row.ParentProcessId)) visible.add(row.ProcessId);
    } while (visible.size !== before);
    const scoped = rows.filter(row => visible.has(row.ProcessId));
    assert.ok(scoped.some(row => row.ProcessId === process.pid), 'process outside this test tree');
    for (const row of scoped) if (row.ProcessId === rootPid) row.ParentProcessId = 0;
    return {...result, stdout:JSON.stringify(scoped)};
  };
}

// Only test programs import or preload this file. No installed CLI or MCP
// consults the fixture variable. Child Node processes inherit the same boundary.
if (process.env.BRIDGE_TEST_TREE_ROOT) isolate(Number(process.env.BRIDGE_TEST_TREE_ROOT));
module.exports = function startTree() {
  isolate(process.pid);
  return {BRIDGE_TEST_TREE_ROOT:String(process.pid), NODE_OPTIONS:'--require '+JSON.stringify(__filename.replace(/\\/g,'/'))};
};
