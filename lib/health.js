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
//   tunnelHost()     -> hostname | null | Promise of either   (H4) the Bridge's tunnel host; null = no tunnel used
//   fetch            (H4) fetch for GET https://<host>/healthz (default globalThis.fetch)
//   tunnelTimeoutMs  (H4) healthz slower than this = not reachable (config/limits.js health.tunnelTimeoutMs)
//   tunnelRestart()  -> Promise<boolean>  (H4) restart only this Bridge's own tunnel agent; absent = fix 'steps'
//   tunnelFixCooldownMs (H4) fix('tunnel') restarts at most once per this window
//   pushLast()       -> newest Expo batch summary | null  (H4, lib/expo-push.js lastBatch; server.js only)
//   checks           optional list of check functions (default CHECKS); server.js runs [pushCheck] alone
//   panes()          -> Promise<{ unlinked: [{socket,name,hadPane,surface,workspace}], terminal: n } | null>  (sessions/routes.js panes)
//   relinkPanes(unlinked) -> Promise<n>  the `panes` auto fix (sessions/procs.js relinkPanes: tmux session env only)
//   symptomDebounceMs   onSymptom() runs the list at most once per this window (config/limits.js health.symptomDebounceMs)
//   log(line)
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

// H4: the tunnel host from a PUBLIC_URL-style value: https only, never a loopback host; anything else = no tunnel.
function tunnelHostOf(url) {
  let u;
  try { u = new URL(String(url || '').trim()); } catch (_) { return null; }
  if (u.protocol !== 'https:' || !u.hostname) return null;
  if (/^(localhost|127\.|\[?::1\]?$|0\.0\.0\.0)/i.test(u.hostname)) return null;
  return u.hostname;
}

// H4: Reachable = GET https://<host>/healthz answers 200 (tools:cmux). Any other status (530 = no connector,
// 1033), a network error or the timeout = broken. The reason never names the host.
async function tunnelCheck(deps) {
  if (!deps.tunnelHost) return check('tunnel', 'ok', 'not used');
  let host = null;
  try { host = await (typeof deps.tunnelHost === 'function' ? deps.tunnelHost() : deps.tunnelHost); } catch (_) { host = null; }
  if (!host) return check('tunnel', 'ok', 'not used');
  const f = deps.fetch || globalThis.fetch;
  const ms = Number(deps.tunnelTimeoutMs) > 0 ? Number(deps.tunnelTimeoutMs) : 5000;
  const ctrl = new AbortController();
  let timer = null;
  // Settled by our own timer as well as the signal: under Bun an abort before headers may never reject (tools:cmux).
  const timeout = new Promise((resolve) => { timer = setTimeout(() => { try { ctrl.abort(); } catch (_) {} resolve(null); }, ms); });
  let status = 0;
  try {
    const r = await Promise.race([
      Promise.resolve().then(() => f(`https://${host}/healthz`, { method: 'GET', redirect: 'manual', signal: ctrl.signal })),
      timeout,
    ]);
    status = r && typeof r.status === 'number' ? r.status : 0;
    try { if (r && r.body && typeof r.body.cancel === 'function') r.body.cancel().catch(() => {}); } catch (_) {}
  } catch (_) { status = 0; } finally { clearTimeout(timer); }
  if (status === 200) return check('tunnel', 'ok', 'Remote access is reachable');
  return check('tunnel', 'broken', 'Remote access is not reachable', deps.tunnelRestart ? 'auto' : 'steps');
}

// H4: Expo answers a credential error per ticket when the app's push credentials are missing or wrong.
const PUSH_CREDENTIAL_ERRORS = Object.freeze(['InvalidCredentials', 'MismatchSenderId']);

// H4: the newest Expo send batch (lib/expo-push.js). Warn only on a credential-type error; the reason is
// generic (Expo's own message goes to the server log, never into the list: it can name the app's account).
function pushCheck(deps) {
  if (!deps.pushLast) return null;
  let b = null;
  try { b = deps.pushLast(); } catch (_) { b = null; }
  if (!b) return check('push', 'ok', 'no phone alert sent yet');
  const ok = Number(b.ok) || 0;
  const failed = Number(b.failed) || 0;
  if ((Number(b.credential) || 0) > 0) return check('push', 'warn', 'Phone alerts are not set up for this app', 'steps');
  return check('push', 'ok', `newest phone alert batch: ${ok} sent${failed ? `, ${failed} failed` : ''}`);
}

// p57 H3: Claude panes with a live process but no pane link (spec 2.1 `panes`). Counts tmux sessions running claude whose
// cmux client has no live surface link, plus Claude rows of the newest list build drawn as terminal with claude in front.
async function panesCheck(deps, ctx) {
  if (deps.backend === 'tmux') return check('panes', 'ok', 'not checked (tmux backend)');
  if (!deps.panes) return check('panes', 'ok', 'not checked');
  let r = null;
  try { r = await deps.panes(); } catch (_) { r = null; }
  if (!r) return check('panes', 'warn', 'pane links could not be read', null);
  const unlinked = Array.isArray(r.unlinked) ? r.unlinked : [];
  const terminal = Number(r.terminal) || 0;
  if (ctx) ctx.panes = { unlinked, terminal };
  if (!unlinked.length && !terminal) return check('panes', 'ok', 'every Claude pane is linked');
  const parts = [];
  if (unlinked.length) parts.push(`${unlinked.length} Claude tmux session${unlinked.length === 1 ? ' is' : 's are'} not linked to a cmux pane`);
  if (terminal) parts.push(`${terminal} Claude pane${terminal === 1 ? ' is' : 's are'} drawn as a terminal`);
  return check('panes', 'broken', parts.join('; '), 'auto');
}

