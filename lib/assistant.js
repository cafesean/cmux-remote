'use strict';
// p54 V-4 (Build A): the read-only Assistant session.
//
// One record per HyprMux setup (the paired server): <dir>/selection.json {machine, epoch, ...}.
//   POST /api/assistant/start {machine}  server auth; 409 assistant_needs_auth in open mode (no SERVER_TOKEN)
//   GET  /api/assistant                  the record every device pins (restart recovery runs here)
//   POST /api/assistant/stop             revoke the key, leave the pane as a normal session
//   POST /api/assistant/ready            hmx-assist handshake + heartbeat, with the read key only
//
// The Assistant holds a READ key (lib/pairing.js kind 'assistant'), never SERVER_TOKEN: it passes only
// GET /api/sessions and GET /api/sessions/:id/thread (plus its own heartbeat); every other /api/* is
// 403 read_only. The key is bound to one epoch, has a fixed TTL renewed only by a current-epoch
// heartbeat, and is refused once revoked, expired or from another epoch (specs §7.10, §8.2 R-8..R-10).
// Before launch the pinned argv runs once as a probe; its session init event (the effective tools and
// MCP servers) must equal the allowlist and no hook may run, else start fails closed (R-8). Plugins
// (built-in and org-managed ones load even under --bare) are recorded on the Assistant record, not refused.
const fs = require('fs');
const path = require('path');
const { LIMITS: ALL } = require('../config/limits');

const LIMITS = ALL.assistant;
// The package root, not __dirname: a bun-compiled server has the BUILD path baked into __dirname (D62);
// pkgRoot() is the repo under node and Contents/Resources/server in the app (build-runtime.sh ships assistant/).
const PKG_DIR = path.join(require('./pkg-root').pkgRoot(), 'assistant');
const LAUNCH = JSON.parse(fs.readFileSync(path.join(PKG_DIR, 'launch.json'), 'utf8'));
const KEY_PREFIX = 'hmxa_';
const ACCOUNT_RE = require('./accounts-meta').NAME_RE;   // the launcher's own account-name rule
// The account launcher every Bridge-started Claude session uses (bridge.js ACCOUNT_BIN_DIR, D62).
const launcherPath = () => path.join(process.env.HYPERMUX_BIN_DIR || path.join(require('./pkg-root').pkgRoot(), 'bin'), 'hypermux-claude');
// 'default' = the Mac's own login (launcher name 'a'), exactly as the new-session route maps it.
const validAccount = (a) => a === 'default' || (typeof a === 'string' && ACCOUNT_RE.test(a));
// Fixed literals only (no request or env value): cmux status hooks off, unattended mode never.
const LAUNCH_ENV_PREFIX = 'CMUX_CLAUDE_HOOKS_DISABLED=1 HYPERMUX_SKIP_PERMISSIONS= ';
const MCP_NAME = 'hmx-assist';

// Routes a read key may call. Anything else under /api/* is 403 read_only.
function readAllowed(method, p) {
  if (method === 'GET' && p === '/api/sessions') return true;
  if (method === 'GET' && /^\/api\/sessions\/[^/]+\/thread$/.test(p)) return true;
  if (method === 'POST' && p === '/api/assistant/ready') return true;
  return false;
}

function presentedTokens(req, u) {
  const h = req.headers['authorization'] || '';
  return [h.startsWith('Bearer ') ? h.slice(7) : '', req.headers['x-app-token'] || '', u.searchParams.get('token') || '']
    .filter((t) => typeof t === 'string' && t.startsWith(KEY_PREFIX));
}

function parseVersion(s) {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(String(s || ''));
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}
function versionOk(v) {
  const got = parseVersion(v);
  const min = parseVersion(LAUNCH.claudeVersion.min);
  if (!got || !min) return false;
  if (got[0] > LAUNCH.claudeVersion.maxMajor) return false;
  for (let i = 0; i < 3; i++) { if (got[i] > min[i]) return true; if (got[i] < min[i]) return false; }
  return true;
}

