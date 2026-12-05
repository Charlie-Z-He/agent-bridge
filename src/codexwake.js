'use strict';
// Start the queued messages of a Codex desktop thread without bringing the app to the front.
//
// `codex queue` only puts a message into the thread's queue (queue_1.sqlite); the desktop app runs it
// once it resumes the thread, which normally happens when the user opens it. Opening
// codex://threads/<id> does that but navigates to the thread and focuses the window.
//
// The desktop app (checked with OpenAI.Codex 26.1120.6357, codex-cli 0.171.0-alpha.13) also handles
// codex://threads/wake/<uuid>, no query or hash: it asks its own app-server thread/queue/list and, if
// something is queued, resumes the thread there - no navigation, no window shown or focused. When the
// app is not running, a launch with only wake links starts it without a window. Not documented by
// Codex; read from the app's code and checked on this machine (the foreground window did not change).
//
// Before opening the link the queue is read through a short-lived `codex app-server`
// (thread/queue/list, experimental): nothing queued, nothing to wake. --wait polls the same queue
// until it is empty (the app took the message, the turn started).
const { spawn } = require('child_process');
const path = require('path');
const store = require('./store');

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

// A thread id, a codex://threads/<id> link, or a prefix of a local Codex thread.
function threadId(arg) {
  const s = String(arg || '').trim();
  const m = s.match(UUID);
  if (m) return m[0].toLowerCase();
  if (/^[0-9a-f-]{6,}$/i.test(s)) {
    const f = require('./transcripts').findFile('codex', s);
    const hit = f && path.basename(f).match(UUID);
    if (hit) return hit[0].toLowerCase();
  }
  throw new Error(`not a Codex thread: "${s}" (give its id, a prefix of it, or codex://threads/<id>)`);
}

const link = (id) => `codex://threads/wake/${id}`;

// Open the link through the system URL handler, detached and hidden. AGENT_BRIDGE_URL_OPENER (an
// executable called with the link) replaces the system handler in tests.
function openLink(url) {
  const custom = process.env.AGENT_BRIDGE_URL_OPENER;
  const [cmd, args] = custom ? [custom, [url]]
    : process.platform === 'win32' ? ['rundll32.exe', ['url.dll,FileProtocolHandler', url]]
    : process.platform === 'darwin' ? ['open', ['-g', url]]            // -g: do not bring the app forward
    : null;
  if (!cmd) throw new Error(`waking a Codex desktop thread is not supported on ${process.platform}`);
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true });
    p.on('error', (e) => reject(new Error(`could not open ${url}: ${e.message}`)));
    p.on('spawn', () => { p.unref(); resolve(); });
  });
}

async function queueCount(call, id) {
  const r = await call('thread/queue/list', { threadId: id, limit: 100 });
  return (r && Array.isArray(r.data) ? r.data.length : 0) + (r && r.nextCursor ? 1 : 0);
}

// wake(thread, { force, waitSeconds }) -> { thread, link, queued, woken, started?, check_error?, note }
async function wake(arg, { force = false, waitSeconds = 0 } = {}) {
  const id = threadId(arg);
  const { withAppServer } = require('./codexthreads');
  const wait = Math.max(0, Math.min(600, Number(waitSeconds) || 0));
  const out = { thread: id, link: link(id), queued: null, woken: false };
  let check = null;
  try { out.queued = await withAppServer((call) => queueCount(call, id), { experimental: true, timeoutMs: 30000 }); }
  catch (e) { check = e.message; out.check_error = check; }
  if (out.queued === 0 && !force) {
    out.note = 'nothing queued for this thread: the app would do nothing, the link was not opened (--force opens it anyway)';
    return out;
  }
  await module.exports._open(out.link);
  out.woken = true;
  if (wait && !check) {
    const until = Date.now() + wait * 1000;
    out.started = await withAppServer(async (call) => {
      while (Date.now() < until) {
        await new Promise((r) => setTimeout(r, module.exports._pollMs));
        if ((await queueCount(call, id)) === 0) return true;
      }
      return false;
    }, { experimental: true, timeoutMs: wait * 1000 + 30000 }).catch((e) => { out.check_error = e.message; return null; });
  }
  out.note = out.started === true ? 'the app took the queued message: the turn has started (in the background)'
    : out.started === false ? `still queued after ${wait}s: the thread may be busy with a turn (queued messages run when it ends), or the app did not handle the link`
    : check ? 'link opened; the queue could not be read, so it is not known whether anything was waiting'
    : 'link opened: the app resumes the thread in the background if it is idle (queued messages run when its current turn ends)';
  return out;
}

module.exports = { wake, threadId, link, _open: openLink, _pollMs: 3000 };
