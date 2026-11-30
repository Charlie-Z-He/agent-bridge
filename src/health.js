'use strict';
// Can this machine run the agents headlessly? The Claude desktop app signs in its own sessions,
// but a separate `claude -p` run (dispatch, headless resume) uses the CLI's own login, which may be
// missing. Checked before such runs and reported by the node to the hub (bridge_hosts).
const { spawnSync } = require('child_process');
const store = require('./store');

// { logged_in: true|false|null, method?, detail? } (null = could not tell)
function claudeLogin() {
  const cfg = store.config().claude;
  const bin = cfg.bin;
  try {
    const shell = store.needsShell(bin);
    const q = (s) => (shell && /\s/.test(s) ? `"${s}"` : s);
    const r = spawnSync(q(bin), (cfg.authArgs || ['auth', 'status', '--json']).map(q), { shell, windowsHide: true, timeout: 20000, encoding: 'utf8' });
    if (r.error) return { logged_in: null, detail: `could not run ${bin}: ${r.error.message}` };
    const out = String(r.stdout || '');
    const j = JSON.parse(out.slice(out.indexOf('{'), out.lastIndexOf('}') + 1));
    if (typeof j.loggedIn !== 'boolean') return { logged_in: null, detail: 'unexpected auth status output' };
    return { logged_in: j.loggedIn, method: j.authMethod || undefined, expires: j.loginExpiresAt || undefined };
  } catch (e) {
    return { logged_in: null, detail: e.message.slice(0, 200) };
  }
}

// CLI output that is an error from the tool itself, not the agent's answer.
const CLI_FAILURES = [
  [/not logged in|please run \/login|run `?claude login|invalid api key|oauth token (has )?expired|authentication_error|credit balance is too low/i,
    (agent, host) => `${agent} CLI on ${host} is not signed in (headless runs use the CLI's own login, separate from the desktop app). Fix: on ${host}, open a terminal and run "claude", then /login (or "claude auth login"); then send again.`],
];
function explainFailure(agent, text) {
  const host = store.hostName() || 'this machine';
  for (const [re, msg] of CLI_FAILURES) if (re.test(text || '')) return msg(agent, host);
  return null;
}

function machine() {
  return { claude_cli: { ...claudeLogin(), checked: store.now() } };
}

module.exports = { claudeLogin, explainFailure, machine };
