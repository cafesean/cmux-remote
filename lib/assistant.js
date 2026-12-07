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
// Before launch the pinned argv runs once as a probe; its session init event (the effective tools,
// MCP servers, plugins) must equal the allowlist, else start fails closed (R-8).
const fs = require('fs');
const path = require('path');
const { LIMITS: ALL } = require('../config/limits');

const LIMITS = ALL.assistant;
const PKG_DIR = path.join(__dirname, '..', 'assistant');
const LAUNCH = JSON.parse(fs.readFileSync(path.join(PKG_DIR, 'launch.json'), 'utf8'));
const KEY_PREFIX = 'hmxa_';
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
// init = { type:'system', subtype:'init', tools, mcp_servers:[{name,status}], plugins?, hooks?, claude_code_version }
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
  if (!same(names(init.plugins), allow.plugins)) return { ok: false, reason: 'plugins' };
  return { ok: true };
}

// The checked-in argv with paths filled in. No secret is ever part of it.
function launchArgv({ mcpConfig, settings }) {
  return LAUNCH.argv.map((a) => a.replace('{MCP_CONFIG}', mcpConfig).replace('{SETTINGS}', settings));
}
const shq = (s) => (s === '' ? "''" : /^[A-Za-z0-9_./:=,@+-]+$/.test(s) ? s : `'${String(s).replace(/'/g, `'\\''`)}'`);

/**
 * deps:
 *   dir            state dir (~/.hyprmux/assistant), created 0700
 *   pairing        lib/pairing.js instance (mintAssistant / verifyAssistant / renewAssistant / retireAssistant / assistantAlive)
 *   serverToken()  current SERVER_TOKEN ('' = open mode)
 *   api            { url } loopback TCP or { socket } UNIX listener hmx-assist reads through (§7.10 Transport)
 *   probeInit({argv, cwd, env}) -> init event object (runs the pinned argv once, reads its first init line)
 *   launch({machine, cwd, command}) -> {workspace, surface}
 *   close({machine, workspace, surface})
 *   offline(machine) -> bool
 *   runtime, now, log, setTimer (the ready-wait timer; tests pass a short one)
 */
function createAssistant(deps) {
  const now = deps.now || Date.now;
  const dir = deps.dir;
  const log = deps.log || (() => {});
  const pairing = deps.pairing;
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const selFile = path.join(dir, 'selection.json');
  const keyFile = path.join(dir, 'key');
  const lockFile = path.join(dir, 'lock');
  const mcpFile = path.join(dir, 'mcp.json');

  let live = { readyAt: 0, heartbeatAt: 0, epoch: -1, keyId: null };
  let wake = null;   // resolves the start that waits for this epoch's handshake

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
  const safeSel = () => { try { return readSel(); } catch (_) { return null; } };

  function writeKeyFile(key, keyId, epoch) {
    fs.writeFileSync(keyFile, JSON.stringify({ key, keyId, epoch }), { mode: 0o600 });
    fs.chmodSync(keyFile, 0o600);
  }
  function dropKey(keyId) {
    if (keyId) pairing.revoke(keyId);
    try { fs.rmSync(keyFile, { force: true }); } catch (_) {}
  }

  const healthy = (sel) => !!(sel && sel.sessionId && live.epoch === sel.epoch && live.keyId === sel.keyId
    && live.readyAt && now() - live.heartbeatAt <= LIMITS.heartbeatMs * 2 && pairing.assistantAlive(sel.keyId));

  // R-9: handshake + heartbeat from hmx-assist, authenticated by the read key (cred from pairing.verifyAssistant).
  function ready(cred, body) {
    const sel = safeSel();
    if (!cred || !sel || cred.epoch !== sel.epoch || cred.id !== sel.keyId || (body && body.epoch != null && body.epoch !== sel.epoch)) return { status: 409, body: { error: 'stale_epoch' } };
    if (live.epoch !== sel.epoch || live.keyId !== cred.id) live = { readyAt: now(), heartbeatAt: now(), epoch: sel.epoch, keyId: cred.id };
    else live.heartbeatAt = now();
    pairing.renewAssistant(cred.id, sel.epoch, LIMITS.keyTtlMs);
    if (wake) wake();
    return { status: 200, body: { ok: true, epoch: sel.epoch } };
  }

  // Single lock: in-process chain + a lock file so a second server process cannot interleave.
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

  async function retire(sel, reason) {
    dropKey(sel.keyId);
    if (sel.workspace && sel.machine) {
      try { await deps.close({ machine: sel.machine, workspace: sel.workspace, surface: sel.surface }); } catch (e) { log(`assistant: close failed ${reason}: ${e.message}`); }
    }
    live = { readyAt: 0, heartbeatAt: 0, epoch: -1, keyId: null };
  }

  function mcpEnv(probe) {
    const env = { HMX_ASSIST_KEY_FILE: keyFile };
    if (deps.api && deps.api.socket) env.HMX_API_SOCKET = deps.api.socket; else env.HMX_API_URL = (deps.api && deps.api.url) || '';
    if (probe) env.HMX_ASSIST_PROBE = '1';   // the probe's hmx-assist answers tools but sends no ready handshake
    return env;
  }
  function writeMcpConfig(probe) {
    const cfg = { mcpServers: { [MCP_NAME]: { type: 'stdio', command: deps.runtime || process.execPath, args: [path.join(PKG_DIR, 'hmx-assist.js')], env: mcpEnv(probe) } } };
    fs.writeFileSync(mcpFile, JSON.stringify(cfg, null, 2), { mode: 0o600 });
    fs.copyFileSync(path.join(PKG_DIR, 'CLAUDE.md'), path.join(dir, 'CLAUDE.md'));
  }

  function waitReady(epoch, keyId, ms) {
    return new Promise((resolve) => {
      const done = () => { clearTimeout(t); wake = null; resolve(live.epoch === epoch && live.keyId === keyId && !!live.readyAt); };
      const t = (deps.setTimer || setTimeout)(done, ms);
      wake = () => { if (live.epoch === epoch && live.keyId === keyId && live.readyAt) done(); };
      wake();
    });
  }

  async function start(body) {
    if (!deps.serverToken()) return { status: 409, body: { error: 'assistant_needs_auth' } };
    const machine = body && typeof body.machine === 'string' && body.machine ? body.machine : null;
    if (!machine) return { status: 400, body: { error: 'bad_machine' } };
    return withLock(async () => {
      let sel = readSel();
      // R-10: a healthy current Assistant on the same Mac comes back as-is, no epoch bump.
      if (sel.machine === machine && healthy(sel)) return { status: 200, body: publicView(sel) };
      const pendingRevoke = sel.machine && sel.machine !== machine && sel.keyId && deps.offline && deps.offline(sel.machine)
        ? { machine: sel.machine, keyId: sel.keyId } : (sel.pendingRevoke || null);
      if (sel.keyId || sel.workspace) await retire(sel, 'replace');

      const epoch = (Number(sel.epoch) || 0) + 1;
      const t0 = now();
      const minted = pairing.mintAssistant({ epoch, ttlMs: LIMITS.keyTtlMs });
      if (!minted || minted.error) return { status: 503, body: { error: 'assistant_storage_failed' } };   // unreadable devices.json: nothing minted
      sel = { machine, epoch, sessionId: null, workspace: null, surface: null, keyId: minted.id, startedAt: null, pendingRevoke };
      writeSel(sel);
      writeKeyFile(minted.key, minted.id, epoch);

      const argv = launchArgv({ mcpConfig: mcpFile, settings: path.join(PKG_DIR, 'settings.json') });
      const fail = async (status, error, extra) => {
        await retire(sel, error);
        writeSel({ ...sel, sessionId: null, workspace: null, surface: null, keyId: null });
        return { status, body: { error, ...(extra || {}) } };
      };
      // R-8: run the pinned argv once and check the effective config its init event reports.
      writeMcpConfig(true);
      let init = null;
      try { init = await deps.probeInit({ argv, cwd: dir, timeoutMs: LIMITS.readyMs }); } catch (_) { init = null; }
      const cfg = checkEffectiveConfig(init);
      if (!cfg.ok) return fail(500, 'assistant_config_rejected', { reason: cfg.reason });

      writeMcpConfig(false);
      let ws;
      try { ws = await deps.launch({ machine, cwd: dir, command: argv.map(shq).join(' ') }); } catch (_) { return fail(502, 'assistant_launch_failed'); }
      sel.workspace = (ws && ws.workspace) || null;
      sel.surface = (ws && ws.surface) || null;
      writeSel(sel);
      const left = Math.max(0, LIMITS.readyMs - (now() - t0));
      if (!(await waitReady(epoch, minted.id, left))) return fail(504, 'assistant_not_ready');
      sel.sessionId = `${machine}:${sel.surface}`;
      sel.startedAt = new Date(now()).toISOString();
      writeSel(sel);
      return { status: 200, body: publicView(sel) };
    });
  }

  // Restart recovery (§7.10, R-9): a record whose process stopped heartbeating, or whose key was
  // revoked or expired, is closed and cleared.
  async function status() {
    return withLock(async () => {
      const sel = readSel();
      if (sel.sessionId && !healthy(sel)) {
        await retire(sel, 'heartbeat');
        const next = { ...sel, sessionId: null, workspace: null, surface: null, keyId: null };
        writeSel(next);
        return { status: 200, body: publicView(next) };
      }
      return { status: 200, body: publicView(sel) };
    });
  }

  async function stop() {
    return withLock(async () => {
      const sel = readSel();
      dropKey(sel.keyId);
      live = { readyAt: 0, heartbeatAt: 0, epoch: -1, keyId: null };
      const next = { ...sel, epoch: (Number(sel.epoch) || 0) + 1, sessionId: null, workspace: null, surface: null, keyId: null };
      pairing.retireAssistant(next.epoch);
      writeSel(next);
      return { status: 200, body: publicView(next) };
    });
  }

  // Old Mac back online: apply the revoke the record kept for it.
  function reconnected(machine) {
    const sel = safeSel();
    if (!sel || !sel.pendingRevoke || sel.pendingRevoke.machine !== machine) return false;
    pairing.revoke(sel.pendingRevoke.keyId);
    writeSel({ ...sel, pendingRevoke: null });
    return true;
  }

  const publicView = (s) => ({ machine: s.machine || null, epoch: Number(s.epoch) || 0, sessionId: s.sessionId || null, startedAt: s.startedAt || null });

  function presentedKey(req, u) {
    for (const t of presentedTokens(req, u)) { const c = pairing.verifyAssistant(t); if (c) return c; }
    return null;
  }
  const presentsAssistantKey = (req, u) => presentedTokens(req, u).length > 0;

  return { start, status, stop, ready, reconnected, presentedKey, presentsAssistantKey, keyFile, selFile, mcpFile, dir };
}

// Runs the pinned argv in print mode and returns its first `system/init` event (then kills it: no model turn is needed).
function probeInitWith(spawn) {
  return ({ argv, cwd, timeoutMs }) => new Promise((resolve) => {
    let out = '';
    let done = false;
    const env = { ...process.env };
    delete env.SERVER_TOKEN; delete env.BRIDGE_SECRET;
    let child;
    try { child = spawn(argv[0], [...argv.slice(1), '-p', '--output-format', 'stream-json', '--verbose'], { cwd, env, stdio: ['pipe', 'pipe', 'ignore'] }); } catch (_) { return resolve(null); }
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
        try { const o = JSON.parse(line); if (o && o.type === 'system' && o.subtype === 'init') return finish(o); } catch (_) {}
      }
    });
    try { child.stdin.end('ok\n'); } catch (_) {}
  });
}

module.exports = { createAssistant, probeInitWith, readAllowed, checkEffectiveConfig, launchArgv, versionOk, LIMITS, LAUNCH, KEY_PREFIX, PKG_DIR };
