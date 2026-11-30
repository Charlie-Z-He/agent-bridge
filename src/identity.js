'use strict';
// Who is really sending (managed channel, role mode). Only identities the bridge can check count;
// what a caller says about itself (my_session, an environment variable of its own shell, a session
// id another machine reports) does not. Missing evidence = refused.
//
// Trust root: the Claude desktop app (Claude.exe under C:\Program Files\WindowsApps\Claude_*, not
// writable by the user; other install paths only if listed in managedChannel.trustedClaudeParents).
// A Claude Code process (claude.exe) counts only if that app is its parent and it started after it.
// Processes are identified by pid AND OS start time (no PID reuse), sessions are read from the real
// environment of the bridge MCP server that this claude.exe started (process memory, not a file).
//
//   MCP server (Claude): its own CLAUDE_CODE_SESSION_ID, its parent a trusted claude.exe; a
//                        my_session that differs is refused.
//   MCP server (Codex):  the Codex app shares its MCP servers between threads and gives them no thread
//                        id (no CODEX_THREAD_ID in any of them, measured 2026-11-28) → never verified.
//   CLI / listener:      the nearest trusted claude.exe above it, then the CLAUDE_CODE_SESSION_ID in the
//                        environment of the one `agent-bridge serve --as claude` that claude.exe started.
//   another machine:     sender agent becomes "<agent>@<host>" (the role registry must list it like
//                        that, otherwise the route refuses); the sending node must have verified it and
//                        it must not be one of this machine's sessions.
// Limit: every process runs as the same Windows account here; such a process can also edit this
// code or the configuration. These checks stop impersonation through the bridge's own interfaces,
// not a deliberately malicious process of the same account.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const store = require('./store');

