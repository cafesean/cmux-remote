'use strict';
// p57 H1: the Bridge's health list. One module owns the checks; each answers
//   { id, state: 'ok'|'warn'|'broken', reason, fix: 'auto'|'button'|'steps'|null, since }
// `since` is when the check entered its current state (kept across runs while the state holds).
// Every check is read-only and never throws: a probe that fails is a state, not a crash.
// Reasons are generic sentences: no paths, hostnames, names or secrets (the list leaves the Mac).
//
// deps (all optional except where a check needs them):
//   backend          'cmux' | 'tmux' (tmux: the cmux checks answer ok, not checked)
//   cmuxProbe()      -> Promise<{ ok: boolean, denied?: boolean }>  cmux socket reachable / access allowed
//   cmuxVersion()    -> Promise<{ version, min, supported }>        lib/cmux-version.js assessCmuxVersion
//   statusSource()   -> { claude, hook, transcript, none, at } | null   newest list build (sessions/routes.js)
//   home             home dir whose .claude/settings.json holds the hooks
//   readFile(p)      -> Promise<string>  (default fs.promises.readFile utf8)
//   exists(p)        -> boolean          (default fs.existsSync)
//   bundlePath       the running code's dir (default this repo's root); single-copy looks for an app bundle in it
//   now()            -> ms
const fs = require('fs');
const path = require('path');

const HOOK_EVENTS = Object.freeze(['Notification', 'Stop', 'UserPromptSubmit']);
const RECEIVER = 'hook-receiver.js';
const APP_BUNDLE_RE = /\.app\/Contents\//;
const APPLICATIONS_PREFIX = '/Applications/';

const check = (id, state, reason, fix) => ({ id, state, reason, fix: state === 'ok' ? null : (fix || null) });

async function cmuxCheck(deps) {
  if (deps.backend === 'tmux') return check('cmux', 'ok', 'not checked (tmux backend)');
  if (!deps.cmuxProbe) return check('cmux', 'ok', 'not checked');
  let r = null;
  try { r = await deps.cmuxProbe(); } catch (_) { r = null; }
  if (r && r.ok) return check('cmux', 'ok', 'cmux is reachable');
  if (r && r.denied) return check('cmux', 'broken', 'cmux refuses the Bridge (automation access is off)', 'auto');
  return check('cmux', 'broken', 'cmux is not reachable (is cmux running?)', 'button');
}

async function cmuxVersionCheck(deps) {
  if (deps.backend === 'tmux') return check('cmux-version', 'ok', 'not checked (tmux backend)');
  if (!deps.cmuxVersion) return check('cmux-version', 'ok', 'not checked');
  let c = null;
  try { c = await deps.cmuxVersion(); } catch (_) { c = null; }
  if (!c || !c.version || c.supported == null) return check('cmux-version', 'warn', 'cmux version could not be read', 'steps');
  if (!c.supported) return check('cmux-version', 'warn', `cmux ${c.version} is older than ${c.min}: update cmux`, 'steps');
  return check('cmux-version', 'ok', `cmux ${c.version} (>= ${c.min})`);
}

function statusSourceCheck(deps) {
  let s = null;
  try { s = deps.statusSource ? deps.statusSource() : null; } catch (_) { s = null; }
  if (!s) return check('status-source', 'ok', 'no session list built yet');
  const none = Number(s.none) || 0;
  const claude = Number(s.claude) || 0;
  if (none > 0) {
    return check('status-source', 'warn',
      `${none} of ${claude} Claude session${claude === 1 ? '' : 's'} have no hook events and no turn record: their status may read idle`, null);
  }
  return check('status-source', 'ok', claude ? `${claude} Claude session${claude === 1 ? '' : 's'} have a status source` : 'no Claude sessions');
}

// The script path a hook command runs, when it names hook-receiver.js ("quoted path", 'quoted' or bare).
function receiverPathOf(command) {
  const m = /"([^"]*hook-receiver\.js)"|'([^']*hook-receiver\.js)'|(\S*hook-receiver\.js)/.exec(String(command || ''));
  return m ? (m[1] || m[2] || m[3]) : null;
}

// Does this settings.hooks[event] list hold a command that runs an existing hook-receiver.js?
function eventHasReceiver(list, exists) {
  if (!Array.isArray(list)) return false;
  for (const group of list) {
    for (const h of (group && Array.isArray(group.hooks) ? group.hooks : [])) {
      if (!h || typeof h.command !== 'string' || !h.command.includes(RECEIVER)) continue;
      const p = receiverPathOf(h.command);
      let ok = false;
      try { ok = !!p && path.isAbsolute(p) && exists(p); } catch (_) { ok = false; }
      if (ok) return true;
    }
  }
  return false;
}

async function hooksCheck(deps) {
  if (!deps.home) return check('hooks', 'ok', 'not checked');
  const readFile = deps.readFile || ((p) => fs.promises.readFile(p, 'utf8'));
  const exists = deps.exists || fs.existsSync;
  let text;
  try { text = await readFile(path.join(deps.home, '.claude', 'settings.json')); } catch (e) {
    if (e && e.code === 'ENOENT') return check('hooks', 'warn', 'Claude hooks are not installed (status still works from transcripts)', 'button');
    return check('hooks', 'warn', 'unreadable', 'button');
  }
  let settings;
  try { settings = JSON.parse(text); } catch (_) { return check('hooks', 'warn', 'unreadable', 'button'); }
  const hooks = settings && typeof settings === 'object' && settings.hooks && typeof settings.hooks === 'object' ? settings.hooks : {};
  const missing = HOOK_EVENTS.filter((ev) => !eventHasReceiver(hooks[ev], exists));
  if (!missing.length) return check('hooks', 'ok', 'Claude hooks installed');
  return check('hooks', 'warn',
    `Claude hooks missing or pointing at a missing receiver: ${missing.join(', ')} (status still works from transcripts)`, 'button');
}

function singleCopyCheck(deps) {
  const here = deps.bundlePath || path.join(__dirname, '..');
  if (!APP_BUNDLE_RE.test(here)) return check('single-copy', 'ok', 'not checked');
  if (here.startsWith(APPLICATIONS_PREFIX)) return check('single-copy', 'ok', 'running from Applications');
  return check('single-copy', 'warn', 'this Bridge is not running from the Applications folder', 'auto');
}

const CHECKS = Object.freeze([cmuxCheck, cmuxVersionCheck, statusSourceCheck, hooksCheck, singleCopyCheck]);

function createHealth(deps) {
  const d = deps || {};
  const now = d.now || Date.now;
  let last = [];
  let lastAt = null;
  const sinceOf = new Map();   // id -> { state, since }
  let inFlight = null;
  async function runOnce() {
    const out = [];
    for (const fn of CHECKS) {
      let c;
      try { c = await fn(d); } catch (_) { c = null; }
      if (!c) continue;
      const prev = sinceOf.get(c.id);
      const since = prev && prev.state === c.state ? prev.since : now();
      sinceOf.set(c.id, { state: c.state, since });
      out.push({ ...c, since });
    }
    last = out;
    lastAt = now();
    return out;
  }
  // Single-flight: concurrent run() calls (timer + a route) share one pass.
  function run() {
    if (!inFlight) inFlight = runOnce().finally(() => { inFlight = null; });
    return inFlight;
  }
  return { run, last: () => last.slice(), at: () => lastAt };
}

module.exports = { createHealth, receiverPathOf, HOOK_EVENTS };