// R-8: the effective config from Claude's session init event must equal the allowlist.
// init = { type:'system', subtype:'init', tools, mcp_servers:[{name,status}], plugins?, hooks?, claude_code_version,
//          hook_events? (added by the probe: names of hook lifecycle events the child emitted) }
// Tools and MCP servers are the model-reachable surface: exact equality. Any hook = refuse. Plugins are
// returned (names) for the record, never a refusal: built-in/org-managed plugins load even under --bare.
function checkEffectiveConfig(init, allow = LAUNCH.allow) {
  if (!init || typeof init !== 'object' || init.subtype !== 'init') return { ok: false, reason: 'no_init' };
  if (!versionOk(init.claude_code_version)) return { ok: false, reason: 'claude_version' };
  const same = (a, b) => Array.isArray(a) && a.length === b.length && [...a].sort().every((x, i) => x === [...b].sort()[i]);
  if (!same(init.tools, allow.tools)) return { ok: false, reason: 'tools' };
  const servers = Array.isArray(init.mcp_servers) ? init.mcp_servers : null;
  if (!servers || !same(servers.map((s) => s && s.name), allow.mcpServers)) return { ok: false, reason: 'mcp_servers' };
  if (servers.some((s) => s.status !== 'connected')) return { ok: false, reason: 'mcp_servers' };
  const names = (x) => (Array.isArray(x) ? x.map((p) => (p && typeof p === 'object' ? p.name : p)) : []);
  if (!same(names(init.hooks), allow.hooks)) return { ok: false, reason: 'hooks' };
  if (init.hook_events != null && (!Array.isArray(init.hook_events) || init.hook_events.length > 0)) return { ok: false, reason: 'hooks' };
  const plugins = names(init.plugins).filter((n) => typeof n === 'string' && n).slice(0, 64);
  return { ok: true, plugins };
}

