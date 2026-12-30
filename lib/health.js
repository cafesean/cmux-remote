'use strict';
// p57 H1: the Bridge's health list. One module owns the checks; each answers
//   { id, state: 'ok'|'warn'|'broken', reason, fix: 'auto'|'button'|'steps'|null, skipped, since }
// p57 H8: skipped: true = not checked because something else answers first (cmux down, Mac locked, dev run).
// A skipped check carries state 'ok' and fix null, so it is never counted as a problem; the app hides it.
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
//   tunnelConnections() -> Promise<number | null>  (NY-HLTH) cloudflared ha_connections on its loopback metrics port;
//                       null = unknown, then healthz decides (readTunnelConnections)
//   tunnelRestart()  -> Promise<boolean>  (H4) restart only this Bridge's own tunnel agent; absent = fix 'steps'
//   tunnelFixCooldownMs (H4) fix('tunnel') restarts at most once per this window
//   pushLast()       -> newest Expo batch summary | null  (H4, lib/expo-push.js lastBatch; server.js only)
//   checks           optional list of check functions (default CHECKS); server.js runs [pushCheck] alone
//   panes()          -> Promise<{ unlinked: [{socket,name,hadPane,surface,workspace}] } | null>  (sessions/routes.js panes)
//   relinkPanes(unlinked) -> Promise<n>  the `panes` auto fix (sessions/procs.js relinkPanes: tmux session env only)
//   symptomDebounceMs   onSymptom() runs the list at most once per this window (config/limits.js health.symptomDebounceMs)
//   permissions()    -> Promise<{ view, locked, screenRecording, accessibility } | null>  (H8) grant truth the core reads
//                       (/cmux/screen/info canCapture / canControl); true|false|null per grant, undefined = not needed
//   setupProgress()  -> { asked: [], skipped: [] } | null   (H8) the core's setup-progress.json (p56 SetupProgress)
//   inAppBundle      (H8) this Bridge runs from an app bundle (default: bundlePath matches *.app/Contents/)
//   agentExePaths()  -> Promise<[{ label, pid, exe }] | null>  (H8) lib/single-copy.js agentExePaths
//   reconcile()      -> Promise<boolean>  (H8) the core's `--reconcile` from the installed bundle; absent = fix 'steps'
//   reconcileCooldownMs (H8) reconcile runs at most once per this window
//   unlock()         -> Promise<{ ready, reason?, macSwitch, enrolled } | { rdOff: true } | null>  (p58 U10) the /cmux/screen/info `unlock`
//   fill()           -> Promise<{ ready, reason?, macSwitch } | null>  (p64 PF8) the /cmux/screen/info `fill`
//                       capability (readiness § 13.18-L: helper, key, route permission, OS) + enrolment count
//   log(line)
const fs = require('fs');
const path = require('path');

const HOOK_EVENTS = Object.freeze(['Notification', 'Stop', 'UserPromptSubmit']);
const RECEIVER = 'hook-receiver.js';
const APP_BUNDLE_RE = /\.app\/Contents\//;
const INSTALLED_PREFIX = '/Applications/HyprMux Bridge.app/';   // H8: BridgeCore BundleOfRecord.defaultInstalledPath