const CHECKS = Object.freeze([cmuxCheck, cmuxVersionCheck, panesCheck, statusSourceCheck, hooksCheck, tunnelCheck, pushCheck, singleCopyCheck]);

// p57 H3: the auto fixes (D3: Bridge-owned state only). Each gets the run's ctx and returns how many things it fixed.
const AUTO_FIXES = Object.freeze({
  panes: async (d, ctx) => {
    const list = ctx.panes ? ctx.panes.unlinked.filter((u) => u && u.hadPane && u.surface) : [];
    if (!list.length || !d.relinkPanes) return 0;
    return Number(await d.relinkPanes(list)) || 0;
  },
});

function createHealth(deps) {
  const d = deps || {};
  const now = d.now || Date.now;
  let last = [];
  let lastAt = null;
  const sinceOf = new Map();   // id -> { state, since }
  let inFlight = null;
  const log = d.log || (() => {});
  async function runOnce() {
    const out = [];
    const ctx = {};
    for (const fn of (Array.isArray(d.checks) ? d.checks : CHECKS)) {
      let c;
      try { c = await fn(d, ctx); } catch (_) { c = null; }
      if (!c) continue;
      if (c.state !== 'ok' && c.fix === 'auto' && AUTO_FIXES[c.id]) {
        let n = 0;
        try { n = await AUTO_FIXES[c.id](d, ctx); } catch (_) { n = 0; }
        if (n > 0) c = { ...c, reason: `${c.reason} (re-linked ${n}; checked again on the next run)` };
      }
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
  // H4: the 'auto' fix for a check, run on request (never from the timer: a Mac whose own DNS false-fails
  // its public host would restart a healthy tunnel every run). tunnel = restart only this Bridge's tunnel
  // agent, at most once per tunnelFixCooldownMs. -> { ok, reason }
  let lastTunnelFix = null;
  async function fix(id) {
    if (id === 'panes') return fixPanes();   // p57 H3: also run inside each pass (D3: Bridge-owned state only)
    if (id !== 'tunnel') return { ok: false, reason: 'no automatic fix' };
    if (!d.tunnelRestart) return { ok: false, reason: 'no automatic fix' };
    const cool = Number(d.tunnelFixCooldownMs) > 0 ? Number(d.tunnelFixCooldownMs) : 0;
    if (lastTunnelFix != null && now() - lastTunnelFix < cool) return { ok: false, reason: 'restarted recently' };
    lastTunnelFix = now();
    let r = false;
    try { r = !!(await d.tunnelRestart()); } catch (_) { r = false; }
    return r ? { ok: true, reason: 'remote access restarted' } : { ok: false, reason: 'remote access could not be restarted' };
  }
  // p57 H2: a pass that starts after now (a fix just changed state; an in-flight pass may predate it).
  function runFresh() {
    return inFlight ? inFlight.then(run, run) : run();
  }
  // p57 H3: a list build showed a symptom (every Claude row terminal, or every one idle): run once, debounced.
  let symptomAt = null;
  function onSymptom(kind) {
    const t = now();
    const wait = Number(d.symptomDebounceMs) || 0;
    if (symptomAt != null && t - symptomAt < wait) return false;
    symptomAt = t;
    try { log(`health symptom=${kind === 'idle' ? 'idle' : 'terminal'} run`); } catch (_) { /* logging never fails */ }
    run().catch(() => {});
    return true;
  }
  // p57 H3: fix('panes') on request: re-read the links and re-link every session that had a pane and whose live pane is found.
  async function fixPanes() {
    if (!d.panes || !d.relinkPanes) return { ok: false, reason: 'no automatic fix' };
    const ctx = {};
    try { await panesCheck(d, ctx); } catch (_) { /* ctx stays empty */ }
    let n = 0;
    try { n = await AUTO_FIXES.panes(d, ctx); } catch (_) { n = 0; }
    if (n > 0) return { ok: true, reason: `re-linked ${n}` };
    const left = ctx.panes ? ctx.panes.unlinked.length + ctx.panes.terminal : 0;
    return left ? { ok: false, reason: 'no live pane found to re-link' } : { ok: true, reason: 'every Claude pane is linked' };
  }
  return { run, runFresh, fix, onSymptom, last: () => last.slice(), at: () => lastAt };
}

module.exports = { createHealth, receiverPathOf, tunnelHostOf, tunnelCheck, pushCheck, panesCheck, HOOK_EVENTS, PUSH_CREDENTIAL_ERRORS };