// OS start times as exact decimal strings (FILETIME exceeds Number precision); compared as BigInt.
const later = (a, b) => BigInt(a) > BigInt(b);
const DESKTOP = /^C:\\Program Files\\WindowsApps\\Claude_[^\\]+\\app\\Claude\.exe$/i;
const isClaudeCode = (p) => !!p && /^claude\.exe$/i.test(p.name || '');
const isBridgeServer = (p) => !!p && /agent-bridge(\.js)?["']?\s+serve\s+--as\s+claude\b/i.test(p.cmd || '');

let cache = null;
function procTable() {
  if (cache && Date.now() - cache.at < 3000) return cache.map;
  if (process.platform !== 'win32') return null; // identities are only verified on Windows hosts
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,ExecutablePath,CommandLine,@{n='Birth';e={if ($_.CreationDate) { [string]$_.CreationDate.ToFileTimeUtc() } else { '0' }}} | ConvertTo-Json -Compress"],
  { encoding: 'utf8', windowsHide: true, timeout: 30000, maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0 || !r.stdout) return null;
  let rows; try { rows = JSON.parse(r.stdout); } catch { return null; }
  const map = new Map();
  for (const x of [].concat(rows)) map.set(x.ProcessId, { pid: x.ProcessId, ppid: x.ParentProcessId, name: x.Name, exe: x.ExecutablePath || '', cmd: x.CommandLine || '', birth: /^\d+$/.test(String(x.Birth)) && String(x.Birth) !== '0' ? String(x.Birth) : '' });
  cache = { at: Date.now(), map };
  return map;
}
function trustedParents() {
  try { const cfg=store.readJson(store.p('config.json'),{}); const roots=cfg.managedChannel?.trustedClaudeParents ?? (cfg.outboundVerify===true ? cfg.trustedClaudeParents : undefined); return (Array.isArray(roots) ? roots : []).map((x) => path.resolve(String(x)).toLowerCase()); } catch { return []; }
}
// A Claude Code process started by the Claude desktop app (after it: no PID reuse).
function trustedClaude(p, t) {
  if (!isClaudeCode(p)) return false;
  const parent = t.get(p.ppid);
  if (!parent || !parent.birth || !p.birth || later(parent.birth, p.birth)) return false;
  const exe = String(parent.exe || '');
  return DESKTOP.test(exe) || (exe && trustedParents().includes(path.resolve(exe).toLowerCase()));
}
function ancestorClaude(pid, t) {
  let p = t.get(pid);
  for (let i = 0; p && i < 64; i++) { if (!p.birth) return null; if (trustedClaude(p, t)) return p; const up = t.get(p.ppid); if (!up || !up.birth || later(up.birth, p.birth)) return null; p = up; }
  return null;
}

// CLAUDE_CODE_SESSION_ID of other processes, read from their memory (same user). pid → value|null.
const PEB = `param([string]$ids)
Add-Type -TypeDefinition @"
using System; using System.Runtime.InteropServices;
public static class PEnvAB {
  [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(int a, bool b, int pid);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
  [DllImport("kernel32.dll")] static extern bool IsWow64Process(IntPtr h, out bool wow);
  [DllImport("kernel32.dll")] static extern bool GetProcessTimes(IntPtr h, out long creation, out long exit, out long kernel, out long user);
  [DllImport("kernel32.dll")] static extern bool GetExitCodeProcess(IntPtr h, out uint code);
  [DllImport("kernel32.dll")] static extern bool ReadProcessMemory(IntPtr h, IntPtr addr, byte[] buf, IntPtr size, out IntPtr read);
  [DllImport("ntdll.dll")] static extern int NtQueryInformationProcess(IntPtr h, int cls, ref PBI pbi, int len, out int ret);
  [StructLayout(LayoutKind.Sequential)] struct PBI { public IntPtr R1; public IntPtr Peb; public IntPtr R2a; public IntPtr R2b; public IntPtr Pid; public IntPtr R3; }
  static byte[] Rd(IntPtr h, IntPtr a, int n) { var b = new byte[n]; IntPtr r; if (!ReadProcessMemory(h, a, b, (IntPtr)n, out r) || r.ToInt64()!=n) throw new Exception("read"); return b; }
  public static string Get(int pid, long birth) {
    IntPtr h = OpenProcess(0x0410, false, pid); if (h == IntPtr.Zero) throw new Exception("open");
    try { bool wow; long creation,exit,kernel,user; uint code;
      if(IntPtr.Size!=8 || !IsWow64Process(h,out wow) || wow ||
         !GetProcessTimes(h,out creation,out exit,out kernel,out user) || exit!=0 ||
         creation/10!=birth/10) throw new Exception("process identity"); // CIM precision: microseconds
      var pbi = new PBI(); int ret;
      if(NtQueryInformationProcess(h,0,ref pbi,Marshal.SizeOf(pbi),out ret)!=0 || pbi.Peb==IntPtr.Zero)
        throw new Exception("process state");
      IntPtr pp = (IntPtr)BitConverter.ToInt64(Rd(h, pbi.Peb + 0x20, 8), 0);
      IntPtr env = (IntPtr)BitConverter.ToInt64(Rd(h, pp + 0x80, 8), 0);
      long size = BitConverter.ToInt64(Rd(h, pp + 0x3F0, 8), 0); if (size <= 0 || size > (1 << 20)) size = 65536;
      var bytes=Rd(h,env,(int)size);
      if(!GetExitCodeProcess(h,out code) || code!=259) throw new Exception("exited");
      return System.Text.Encoding.Unicode.GetString(bytes); } finally { CloseHandle(h); } }
}
"@
$o = @{}
foreach ($item in $ids.Split(',')) { $id,$birth=$item.Split(':'); try { $v = [PEnvAB]::Get([int]$id,[long]$birth).Split([char]0) | Where-Object { $_ -like 'CLAUDE_CODE_SESSION_ID=*' } | Select-Object -First 1; $o[$id] = if ($v) { $v.Substring(23) } else { $null } } catch { $o[$id] = $null } }
$o | ConvertTo-Json -Compress`;
function sessionEnvOf(pids) {
  if (!pids.length) return {};
  const f = path.join(os.tmpdir(), `agent-bridge-peb-${process.pid}.ps1`);
  try {
    fs.writeFileSync(f, PEB);
    const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', f, pids.join(',')], { encoding: 'utf8', windowsHide: true, timeout: 60000 });
    if (r.status !== 0) return {};
    return JSON.parse(r.stdout || '{}') || {};
  } catch { return {}; } finally { try { fs.rmSync(f, { force: true }); } catch {} }
}

// The conversation process `pid` runs in → { session, claude: {pid, birth}, proc: {pid, birth} } or { session: null, why }.
function sessionOfProcess(pid) {
  const t = procTable();
  if (!t) return { session: null, why: '读不到进程表' };
  const me = t.get(pid);
  if (!me) return { session: null, why: '进程不存在' };
  const c = ancestorClaude(pid, t);
  if (!c) return { session: null, why: '不是在 Claude 应用的会话里运行的' };
  const children = [...t.values()].filter(p => p.ppid === c.pid);
  if (children.some(p=>!p.cmd || !p.birth)) return {session:null, why:'子进程列表身份不完整'};
  const servers = children.filter(p => isBridgeServer(p) && !later(c.birth, p.birth));
  if (!servers.length) return { session: null, why: '这个 Claude 会话没有在运行的桥接 MCP 进程（重启应用后再试）' };
  const env = sessionEnvOf(servers.map((p) => p.pid + ':' + p.birth));
  const sessions=servers.map((p) => env[String(p.pid)]);
  if (sessions.some(s=>typeof s!=='string' || !s)) return {session:null, why:'候选 MCP 进程的会话身份未全部核实'};
  const ids = [...new Set(sessions)];
  if (ids.length !== 1) return { session: null, why: ids.length ? '同一 Claude 进程下有多个会话，无法区分' : '读不到桥接 MCP 进程的会话号' };
  return { session: ids[0], claude: { pid: c.pid, birth: c.birth }, proc: { pid: me.pid, birth: me.birth } };
}

// → { session } or { session: null, why }.
let parentOk = null;
function mcpIdentity(agent, envSession, claimed) {
  if (agent !== 'claude') return { session: null, why: 'Codex 应用的 MCP 进程由多个线程共用，没有线程号，无法确认发送方' };
  if (!envSession) return { session: null, why: '本 MCP 进程没有会话号' };
  if (claimed && claimed !== envSession) return { session: null, why: `my_session（${claimed}）与本会话不符` };
  if (parentOk === null) {
    const t = procTable(); if (!t) return { session: null, why: '读不到进程表' };
    const me = t.get(process.pid); const parent = t.get(process.ppid);
    parentOk = !!me && !!parent && trustedClaude(parent, t) && !!me.birth && !later(parent.birth, me.birth);
  }
  if (!parentOk) return { session: null, why: '本 MCP 进程不是由 Claude 应用的会话直接启动的' };
  return { session: envSession };
}
function cliIdentity(agent, claimedEnv) {
  if (agent !== 'claude') return { session: null, why: '命令行调用只能核实 Claude 会话' };
  const v = sessionOfProcess(process.pid);
  if (!v.session) return v;
  if (claimedEnv && claimedEnv !== v.session) return { session: null, why: '环境变量里的会话号与实际会话不符' };
  return v;
}
// Is process {pid, birth} still that same process?
function sameProcess(pid, birth) { const t = procTable(); const p = t && t.get(pid); return !!p && !!birth && p.birth === String(birth); }

// A session another machine says its caller is. → { agent: "<agent>@<host>", session } or { session: null, why }.
function remoteIdentity(agent, session, host, senderVerified) {
  if (!senderVerified) return { session: null, why: `${host} 未能核实发送方（该机需更新桥接）` };
  if (!['claude','codex'].includes(agent) || !host || !session) return { session:null, why:'缺有效代理、会话号或来源主机' };
  const transcripts = require('./transcripts');
  for (const a of store.AGENTS) {
    let local;
    try { local = transcripts.findFile(a, session); } catch (e) { return { session: null, why: `无法确认是否为本机会话：${e.message}` }; }
    if (local) return { session: null, why: '声称的是本机会话' };
  }
  return { agent: `${agent}@${String(host).toLowerCase()}`, session };
}

module.exports = { mcpIdentity, cliIdentity, remoteIdentity, sessionOfProcess, sameProcess, procTable, _reset: () => { cache = null; parentOk = null; } };
