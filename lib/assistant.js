'use strict';
// p54 V-4 (Build A): the read-only Assistant session.
//
// One record per HyprMux setup (the paired server): <dir>/selection.json {machine, epoch, ...}.
//   POST /api/assistant/start {machine}  server auth; 409 assistant_needs_auth in open mode (no SERVER_TOKEN)
//   GET  /api/assistant                  the record every device pins (restart recovery runs here)
//   POST /api/assistant/stop             revoke the key, leave the pane as a normal session
//   POST /api/assistant/ready            hmx-assist handshake + heartbeat, with the read key only
//
// The Assistant holds a READ key, never SERVER_TOKEN: the key passes only GET /api/sessions and
// GET /api/sessions/:id/thread (plus its own heartbeat); every other /api/* answers 403 read_only.
// A key is bound to one epoch, has a fixed TTL, is renewed only for the current epoch, and is
// rejected once revoked, expired or from another epoch (specs §7.10, §8.2 R-8..R-10).
const crypto = require('crypto');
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

const hash = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');

function parseVersion(s) {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(String(s || ''));
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}
function versionOk(v) {
  const got = parseVersion(v);
  const min = parseVersion(LIMITS.claudeVersionMin);
  if (!got || !min) return false;
  if (got[0] > LIMITS.claudeVersionMaxMajor) return false;
  for (let i = 0; i < 3; i++) { if (got[i] > min[i]) return true; if (got[i] < min[i]) return false; }
  return true;
}

// R-8: the effective config Claude reports in its session init event must equal the allowlist.
// init = { tools: [...], mcp_servers: [{name, status}], hooks?: [...], plugins?: [...], setting_sources?: [...], claude_code_version? }
function checkEffectiveConfig(init, allow = LAUNCH.allow) {
  if (!init || typeof init !== 'object') return { ok: false, reason: 'no_init' };
  if (init.claude_code_version != null && !versionOk(init.claude_code_version)) return { ok: false, reason: 'claude_version' };
  const same = (a, b) => Array.isArray(a) && a.length === b.length && [...a].sort().every((x, i) => x === [...b].sort()[i]);
  const tools = Array.isArray(init.tools) ? init.tools : null;
  if (!tools || !same(tools, allow.tools)) return { ok: false, reason: 'tools' };
  const servers = Array.isArray(init.mcp_servers) ? init.mcp_servers.map((s) => (s && s.name) || s) : null;
  if (!servers || !same(servers, allow.mcpServers)) return { ok: false, reason: 'mcp_servers' };
  if (!same(init.hooks || [], allow.hooks)) return { ok: false, reason: 'hooks' };
  if (!same(init.plugins || [], allow.plugins)) return { ok: false, reason: 'plugins' };
  if (!same(init.setting_sources || [], allow.settingSources)) return { ok: false, reason: 'setting_sources' };
  return { ok: true };
}