// NY-HLTH (2026-12-23): "Show Steps" shows numbered actions the person can take, never the reason line again.
// One list per check id whose fix is 'steps'; the app (cmux-remote-app components/MachineHealthLines.tsx) and the Bridge
// window (SetupProblems.swift) render these lines as sent. No hostnames, paths or names (the list leaves the Mac).
// p58 U13: the permissions steps per macOS major; the turn-on line comes from mac-screen turnOnStepsFor (one source).
function permissionStepsFor(macOS) {
  return Object.freeze([
    'Open the HyprMux Bridge menu and choose Allow Screen Recording… or Allow Accessibility….',
    ...require('./mac-screen').turnOnStepsFor(macOS),
    'If macOS asks, quit and reopen HyprMux Bridge.',
  ]);
}
const STEPS = Object.freeze({
  tunnel: Object.freeze([
    'Check that this Mac is connected to the internet.',
    'Open the HyprMux Bridge menu and check that Allow Remote Access is ticked.',
    'Choose Connect a Device… in the Bridge menu: it sets up remote access again.',
    'Still not reachable: hold Option, open the Bridge menu and choose Restart.',
    'Do not sign out of the Bridge: signing out removes remote access for this Mac.',
  ]),
  'cmux-version': Object.freeze([
    'Open cmux.',
    'Choose cmux > Check for Updates… and install the update.',
    'Keep cmux open: this line clears on the next check.',
  ]),
  // macOS 26 and older; permissionStepsFor picks this Mac's macOS (p58 U13).
  permissions: permissionStepsFor(null),
  push: Object.freeze([
    'Update HyprMux on your phone to the newest version.',
    'Open HyprMux on the phone once and allow notifications when asked.',
    'Still no alerts: choose Copy Diagnostics in the Bridge menu and send it to HyprMux support.',
  ]),
  'single-copy': Object.freeze([
    'Quit HyprMux Bridge.',
    'Move HyprMux Bridge into the Applications folder and delete any other copy.',
    'Open HyprMux Bridge from the Applications folder.',
  ]),
});
const check = (id, state, reason, fix) => {
  const f = state === 'ok' ? null : (fix || null);
  return { id, state, reason, fix: f, skipped: false, ...(f === 'steps' && STEPS[id] ? { steps: STEPS[id].slice() } : {}) };
};
// p57 H8: a check that waits on another answer. Not a problem: state 'ok', no fix, skipped true.
const skip = (id, reason) => ({ id, state: 'ok', reason, fix: null, skipped: true });
const WAITS_ON_CMUX = 'Waits on cmux';

async function cmuxCheck(deps, ctx) {
  if (deps.backend === 'tmux') return check('cmux', 'ok', 'not checked (tmux backend)');
  if (!deps.cmuxProbe) return check('cmux', 'ok', 'not checked');
  let r = null;
  try { r = await deps.cmuxProbe(); } catch (_) { r = null; }
  if (r && r.ok) return check('cmux', 'ok', 'cmux is reachable');
  if (ctx) ctx.cmuxDown = true;   // H8: cmux-version and panes wait on it (one line for one cause)
  if (r && r.denied) return check('cmux', 'broken', 'cmux refuses the Bridge (automation access is off)', 'auto');
  return check('cmux', 'broken', 'cmux is not reachable (is cmux running?)', 'button');
}