// The checked-in argv with paths filled in. No secret is ever part of it.
function launchArgv({ mcpConfig, settings, claudeMd, account, launcher = launcherPath() }) {
  const acct = account === 'default' ? 'a' : account;
  return LAUNCH.argv.map((a) => (a === '{LAUNCHER}' ? launcher : a === '{ACCOUNT}' ? acct
    : a.replace('{MCP_CONFIG}', mcpConfig).replace('{SETTINGS}', settings).replace('{CLAUDE_MD}', claudeMd)));
}
const shq = (s) => (s === '' ? "''" : /^[A-Za-z0-9_./:=,@+-]+$/.test(s) ? s : `'${String(s).replace(/'/g, `'\\''`)}'`);

// Host ops the selecting server sends through the target Mac's Bridge daemon (POST /cmux/assistant),
// which forwards them unchanged to its own loopback server (POST /api/assistant/host). Literal shapes:
//   { op: 'prepare', epoch, account }              -> 200 { keyId, epoch, cwd, command, plugins } | 409/503/500 { error, reason? }
//   { op: 'wait',    epoch, keyId, timeoutMs }     -> 200 { ready }
//   { op: 'status',  epoch, keyId }                -> 200 { alive }
//   { op: 'retire',  epoch, keyId? }               -> 200 { ok }   (this Mac's epoch := epoch; keys of other epochs and keyId revoked)
const HOST_OPS = Object.freeze(['prepare', 'wait', 'status', 'retire']);
function hostBody(b) {
  if (!b || typeof b !== 'object' || !HOST_OPS.includes(b.op) || !Number.isInteger(b.epoch) || b.epoch < 0) return null;
  const out = { op: b.op, epoch: b.epoch };
  if (typeof b.keyId === 'string' && b.keyId) out.keyId = b.keyId;
  if (b.op === 'prepare' && validAccount(b.account)) out.account = b.account;
  if (b.op === 'wait') out.timeoutMs = Math.max(0, Math.min(LIMITS.readyMs, Number(b.timeoutMs) || 0));
  return out;
}

/**
 * The target-Mac side, run by EVERY server for its own Mac: the single writer of the read key (pairing).
 * deps: dir, pairing, api {url|socket}, runtime, probeInit({argv, cwd, timeoutMs}), accounts (lib/accounts.js), now, setTimer
 */
function createAssistantHost(deps) {
  const now = deps.now || Date.now;
  const dir = deps.dir;
  const pairing = deps.pairing;
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const keyFile = path.join(dir, 'key');
  const mcpFile = path.join(dir, 'mcp.json');
  const beats = new Map();     // keyId -> { readyAt, heartbeatAt }
  const waiters = new Set();

  function mcpEnv(probe) {
    // BUN_BE_BUN=1: in the app the runtime is the compiled hyprmux-runtime, which runs a script file only in
    // bun-CLI mode (same switch as server-extras/node-compat/node). node and plain bun ignore it.
    const env = { HMX_ASSIST_KEY_FILE: keyFile, BUN_BE_BUN: '1' };
    if (deps.api && deps.api.socket) env.HMX_API_SOCKET = deps.api.socket; else env.HMX_API_URL = (deps.api && deps.api.url) || '';
    if (probe) env.HMX_ASSIST_PROBE = '1';   // the probe's hmx-assist answers tools but sends no ready handshake
    return env;
  }
  function writeMcpConfig(probe) {
    const cfg = { mcpServers: { [MCP_NAME]: { type: 'stdio', command: deps.runtime || process.execPath, args: [path.join(PKG_DIR, 'hmx-assist.js')], env: mcpEnv(probe) } } };
    fs.writeFileSync(mcpFile, JSON.stringify(cfg, null, 2), { mode: 0o600 });
  }
  function dropKey(keyId) {
    if (keyId) pairing.revoke(keyId);
    beats.delete(keyId);
    try { fs.rmSync(keyFile, { force: true }); } catch (_) {}
  }
  const fresh = (keyId) => { const b = beats.get(keyId); return !!(b && b.readyAt && now() - b.heartbeatAt <= LIMITS.heartbeatMs * 2); };

  async function prepare({ epoch, account }) {
    // The account the start names, checked as the new-session route checks it (bridge.js p41 S2d).
    if (!account) return { status: 409, body: { error: 'assistant_needs_account' } };
    if (account !== 'default') {
      if ((await deps.accounts.keychainStatus()) !== 'ok') return { status: 409, body: { error: 'keychain_locked' } };
      if (!(await deps.accounts.exists(account))) return { status: 409, body: { error: 'assistant_needs_account' } };
    }
    const minted = pairing.mintAssistant({ epoch, ttlMs: LIMITS.keyTtlMs });
    if (!minted || minted.error) return { status: 503, body: { error: 'assistant_storage_failed' } };   // unreadable devices.json: nothing minted
    fs.writeFileSync(keyFile, JSON.stringify({ key: minted.key, keyId: minted.id, epoch }), { mode: 0o600 });
    fs.chmodSync(keyFile, 0o600);
    // CLAUDE.md goes in by flag: cwd discovery is not guaranteed with --setting-sources "" (and a cwd copy would load twice if it were).
    const argv = launchArgv({ mcpConfig: mcpFile, settings: path.join(PKG_DIR, 'settings.json'), claudeMd: path.join(PKG_DIR, 'CLAUDE.md'), account });
    // R-8: run the pinned argv once and check the effective config its init event reports.
    writeMcpConfig(true);
    let init = null;
    try { init = await deps.probeInit({ argv, cwd: dir, timeoutMs: LIMITS.readyMs }); } catch (_) { init = null; }
    const cfg = checkEffectiveConfig(init);
    if (!cfg.ok) { dropKey(minted.id); return { status: 500, body: { error: 'assistant_config_rejected', reason: cfg.reason } }; }
    writeMcpConfig(false);
    return { status: 200, body: { keyId: minted.id, epoch, cwd: dir, command: LAUNCH_ENV_PREFIX + argv.map(shq).join(' '), plugins: cfg.plugins } };
  }

  function wait({ keyId, timeoutMs }) {
    return new Promise((resolve) => {
      let t = null;
      const w = () => { if (fresh(keyId)) done(); };
      const done = () => { clearTimeout(t); waiters.delete(w); resolve({ status: 200, body: { ready: fresh(keyId) && pairing.assistantAlive(keyId) } }); };
      waiters.add(w);
      t = (deps.setTimer || setTimeout)(done, timeoutMs);
      w();
    });
  }

  function retire({ epoch, keyId }) {
    pairing.retireAssistant(epoch);
    if (keyId) dropKey(keyId);
    else if (!fs.existsSync(keyFile)) { /* nothing on disk */ } else {
      try { const k = JSON.parse(fs.readFileSync(keyFile, 'utf8')); if (k.epoch !== epoch) dropKey(k.keyId); } catch (_) {}
    }
    return { status: 200, body: { ok: true } };
  }

  async function handle(body) {
    const b = hostBody(body);
    if (!b) return { status: 400, body: { error: 'bad_request' } };
    if (b.op === 'prepare') return prepare(b);
    if (b.op === 'wait') return wait(b);
    if (b.op === 'status') return { status: 200, body: { alive: !!b.keyId && fresh(b.keyId) && pairing.assistantAlive(b.keyId) } };
    return retire(b);
  }

  // R-9: handshake + heartbeat from hmx-assist, authenticated by the read key (this Mac's pairing).
  function ready(cred, body) {
    if (!cred || (body && body.epoch != null && body.epoch !== cred.epoch) || (body && body.keyId != null && body.keyId !== cred.id)) return { status: 409, body: { error: 'stale_epoch' } };
    const b = beats.get(cred.id);
    if (b) b.heartbeatAt = now(); else beats.set(cred.id, { readyAt: now(), heartbeatAt: now() });
    pairing.renewAssistant(cred.id, cred.epoch, LIMITS.keyTtlMs);
    for (const w of [...waiters]) w();
    return { status: 200, body: { ok: true, epoch: cred.epoch } };
  }

  function presentedKey(req, u) {
    for (const t of presentedTokens(req, u)) { const c = pairing.verifyAssistant(t); if (c) return c; }
    return null;
  }
  const presentsAssistantKey = (req, u) => presentedTokens(req, u).length > 0;

  return { handle, ready, presentedKey, presentsAssistantKey, keyFile, mcpFile, dir };
}

/**
 * The selecting side: the paired server's record and lock. It never holds a key; every key op goes to
 * the target Mac through deps.target(machine, hostBody) -> {status, body} (throws when unreachable).
 * deps: dir, serverToken(), target, launch({machine, cwd, command}) -> {workspace, surface}, close({machine, workspace}), now, log
 */
function createAssistant(deps) {
  const now = deps.now || Date.now;
  const dir = deps.dir;
  const log = deps.log || (() => {});
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const selFile = path.join(dir, 'selection.json');
  const lockFile = path.join(dir, 'lock');

  function readSel() {
    let raw;
    try { raw = fs.readFileSync(selFile, 'utf8'); } catch (e) {
      if (e.code === 'ENOENT') return { machine: null, epoch: 0, sessionId: null };
      throw e;   // unreadable = unknown, never "empty" (tools:cmux storage rule)
    }
    return JSON.parse(raw);   // a corrupt record is unknown too: start/status answer 500, nothing is rewritten
  }
  function writeSel(s) {
    const tmp = selFile + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(s, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, selFile);
  }

  let chain = Promise.resolve();
  function withLock(fn) {
    const run = chain.then(async () => {
      let fd;
      try { fd = fs.openSync(lockFile, 'wx', 0o600); } catch (e) {
        if (e.code !== 'EEXIST') throw e;
        return { status: 409, body: { error: 'assistant_busy' } };
      }
      try { return await fn(); } finally { try { fs.closeSync(fd); } catch (_) {} try { fs.rmSync(lockFile, { force: true }); } catch (_) {} }
    });
    chain = run.catch(() => {});
    return run;
  }

  const target = async (machine, body) => { try { return await deps.target(machine, body); } catch (e) { log(`assistant: ${machine} unreachable for ${body.op}`); return null; } };
  const cleared = (s) => ({ ...s, sessionId: null, workspace: null, surface: null, keyId: null, plugins: [] });

  // Retire a machine's key for `epoch` (the epoch that is now current). Offline -> pendingRevoke, applied later.
  async function retireOn(machine, epoch, keyId) {
    const r = await target(machine, { op: 'retire', epoch, ...(keyId ? { keyId } : {}) });
    return r && r.status === 200 ? null : { machine, epoch, ...(keyId ? { keyId } : {}) };
  }
  async function closeWs(sel) {
    if (sel.workspace && sel.machine) { try { await deps.close({ machine: sel.machine, workspace: sel.workspace }); } catch (e) { log(`assistant: close failed: ${e.message}`); } }
  }
  async function applyPending(sel) {
    if (!sel.pendingRevoke) return sel;
    const p = sel.pendingRevoke;
    const left = await retireOn(p.machine, p.epoch, p.keyId);
    if (left) return sel;
    const next = { ...sel, pendingRevoke: null };
    writeSel(next);
    return next;
  }

  async function alive(sel) {
    if (!sel.sessionId || !sel.keyId) return false;
    const r = await target(sel.machine, { op: 'status', epoch: sel.epoch, keyId: sel.keyId });
    if (!r) return null;   // unreachable: unknown, the record is left as it is
    return r.status === 200 && r.body && r.body.alive === true;
  }

  async function start(body) {
    if (!deps.serverToken()) return { status: 409, body: { error: 'assistant_needs_auth' } };
    const machine = body && typeof body.machine === 'string' && body.machine ? body.machine : null;
    if (!machine) return { status: 400, body: { error: 'bad_machine' } };
    // The account to run on, as a new session names it: 'default' (the Mac's own login) or a Keychain account.
    const account = body && body.account != null && body.account !== 'terminal' ? body.account : null;
    if (account === null) return { status: 400, body: { error: 'assistant_needs_account' } };
    if (!validAccount(account)) return { status: 400, body: { error: 'bad_account' } };
    return withLock(async () => {
      let sel = await applyPending(readSel());
      // R-10: a healthy current Assistant on the same Mac and account comes back as-is, no epoch bump.
      if (sel.machine === machine && sel.account === account && (await alive(sel)) === true) return { status: 200, body: publicView(sel) };
      const epoch = (Number(sel.epoch) || 0) + 1;
      let pendingRevoke = sel.pendingRevoke || null;
      if (sel.machine && (sel.keyId || sel.workspace)) {
        await closeWs(sel);
        pendingRevoke = (await retireOn(sel.machine, epoch, sel.keyId)) || pendingRevoke;
      }
      sel = { machine, account, epoch, sessionId: null, workspace: null, surface: null, keyId: null, startedAt: null, pendingRevoke };
      writeSel(sel);
      const t0 = now();
      const prep = await target(machine, { op: 'prepare', epoch, account });
      if (!prep) return { status: 502, body: { error: 'assistant_unreachable' } };
      if (prep.status !== 200 || !prep.body || !prep.body.keyId) return { status: prep.status || 502, body: { error: (prep.body && prep.body.error) || 'assistant_launch_failed', ...(prep.body && prep.body.reason ? { reason: prep.body.reason } : {}) } };
      sel.keyId = prep.body.keyId;
      // Plugins the probe saw (not a refusal reason): kept on the record so every device can show them.
      sel.plugins = Array.isArray(prep.body.plugins) ? prep.body.plugins.filter((n) => typeof n === 'string').slice(0, 64) : [];
      if (sel.plugins.length) log(`assistant: ${machine} plugins=${sel.plugins.join(',')}`);
      writeSel(sel);
      const fail = async (status, error) => {
        await closeWs(sel);
        const left = await retireOn(machine, epoch, sel.keyId);
        writeSel({ ...cleared(sel), pendingRevoke: left || sel.pendingRevoke });
        return { status, body: { error } };
      };
      let ws;
      try { ws = await deps.launch({ machine, cwd: prep.body.cwd, command: prep.body.command }); } catch (_) { return fail(502, 'assistant_launch_failed'); }
      sel.workspace = (ws && ws.workspace) || null;
      sel.surface = (ws && ws.surface) || null;
      writeSel(sel);
      const left = Math.max(0, LIMITS.readyMs - (now() - t0));
      const w = await target(machine, { op: 'wait', epoch, keyId: sel.keyId, timeoutMs: left });
      if (!(w && w.status === 200 && w.body && w.body.ready === true)) return fail(504, 'assistant_not_ready');
      sel.sessionId = `${machine}:${sel.surface}`;
      sel.startedAt = new Date(now()).toISOString();
      writeSel(sel);
      return { status: 200, body: publicView(sel) };
    });
  }

  // Restart recovery (§7.10, R-9): a dead or revoked Assistant is closed and cleared; an unreachable Mac is unknown.
  async function status() {
    return withLock(async () => {
      const sel = await applyPending(readSel());
      if (sel.sessionId && (await alive(sel)) === false) {
        await closeWs(sel);
        const left = await retireOn(sel.machine, sel.epoch, sel.keyId);
        const next = { ...cleared(sel), pendingRevoke: left || sel.pendingRevoke || null };
        writeSel(next);
        return { status: 200, body: publicView(next) };
      }
      return { status: 200, body: publicView(sel) };
    });
  }

  async function stop() {
    return withLock(async () => {
      const sel = readSel();
      const epoch = (Number(sel.epoch) || 0) + 1;
      const left = sel.machine ? await retireOn(sel.machine, epoch, sel.keyId) : null;
      const next = { ...cleared(sel), epoch, pendingRevoke: left || sel.pendingRevoke || null };
      writeSel(next);
      return { status: 200, body: publicView(next) };
    });
  }

  const publicView = (s) => ({ machine: s.machine || null, account: s.account || null, epoch: Number(s.epoch) || 0, sessionId: s.sessionId || null, startedAt: s.startedAt || null,
    plugins: Array.isArray(s.plugins) ? s.plugins : [] });

  return { start, status, stop, selFile, dir };
}

// Bridge daemon -> its own loopback server (POST /api/assistant/host). Settles its own deadline and
// destroys the socket (Bun: http.request's signal does not reject before headers).
function forwardToServer({ socket, port }, body, secret, timeoutMs, gone) {
  const http = require('http');
  return new Promise((resolve) => {
    const payload = Buffer.from(JSON.stringify(body));
    const opts = { method: 'POST', path: '/api/assistant/host', agent: false,
      headers: { 'content-type': 'application/json', 'content-length': String(payload.length), 'x-bridge-secret': secret || '' } };
    if (socket) opts.socketPath = socket; else { opts.hostname = '127.0.0.1'; opts.port = port; }
    let done = false;
    const finish = (r) => { if (!done) { done = true; clearTimeout(t); resolve(r); } };
    const req = http.request(opts, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => { let j = null; try { j = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch (_) {} finish({ status: res.statusCode, body: j }); });
      res.on('error', () => finish({ status: 502, body: { error: 'assistant_host_failed' } }));
    });
    const t = setTimeout(() => { req.destroy(); finish({ status: 504, body: { error: 'assistant_host_timeout' } }); }, timeoutMs);
    if (gone) gone(() => { req.destroy(); finish(null); });
    req.on('error', () => finish({ status: 502, body: { error: 'assistant_host_unreachable' } }));
    req.end(payload);
  });
}
// One relay deadline for every host op: the longest op (prepare's probe, wait) is bounded by readyMs.
const HOST_RELAY_MS = LIMITS.readyMs + LIMITS.apiTimeoutMs;

// Runs the pinned argv in print mode with hook lifecycle events on (--include-hook-events: without it a
// hook that runs never shows in the stream) and returns its first `system/init` event plus `hook_events`,
// the names of every hook event seen before it (then kills it: no model turn is needed). A real
// claude 2.1.337 prints SessionStart and UserPromptSubmit hook events before init, never after.
const isHookEvent = (o) => !!o && (/^hook/.test(String(o.subtype || '')) || /^hook/.test(String(o.type || '')));
function probeInitWith(spawn) {
  return ({ argv, cwd, timeoutMs }) => new Promise((resolve) => {
    let out = '';
    let done = false;
    const hooks = [];
    const env = { ...process.env };
    delete env.SERVER_TOKEN; delete env.BRIDGE_SECRET;
    // the launcher's switches, fixed like LAUNCH_ENV_PREFIX: no cmux status hooks, never unattended mode
    delete env.HYPERMUX_SKIP_PERMISSIONS; delete env.CMUX_SURFACE_ID; env.CMUX_CLAUDE_HOOKS_DISABLED = '1';
    let child;
    try { child = spawn(argv[0], [...argv.slice(1), '-p', '--output-format', 'stream-json', '--verbose', '--include-hook-events'], { cwd, env, stdio: ['pipe', 'pipe', 'ignore'] }); } catch (_) { return resolve(null); }
    const finish = (v) => { if (done) return; done = true; clearTimeout(t); try { child.kill('SIGTERM'); } catch (_) {} resolve(v); };
    const t = setTimeout(() => finish(null), timeoutMs);
    child.on('error', () => finish(null));
    child.on('exit', () => finish(null));
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d) => {
      out += d;
      let i;
      while ((i = out.indexOf('\n')) >= 0) {
        const line = out.slice(0, i); out = out.slice(i + 1);
        let o = null;
        try { o = JSON.parse(line); } catch (_) { continue; }
        if (isHookEvent(o)) hooks.push(String(o.hook_name || o.hook_event || o.subtype || o.type));
        else if (o && o.type === 'system' && o.subtype === 'init') return finish({ ...o, hook_events: hooks.slice() });
      }
    });
    try { child.stdin.end('ok\n'); } catch (_) {}
  });
}

module.exports = { createAssistant, createAssistantHost, forwardToServer, hostBody, HOST_OPS, HOST_RELAY_MS, probeInitWith, readAllowed, checkEffectiveConfig, launchArgv, launcherPath, LAUNCH_ENV_PREFIX, versionOk, LIMITS, LAUNCH, KEY_PREFIX, PKG_DIR };