// The checked-in argv with paths filled in. No secret is ever part of it.
function launchArgv({ mcpConfig, settings }) {
  return LAUNCH.argv.map((a) => a.replace('{MCP_CONFIG}', mcpConfig).replace('{SETTINGS}', settings));
}
const shq = (s) => (s === '' ? "''" : /^[A-Za-z0-9_./:=,@+-]+$/.test(s) ? s : `'${String(s).replace(/'/g, `'\\''`)}'`);

// Static check of the files we are about to launch with (a tampered launch.json/settings.json fails closed).
function checkLaunchFiles(argv, settings) {
  const a = argv.join('\u0000');
  if (!a.includes('--strict-mcp-config') || argv[argv.indexOf('--tools') + 1] !== '' || argv[argv.indexOf('--setting-sources') + 1] !== '') return { ok: false, reason: 'argv' };
  if (argv.includes('--dangerously-skip-permissions') || argv.includes('--plugin-dir')) return { ok: false, reason: 'argv' };
  if (!settings || settings.disableAllHooks !== true || Object.keys(settings.hooks || {}).length || Object.keys(settings.enabledPlugins || {}).length) return { ok: false, reason: 'settings' };
  return { ok: true };
}

/**
 * deps:
 *   dir            state dir (~/.hyprmux/assistant), created 0700
 *   serverToken()  current SERVER_TOKEN ('' = open mode)
 *   api            { url } loopback TCP or { socket } UNIX listener hmx-assist reads through (§7.10 Transport)
 *   launch({machine, cwd, command}) -> {workspace, surface}   (local cmuxNewWorkspace via the Bridge)
 *   close({machine, workspace, surface})
 *   claudeVersion() -> '2.x.y'  (pinned range check before launch)
 *   runtime        absolute path of the JS runtime that runs hmx-assist (process.execPath)
 *   now()
 */
function createAssistant(deps) {
  const now = deps.now || Date.now;
  const dir = deps.dir;
  const log = deps.log || (() => {});
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const selFile = path.join(dir, 'selection.json');
  const keyFile = path.join(dir, 'key');
  const lockFile = path.join(dir, 'lock');
  const mcpFile = path.join(dir, 'mcp.json');

  // keys: keyId -> { hash, epoch, expiresAt, revoked }
  const keys = new Map();
  let live = { readyAt: 0, heartbeatAt: 0, epoch: -1, keyId: null };

  function readSel() {
    let raw;
    try { raw = fs.readFileSync(selFile, 'utf8'); } catch (e) {
      if (e.code === 'ENOENT') return { machine: null, epoch: 0, sessionId: null };
      throw e;   // unreadable = unknown, never "empty" (tools:cmux storage rule)
    }
    try { return JSON.parse(raw); } catch (_) { return { machine: null, epoch: 0, sessionId: null }; }
  }
  function writeSel(s) {
    const tmp = selFile + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(s, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, selFile);
  }

  function mintKey(epoch) {
    const keyId = crypto.randomBytes(6).toString('hex');
    const key = KEY_PREFIX + crypto.randomBytes(24).toString('base64url');
    keys.set(keyId, { hash: hash(key), epoch, expiresAt: now() + LIMITS.keyTtlMs, revoked: false });
    fs.writeFileSync(keyFile, JSON.stringify({ key, keyId, epoch }), { mode: 0o600 });
    fs.chmodSync(keyFile, 0o600);
    return { keyId, key };
  }
  function revoke(keyId) {
    const k = keyId && keys.get(keyId);
    if (k) k.revoked = true;
    try { fs.rmSync(keyFile, { force: true }); } catch (_) {}
  }
  function verifyKey(token) {
    if (typeof token !== 'string' || !token.startsWith(KEY_PREFIX)) return null;
    const h = hash(token);
    const sel = safeSel();
    for (const [keyId, k] of keys) {
      if (!crypto.timingSafeEqual(Buffer.from(k.hash), Buffer.from(h))) continue;
      if (k.revoked || now() >= k.expiresAt) return null;
      if (!sel || k.epoch !== sel.epoch) return null;
      return { keyId, epoch: k.epoch, scope: 'read' };
    }
    return null;
  }
  function renew(keyId, epoch) {
    const sel = safeSel();
    const k = keys.get(keyId);
    if (!k || k.revoked || !sel || epoch !== sel.epoch || k.epoch !== epoch || now() >= k.expiresAt) return false;
    k.expiresAt = now() + LIMITS.keyTtlMs;
    return true;
  }
  function safeSel() { try { return readSel(); } catch (_) { return null; } }

  const healthy = (sel) => !!(sel && sel.sessionId && live.epoch === sel.epoch && live.keyId === sel.keyId
    && live.readyAt && now() - live.heartbeatAt <= LIMITS.heartbeatMs * 2);

  // R-9: handshake + heartbeat from hmx-assist, authenticated by the read key.
  function ready(cred, body) {
    const sel = safeSel();
    if (!cred || !sel || cred.epoch !== sel.epoch || (body && body.epoch != null && body.epoch !== sel.epoch)) return { status: 409, body: { error: 'stale_epoch' } };
    if (live.epoch !== sel.epoch || live.keyId !== cred.keyId) live = { readyAt: now(), heartbeatAt: now(), epoch: sel.epoch, keyId: cred.keyId };
    else live.heartbeatAt = now();
    renew(cred.keyId, sel.epoch);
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
    revoke(sel.keyId);
    if (sel.workspace && sel.machine) {
      try { await deps.close({ machine: sel.machine, workspace: sel.workspace, surface: sel.surface }); } catch (e) { log(`assistant: close failed ${reason}: ${e.message}`); }
    }
    live = { readyAt: 0, heartbeatAt: 0, epoch: -1, keyId: null };
  }

  function writeMcpConfig() {
    const env = { HMX_ASSIST_KEY_FILE: keyFile };
    if (deps.api && deps.api.socket) env.HMX_API_SOCKET = deps.api.socket; else env.HMX_API_URL = (deps.api && deps.api.url) || '';
    const cfg = { mcpServers: { [MCP_NAME]: { type: 'stdio', command: deps.runtime || process.execPath, args: [path.join(PKG_DIR, 'hmx-assist.js')], env } } };
    fs.writeFileSync(mcpFile, JSON.stringify(cfg, null, 2), { mode: 0o600 });
    fs.copyFileSync(path.join(PKG_DIR, 'CLAUDE.md'), path.join(dir, 'CLAUDE.md'));
    return cfg;
  }

  async function start(body) {
    if (!deps.serverToken()) return { status: 409, body: { error: 'assistant_needs_auth' } };
    const machine = body && typeof body.machine === 'string' && body.machine ? body.machine : null;
    if (!machine) return { status: 400, body: { error: 'bad_machine' } };
    return withLock(async () => {
      let sel = readSel();
      // R-10: a healthy current Assistant on the same Mac comes back as-is, no epoch bump.
      if (sel.machine === machine && healthy(sel)) return { status: 200, body: publicView(sel) };
      if (sel.keyId || sel.workspace) {
        if (sel.machine && sel.machine !== machine && deps.offline && deps.offline(sel.machine)) sel.pendingRevoke = { machine: sel.machine, keyId: sel.keyId };
        await retire(sel, 'replace');
      }
      const argv = launchArgv({ mcpConfig: mcpFile, settings: path.join(PKG_DIR, 'settings.json') });
      const settings = JSON.parse(fs.readFileSync(path.join(PKG_DIR, 'settings.json'), 'utf8'));
      const files = checkLaunchFiles(argv, settings);
      if (!files.ok) return { status: 500, body: { error: 'assistant_config_rejected', reason: files.reason } };
      let ver = '';
      try { ver = deps.claudeVersion ? await deps.claudeVersion() : ''; } catch (_) {}
      if (!versionOk(ver)) return { status: 500, body: { error: 'assistant_config_rejected', reason: 'claude_version' } };

      const epoch = (Number(sel.epoch) || 0) + 1;
      sel = { machine, epoch, sessionId: null, workspace: null, surface: null, keyId: null, startedAt: null, pendingRevoke: sel.pendingRevoke || null };
      const { keyId } = mintKey(epoch);
      sel.keyId = keyId;
      writeSel(sel);
      writeMcpConfig();
      const command = argv.map(shq).join(' ');
      let ws;
      try { ws = await deps.launch({ machine, cwd: dir, command }); } catch (e) {
        await retire(sel, 'launch');
        writeSel({ ...sel, keyId: null });
        return { status: 502, body: { error: 'assistant_launch_failed' } };
      }
      sel.workspace = ws && ws.workspace || null;
      sel.surface = ws && ws.surface || null;
      writeSel(sel);
      const deadline = now() + LIMITS.readyMs;
      while (now() < deadline) {
        if (live.epoch === epoch && live.keyId === keyId && live.readyAt) break;
        await new Promise((r) => setTimeout(r, deps.readyPollMs != null ? deps.readyPollMs : LIMITS.readyPollMs));
      }
      if (!(live.epoch === epoch && live.readyAt)) {
        await retire(sel, 'not_ready');
        writeSel({ ...sel, sessionId: null, workspace: null, surface: null, keyId: null });
        return { status: 504, body: { error: 'assistant_not_ready' } };
      }
      sel.sessionId = `${machine}:${sel.surface}`;
      sel.startedAt = new Date(now()).toISOString();
      writeSel(sel);
      return { status: 200, body: publicView(sel) };
    });
  }

  // Restart recovery (§7.10, R-9): a record whose process stopped heartbeating is closed and cleared.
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
      revoke(sel.keyId);
      live = { readyAt: 0, heartbeatAt: 0, epoch: -1, keyId: null };
      const next = { ...sel, epoch: (Number(sel.epoch) || 0) + 1, sessionId: null, workspace: null, surface: null, keyId: null };
      writeSel(next);
      return { status: 200, body: publicView(next) };
    });
  }

  // Old Mac back online: apply a revoke the record kept for it.
  function reconnected(machine) {
    const sel = safeSel();
    if (!sel || !sel.pendingRevoke || sel.pendingRevoke.machine !== machine) return false;
    revoke(sel.pendingRevoke.keyId);
    writeSel({ ...sel, pendingRevoke: null });
    return true;
  }

  const publicView = (s) => ({ machine: s.machine || null, epoch: Number(s.epoch) || 0, sessionId: s.sessionId || null, startedAt: s.startedAt || null });

  function presentedKey(req, u) {
    for (const t of presentedTokens(req, u)) { const c = verifyKey(t); if (c) return c; }
    return null;
  }
  const presentsAssistantKey = (req, u) => presentedTokens(req, u).length > 0;

  return { start, status, stop, ready, verifyKey, renew, revoke, reconnected, presentedKey, presentsAssistantKey, keyFile, selFile, mcpFile, dir };
}

module.exports = { createAssistant, readAllowed, checkEffectiveConfig, checkLaunchFiles, launchArgv, versionOk, LIMITS, LAUNCH, KEY_PREFIX, PKG_DIR };