async function cmuxVersionCheck(deps, ctx) {
  if (deps.backend === 'tmux') return check('cmux-version', 'ok', 'not checked (tmux backend)');
  if (!deps.cmuxVersion) return check('cmux-version', 'ok', 'not checked');
  if (ctx && ctx.cmuxDown) return skip('cmux-version', WAITS_ON_CMUX);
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

// p57 H8: every Bridge agent (core, daemon, server, tunnel) runs from the installed bundle (tools:cmux: one Bridge
// copy). A dev run (not inside an app bundle) is skipped. Broken -> 'auto': the core's --reconcile from the installed
// bundle restarts every agent from /Applications (never bootout). The reason never names a path.
async function singleCopyCheck(deps, ctx) {
  const here = deps.bundlePath || path.join(__dirname, '..');
  const inBundle = typeof deps.inAppBundle === 'boolean' ? deps.inAppBundle : APP_BUNDLE_RE.test(here);
  if (!inBundle) return skip('single-copy', 'dev run');
  if (!deps.agentExePaths) {
    if (here.startsWith(INSTALLED_PREFIX)) return check('single-copy', 'ok', 'running from Applications');
    return check('single-copy', 'broken', 'this Bridge is not running from the Applications folder', deps.reconcile ? 'auto' : 'steps');
  }
  let list = null;
  try { list = await deps.agentExePaths(); } catch (_) { list = null; }
  if (!Array.isArray(list)) return skip('single-copy', 'Bridge agent paths could not be read');
  const read = list.filter((a) => a && typeof a.exe === 'string' && a.exe);
  const stray = read.filter((a) => !a.exe.startsWith(INSTALLED_PREFIX));
  if (ctx) ctx.singleCopy = { stray: stray.length };
  if (stray.length) {
    return check('single-copy', 'broken',
      `${stray.length} Bridge agent${stray.length === 1 ? ' runs' : 's run'} from a copy outside the Applications folder`,
      deps.reconcile ? 'auto' : 'steps');
  }
  if (!read.length) return skip('single-copy', 'no running Bridge agent found');
  return check('single-copy', 'ok', `every Bridge agent runs from Applications (${read.length})`);
}

// p57 H8: Screen Recording + Accessibility as the core knows them (it reads the same /cmux/screen/info truth; skips
// come from its setup-progress.json, p56 D5a: a skipped grant never nags). A locked Mac is not a missing grant;
// an unreadable grant is unknown, never missing. Grant checks never capture. No core path opens a Settings pane on
// request, so the fix is 'steps'.
const PERM_LABEL = Object.freeze({ screenRecording: 'Screen Recording', accessibility: 'Accessibility' });
const PERM_PATH_KEY = Object.freeze({ screenRecording: 'screen_recording', accessibility: 'accessibility' });
// The exact System Settings path per grant for this Mac's macOS (one source: mac-screen settingsPathOf).
const grantPaths = (deps) => require('./mac-screen').settingsPathOf(deps.darwinRelease || require('os').release());
async function permissionsCheck(deps) {
  if (!deps.permissions) return check('permissions', 'ok', 'not checked');
  let r = null;
  try { r = await deps.permissions(); } catch (_) { r = null; }
  if (!r || typeof r !== 'object') return skip('permissions', 'grant state could not be read');
  if (r.view === false) return skip('permissions', 'Remote Desktop is off');
  if (r.locked === true) return skip('permissions', 'Mac is locked');
  let prog = null;
  try { prog = deps.setupProgress ? deps.setupProgress() : null; } catch (_) { prog = null; }
  const skipped = new Set(prog && Array.isArray(prog.skipped) ? prog.skipped : []);
  const needed = Object.keys(PERM_LABEL).filter((k) => r[k] !== undefined && !skipped.has(k));
  const missing = needed.filter((k) => r[k] === false);
  if (missing.length) {
    const paths = grantPaths(deps);
    const c = check('permissions', 'warn', `Remote Desktop needs ${missing.map((k) => PERM_LABEL[k]).join(' and ')}: turn ${
      missing.length > 1 ? 'them' : 'it'} on in ${missing.map((k) => paths[PERM_PATH_KEY[k]]).join(' and ')}`, 'steps');
    const major = require('./unlock-run').macOsMajor(deps.darwinRelease || require('os').release());
    return { ...c, need: missing, steps: permissionStepsFor(major).slice() };
  }
  const unknown = needed.filter((k) => r[k] !== true);
  if (unknown.length) return skip('permissions', `${unknown.map((k) => PERM_LABEL[k]).join(' and ')} not confirmed yet`);
  if (!needed.length) return skip('permissions', 'no grant needed');
  return check('permissions', 'ok', `${needed.map((k) => PERM_LABEL[k]).join(' and ')} on`);
}

// H4: the tunnel host from a PUBLIC_URL-style value: https only, never a loopback host; anything else = no tunnel.
function tunnelHostOf(url) {
  let u;
  try { u = new URL(String(url || '').trim()); } catch (_) { return null; }
  if (u.protocol !== 'https:' || !u.hostname) return null;
  if (/^(localhost|127\.|\[?::1\]?$|0\.0\.0\.0)/i.test(u.hostname)) return null;
  return u.hostname;
}

// NY-HLTH: a value from a .env text (the same rules as loadenv.js: KEY=value, optional quotes). null = not there.
function envValueOf(text, key) {
  for (const raw of String(text || '').split('\n')) {
    const m = raw.trim().match(/^([\w.-]+)\s*=\s*(.*)$/);
    if (!m || m[1] !== key) continue;
    let v = m[2].trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    return v;
  }
  return null;
}

// NY-HLTH: cloudflared's own count of live edge connections (Prometheus text from its loopback metrics port).
// null = not in the text.
function haConnectionsOf(text) {
  const m = /^cloudflared_tunnel_ha_connections(?:\{[^}]*\})?\s+([0-9.eE+-]+)\s*$/m.exec(String(text || ''));
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

// NY-HLTH: the local signal (tools:cmux: never curl the tunnel host from the same Mac). The tunnel agent
// (scripts/bridge-app/hyprmux-runtime.js) writes { port, pid } of cloudflared's metrics listener to opts.file;
// this reads GET http://127.0.0.1:<port>/metrics. -> connection count, or null = unknown (no file, agent gone,
// no answer, no metric), and the caller falls back to healthz.
async function readTunnelConnections(opts) {
  const o = opts || {};
  let info = null;
  try { info = JSON.parse(await (o.readFile || fs.promises.readFile)(o.file, 'utf8')); } catch (_) { return null; }
  const port = Number(info && info.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  const pid = Number(info.pid);
  if (Number.isInteger(pid) && pid > 0) {
    try { (o.kill || process.kill)(pid, 0); } catch (e) { if (!e || e.code !== 'EPERM') return null; }
  }
  const f = o.fetch || globalThis.fetch;
  const ms = Number(o.timeoutMs) > 0 ? Number(o.timeoutMs) : 2000;
  const ctrl = new AbortController();
  let timer = null;
  // Own timer as well as the signal (Bun: an abort before headers may never reject).
  const timeout = new Promise((resolve) => { timer = setTimeout(() => { try { ctrl.abort(); } catch (_) {} resolve(null); }, ms); });
  try {
    return await Promise.race([
      Promise.resolve().then(async () => {
        const r = await f(`http://127.0.0.1:${port}/metrics`, { method: 'GET', redirect: 'manual', signal: ctrl.signal });
        if (!r || r.status !== 200 || typeof r.text !== 'function') return null;
        return haConnectionsOf(await r.text());
      }),
      timeout,
    ]);
  } catch (_) { return null; } finally { clearTimeout(timer); }
}

// H4: Reachable = GET https://<host>/healthz answers 200 (tools:cmux). Any other status (530 = no connector,
// 1033), a network error or the timeout = broken. The reason never names the host.
// NY-HLTH: first the local signal, deps.tunnelConnections() (cloudflared ha_connections: > 0 = ok, 0 = broken);
// healthz only when that is unknown. A healthz from the Mac itself can fail while phones reach it (fake-ip DNS, or a
// host read before the core's ensure changed it: 2026-12-22 the daemon kept probing the deleted host and answered 530).
async function tunnelCheck(deps) {
  if (!deps.tunnelHost) return check('tunnel', 'ok', 'not used');
  let host = null;
  try { host = await (typeof deps.tunnelHost === 'function' ? deps.tunnelHost() : deps.tunnelHost); } catch (_) { host = null; }
  if (!host) return check('tunnel', 'ok', 'not used');
  const broken = () => check('tunnel', 'broken', 'Remote access is not reachable', deps.tunnelRestart ? 'auto' : 'steps');
  if (deps.tunnelConnections) {
    let n = null;
    try { n = await deps.tunnelConnections(); } catch (_) { n = null; }
    if (typeof n === 'number') return n > 0 ? check('tunnel', 'ok', 'Remote access is reachable') : broken();
  }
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
  return broken();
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

// p57 H3: Claude panes with a live process but no pane link (spec 2.1 `panes`). Counts tmux sessions running claude that
// HAD a cmux pane (session env names a surface or workspace) and whose cmux client has no live surface link. A Claude row
// drawn as terminal is not counted: a fresh claude with no transcript yet is legitimately terminal (lead ruling).
async function panesCheck(deps, ctx) {
  if (deps.backend === 'tmux') return check('panes', 'ok', 'not checked (tmux backend)');
  if (!deps.panes) return check('panes', 'ok', 'not checked');
  if (ctx && ctx.cmuxDown) return skip('panes', WAITS_ON_CMUX);
  let r = null;
  try { r = await deps.panes(); } catch (_) { r = null; }
  if (!r) return check('panes', 'warn', 'pane links could not be read', null);
  const unlinked = (Array.isArray(r.unlinked) ? r.unlinked : []).filter((u) => u && u.hadPane);
  if (ctx) ctx.panes = { unlinked };
  if (!unlinked.length) return check('panes', 'ok', 'every Claude pane is linked');
  return check('panes', 'broken', `${unlinked.length} Claude tmux session${unlinked.length === 1 ? ' is' : 's are'} not linked to a cmux pane`, 'auto');
}

// p58 U10 (specs U10, § 13.15, § 13.18-L): unlock from iPad. ok = readiness ready (helper present, unlock key present,
// route permission granted, supported macOS) + an enrolment exists + Mac switch `on`. Reads Bridge state only, so it is
// NOT skipped while the Mac is locked (that is when it matters). `off_by_owner` is a choice, not a fault (p56 D5a):
// state ok, value 'off'. Not set up yet (no enrolment, switch not on) is not a fault either: value 'not_set_up'.
// An unsupported macOS cannot be fixed by the owner: value 'unsupported'. `value` is one of
// ready | off | not_set_up | unsupported | not_ready. The iPad side (a usable saved password) is the app's, not here.
const UNLOCK_NOT_READY = Object.freeze({
  route_permission_missing: [(deps) => `Unlock from iPad needs Accessibility for HyprMux Bridge: turn it on in ${grantPaths(deps).accessibility}`, 'steps'],
  helper_unavailable: ['Unlock from iPad is not ready: the screen helper or its unlock key is missing', 'steps'],
  key_changed: ['Unlock from iPad is not ready: the unlock key changed, set up unlock again on the iPad', 'steps'],
  bridge_too_old: ['Unlock from iPad needs a newer HyprMux Bridge', 'steps'],
});
async function unlockCheck(deps) {
  if (!deps.unlock) return null;   // not wired (server.js push-only list, old bridge): no row
  let u = null;
  try { u = await deps.unlock(); } catch (_) { u = null; }
  if (!u || typeof u !== 'object') return { ...check('unlock', 'warn', 'Unlock from iPad state could not be read', null), value: 'not_ready' };
  if (u.rdOff === true) return { ...check('unlock', 'ok', 'Unlock from iPad is off: Remote Desktop control is off'), value: 'off' };
  if (u.macSwitch === 'off_by_owner') return { ...check('unlock', 'ok', 'Unlock from iPad is off on this Mac'), value: 'off' };
  if (u.ready !== true) {
    if (u.reason === 'unsupported_mac_os') {
      const v = Number.isInteger(u.macOS) && u.macOS > 0 ? `macOS ${u.macOS}` : 'this macOS version';
      return { ...check('unlock', 'ok', `Unlock from iPad is not available on ${v} yet`), value: 'unsupported' };
    }
    const [reason, fix] = UNLOCK_NOT_READY[u.reason] || ['Unlock from iPad is not ready', 'steps'];
    return { ...check('unlock', 'warn', typeof reason === 'function' ? reason(deps) : reason, fix), value: 'not_ready' };
  }
  const enrolled = Number(u.enrolled) || 0;
  if (!enrolled && u.macSwitch !== 'on') return { ...check('unlock', 'ok', 'Unlock from iPad is not set up'), value: 'not_set_up' };
  if (!enrolled) return { ...check('unlock', 'ok', 'Unlock from iPad is on but no iPad is set up'), value: 'not_set_up' };
  if (u.macSwitch !== 'on') return { ...check('unlock', 'warn', 'An iPad is set up but Unlock from iPad is not turned on on this Mac', 'steps'), value: 'not_ready' };
  return { ...check('unlock', 'ok', `Unlock from iPad is ready (${enrolled} iPad${enrolled === 1 ? '' : 's'} set up)`), value: 'ready' };
}

// p64 PF8 (specs § 2.5, Part 5): password fill. Its own Mac switch, default off; it rides on the unlock helper and key.
// deps.fill() -> { ready, reason?, macSwitch } (lib/pane-fill.js fillCapability) | null. Not wired: no row.
async function fillCheck(deps) {
  if (!deps.fill) return null;
  let f = null;
  try { f = await deps.fill(); } catch (_) { f = null; }
  if (!f || typeof f !== 'object') return { ...check('fill', 'warn', 'Password fill state could not be read', null), value: 'not_ready' };
  if (f.macSwitch !== 'on') return { ...check('fill', 'ok', 'Password fill is off on this Mac'), value: 'off' };
  if (f.ready !== true) return { ...check('fill', 'warn', 'Password fill is on but Unlock from iPad is not ready', null), value: 'not_ready' };
  // p64: plain cmux panes need the cmux socket password (Bridge env or cmux's own file): without it, tmux panes only.
  if (f.cmuxSocket !== undefined && f.cmuxSocket !== 'ok') return { ...check('fill', 'warn', 'Password fill is off in cmux panes: the cmux socket password was not found', null), value: 'tmux_only' };
  return { ...check('fill', 'ok', 'Password fill is on'), value: 'on' };
}
const CHECKS = Object.freeze([cmuxCheck, cmuxVersionCheck, panesCheck, statusSourceCheck, hooksCheck, permissionsCheck, unlockCheck, fillCheck, tunnelCheck, pushCheck, singleCopyCheck]);

// p57 H3: the auto fixes (D3: Bridge-owned state only). Each gets the run's ctx and returns how many things it fixed.
const AUTO_FIXES = Object.freeze({
  panes: async (d, ctx) => {
    const list = ctx.panes ? ctx.panes.unlinked.filter((u) => u.surface) : [];
    if (!list.length || !d.relinkPanes) return 0;
    return Number(await d.relinkPanes(list)) || 0;
  },
  // H8: one --reconcile (cooled down per instance: inst.reconcileOnce), only when a stray agent was seen this pass.
  'single-copy': async (d, ctx, inst) => {
    if (!ctx.singleCopy || !ctx.singleCopy.stray || !inst) return 0;
    const r = await inst.reconcileOnce();
    return r.ok ? 1 : 0;
  },
});
const AUTO_NOTE = Object.freeze({ panes: (n) => `re-linked ${n}`, 'single-copy': () => 'reconcile started' });

function createHealth(deps) {
  const d = deps || {};
  const now = d.now || Date.now;
  let last = [];
  let lastAt = null;
  const sinceOf = new Map();   // id -> { state, since }
  let inFlight = null;
  const log = d.log || (() => {});
  // H8: the core's --reconcile, at most once per reconcileCooldownMs (a reconcile that fails must not loop every pass).
  let lastReconcile = null;
  async function reconcileOnce() {
    if (!d.reconcile) return { ok: false, reason: 'no automatic fix' };
    const cool = Number(d.reconcileCooldownMs) > 0 ? Number(d.reconcileCooldownMs) : 0;
    if (lastReconcile != null && now() - lastReconcile < cool) return { ok: false, reason: 'reconciled recently' };
    lastReconcile = now();
    let r = false;
    try { r = !!(await d.reconcile()); } catch (_) { r = false; }
    try { log(`health reconcile result=${r ? 'ok' : 'failed'}`); } catch (_) { /* logging never fails */ }
    return r ? { ok: true, reason: 'reconcile started' } : { ok: false, reason: 'reconcile could not start' };
  }
  const inst = { reconcileOnce };
  async function runOnce() {
    const out = [];
    const ctx = {};
    for (const fn of (Array.isArray(d.checks) ? d.checks : CHECKS)) {
      let c;
      try { c = await fn(d, ctx); } catch (_) { c = null; }
      if (!c) continue;
      if (c.state !== 'ok' && c.fix === 'auto' && AUTO_FIXES[c.id]) {
        let n = 0;
        try { n = await AUTO_FIXES[c.id](d, ctx, inst); } catch (_) { n = 0; }
        if (n > 0) c = { ...c, reason: `${c.reason} (${AUTO_NOTE[c.id](n)}; checked again on the next run)` };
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
    if (id === 'single-copy') return reconcileOnce();   // p57 H8: the core's --reconcile, same cooldown as the pass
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
  // p57 H3: a list build showed the symptom (every Claude row terminal): run once, debounced.
  let symptomAt = null;
  function onSymptom(kind) {
    const t = now();
    const wait = Number(d.symptomDebounceMs) || 0;
    if (symptomAt != null && t - symptomAt < wait) return false;
    symptomAt = t;
    try { log(`health symptom=${kind === 'terminal' ? 'terminal' : 'other'} run`); } catch (_) { /* logging never fails */ }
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
    const left = ctx.panes ? ctx.panes.unlinked.length : 0;
    return left ? { ok: false, reason: 'no live pane found to re-link' } : { ok: true, reason: 'every Claude pane is linked' };
  }
  return { run, runFresh, fix, onSymptom, last: () => last.slice(), at: () => lastAt };
}

module.exports = { createHealth, receiverPathOf, tunnelHostOf, tunnelCheck, envValueOf, haConnectionsOf, readTunnelConnections, STEPS, permissionStepsFor, pushCheck, panesCheck, permissionsCheck, singleCopyCheck, unlockCheck, fillCheck,
  HOOK_EVENTS, PUSH_CREDENTIAL_ERRORS, INSTALLED_PREFIX, WAITS_ON_CMUX };
