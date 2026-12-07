'use strict';
// p54 V-4 (Build A): the read-only Assistant session + hmx-assist read tools.
// Unit: lib/assistant.js (selection, epoch, key, readiness, config check), assistant/hmx-assist.js.
// Integration: a REAL server.js child (test/helpers/server-boot.js) with a test-owned fake bridge and a
// fake `claude` on PATH; the hmx-assist handshake is driven with the key the server wrote to its 0600 file.
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const A = require('../lib/assistant');
const H = require('../assistant/hmx-assist');
const { bootServer } = require('./helpers/server-boot');

const dirs = [];
function tmp() { const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'p54-'))); dirs.push(d); return d; }
after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });

function mk(over = {}) {
  let t = 1_000_000;
  const calls = { launch: [], close: [] };
  const a = A.createAssistant({
    dir: path.join(tmp(), 'assistant'), serverToken: () => 'tok', api: { url: 'http://127.0.0.1:1' }, runtime: '/usr/bin/env',
    claudeVersion: async () => '2.1.0 (Claude Code)', now: () => t, readyPollMs: 1,
    launch: async (x) => { calls.launch.push(x); if (over.onLaunch) over.onLaunch(a); return { workspace: 'workspace:' + calls.launch.length, surface: 'S' + calls.launch.length }; },
    close: async (x) => { calls.close.push(x); },
    ...over.deps,
  });
  return { a, calls, tick: (ms) => { t += ms; }, now: () => t };
}
const keyOf = (a) => JSON.parse(fs.readFileSync(a.keyFile, 'utf8'));
// The literal body hmx-assist sends to /api/assistant/ready (app<->Bridge shape rule: assert the other side's shape).
const handshakeAs = (a) => { const k = keyOf(a); return a.ready(a.verifyKey(k.key), { epoch: k.epoch, keyId: k.keyId }); };

test('hmx-assist exposes only sessions, thread, ready (no propose/send/choose)', () => {
  assert.deepEqual(H.TOOLS.map((t) => t.name).sort(), ['ready', 'sessions', 'thread']);
  assert.deepEqual([...A.LAUNCH.allow.tools].sort(), ['mcp__hmx-assist__ready', 'mcp__hmx-assist__sessions', 'mcp__hmx-assist__thread']);
});

test('read key passes only the session reads and its heartbeat', () => {
  assert.equal(A.readAllowed('GET', '/api/sessions'), true);
  assert.equal(A.readAllowed('GET', '/api/sessions/m1:S1/thread'), true);
  assert.equal(A.readAllowed('POST', '/api/assistant/ready'), true);
  for (const [m, p] of [['POST', '/api/cmux/send'], ['POST', '/api/cmux/choose'], ['POST', '/api/cmux/new-workspace'], ['POST', '/api/cmux/focus-pane'],
    ['POST', '/api/assistant/start'], ['GET', '/api/sessions/x/attachment/1'], ['POST', '/api/sessions'], ['GET', '/api/cmux/tree']]) assert.equal(A.readAllowed(m, p), false, p);
});

test('pinned launch: no built-in tools, only hmx-assist, no hooks/plugins; argv carries no secret', () => {
  const argv = A.launchArgv({ mcpConfig: '/x/mcp.json', settings: '/x/settings.json' });
  assert.equal(argv[0], 'claude');
  assert.equal(argv[argv.indexOf('--tools') + 1], '');
  assert.ok(argv.includes('--strict-mcp-config'));
  assert.equal(argv[argv.indexOf('--setting-sources') + 1], '');
  const settings = JSON.parse(fs.readFileSync(path.join(A.PKG_DIR, 'settings.json'), 'utf8'));
  for (const t of ['Bash', 'Edit', 'Write', 'WebFetch']) assert.ok(settings.permissions.deny.includes(t), t);
  assert.equal(A.checkLaunchFiles(argv, settings).ok, true);
  assert.equal(A.checkLaunchFiles([...argv, '--dangerously-skip-permissions'], settings).ok, false);
  assert.equal(A.checkLaunchFiles(argv, { ...settings, hooks: { Stop: [{}] } }).ok, false);
});

test('effective config check fails closed on extra tool, inherited hook/plugin, missing MCP, unsupported version', () => {
  const good = { tools: [...A.LAUNCH.allow.tools], mcp_servers: [{ name: 'hmx-assist', status: 'connected' }], claude_code_version: '2.1.0' };
  assert.equal(A.checkEffectiveConfig(good).ok, true);
  assert.equal(A.checkEffectiveConfig({ ...good, tools: [...good.tools, 'Bash'] }).reason, 'tools');
  assert.equal(A.checkEffectiveConfig({ ...good, hooks: ['Stop'] }).reason, 'hooks');
  assert.equal(A.checkEffectiveConfig({ ...good, plugins: ['p'] }).reason, 'plugins');
  assert.equal(A.checkEffectiveConfig({ ...good, mcp_servers: [] }).reason, 'mcp_servers');
  assert.equal(A.checkEffectiveConfig({ ...good, claude_code_version: '9.0.0' }).reason, 'claude_version');
  assert.equal(A.checkEffectiveConfig(null).ok, false);
});

test('start refuses in open mode with 409 assistant_needs_auth', async () => {
  const { a, calls } = mk({ deps: { serverToken: () => '' } });
  const r = await a.start({ machine: 'm1' });
  assert.deepEqual([r.status, r.body.error], [409, 'assistant_needs_auth']);
  assert.equal(calls.launch.length, 0);
});

test('unsupported claude version -> 500 assistant_config_rejected, nothing launched', async () => {
  const { a, calls } = mk({ deps: { claudeVersion: async () => '9.0.0' } });
  const r = await a.start({ machine: 'm1' });
  assert.deepEqual([r.status, r.body.error], [500, 'assistant_config_rejected']);
  assert.equal(calls.launch.length, 0);
});

test('concurrent starts return the same sessionId and launch one workspace; key file 0600; no SERVER_TOKEN anywhere', async () => {
  const { a, calls } = mk({ onLaunch: (x) => setImmediate(() => handshakeAs(x)) });
  const [r1, r2] = await Promise.all([a.start({ machine: 'm1' }), a.start({ machine: 'm1' })]);
  assert.equal(r1.status, 200);
  assert.equal(r1.body.sessionId, 'm1:S1');
  assert.equal(r2.body.sessionId, r1.body.sessionId);
  assert.equal(r2.body.epoch, r1.body.epoch);
  assert.equal(calls.launch.length, 1);
  assert.equal(fs.statSync(a.keyFile).mode & 0o777, 0o600);
  const cmd = calls.launch[0].command;
  assert.ok(!cmd.includes('tok'));
  for (const f of fs.readdirSync(a.dir)) assert.ok(!fs.readFileSync(path.join(a.dir, f), 'utf8').includes('"tok"'), f);
  const mcp = JSON.parse(fs.readFileSync(a.mcpFile, 'utf8'));
  assert.deepEqual(Object.keys(mcp.mcpServers), ['hmx-assist']);
  assert.ok(!('SERVER_TOKEN' in mcp.mcpServers['hmx-assist'].env));
});

test('startup timeout -> 504 assistant_not_ready, workspace closed, key revoked, lock released', async () => {
  const m = mk();
  const { a, calls } = m;
  const p = a.start({ machine: 'm1' });
  await new Promise((r) => setImmediate(r));
  const k = keyOf(a);
  m.tick(A.LIMITS.readyMs + 1);
  const r = await p;
  assert.deepEqual([r.status, r.body.error], [504, 'assistant_not_ready']);
  assert.equal(calls.close.length, 1);
  assert.equal(a.verifyKey(k.key), null);
  assert.ok(!fs.existsSync(path.join(a.dir, 'lock')));
  assert.ok(!fs.existsSync(a.keyFile));
});

test('Mac change bumps epoch and revokes the old key; old-epoch renewal refused; offline old Mac revoked on reconnect', async () => {
  const m = mk({ onLaunch: (x) => setImmediate(() => handshakeAs(x)), deps: { offline: (id) => id === 'm1' } });
  const { a } = m;
  const r1 = await a.start({ machine: 'm1' });
  const k1 = keyOf(a);
  const r2 = await a.start({ machine: 'm2' });
  assert.equal(r2.body.epoch, r1.body.epoch + 1);
  assert.equal(a.verifyKey(k1.key), null);
  assert.equal(a.renew(k1.keyId, k1.epoch), false);
  assert.ok(JSON.parse(fs.readFileSync(a.selFile, 'utf8')).pendingRevoke);
  assert.equal(a.reconnected('m1'), true);
  assert.equal(JSON.parse(fs.readFileSync(a.selFile, 'utf8')).pendingRevoke, null);
});

test('key expires at TTL when nothing renews it; renewal only for the current epoch', async () => {
  const m = mk({ onLaunch: (x) => setImmediate(() => handshakeAs(x)) });
  await m.a.start({ machine: 'm1' });
  const k = keyOf(m.a);
  assert.ok(m.a.verifyKey(k.key));
  assert.equal(m.a.renew(k.keyId, k.epoch + 1), false);
  m.tick(A.LIMITS.keyTtlMs + 1);
  assert.equal(m.a.verifyKey(k.key), null);
});

test('readiness: process gone (no heartbeat) -> not ready, closed, key revoked, sessionId null; healthy start returns as-is', async () => {
  const m = mk({ onLaunch: (x) => setImmediate(() => handshakeAs(x)) });
  const r1 = await m.a.start({ machine: 'm1' });
  const again = await m.a.start({ machine: 'm1' });
  assert.equal(again.body.epoch, r1.body.epoch);
  assert.equal(m.calls.launch.length, 1);
  const k = keyOf(m.a);
  m.tick(A.LIMITS.heartbeatMs * 2 + 1);
  const s = await m.a.status();
  assert.equal(s.body.sessionId, null);
  assert.equal(m.calls.close.length, 1);
  assert.equal(m.a.verifyKey(k.key), null);
});

test('stale-epoch handshake is refused', async () => {
  const m = mk({ onLaunch: (x) => setImmediate(() => handshakeAs(x)) });
  await m.a.start({ machine: 'm1' });
  const k = keyOf(m.a);
  const r = m.a.ready(m.a.verifyKey(k.key), { epoch: k.epoch - 1, keyId: k.keyId });
  assert.equal(r.status, 409);
});

// ---------- hmx-assist over HMX_API_SOCKET (SERVER_SOCKET install) ----------
test('hmx-assist works over HMX_API_SOCKET and sends the read key + ready shape the server reads', async () => {
  const d = tmp();
  const sock = path.join(d, 'api.sock');
  const keyFile = path.join(d, 'key');
  fs.writeFileSync(keyFile, JSON.stringify({ key: A.KEY_PREFIX + 'abc', keyId: 'k1', epoch: 3 }), { mode: 0o600 });
  const seen = [];
  const srv = http.createServer((req, res) => {
    let b = ''; req.on('data', (c) => { b += c; });
    req.on('end', () => { seen.push({ m: req.method, url: req.url, auth: req.headers.authorization, body: b }); res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ ok: true, sessions: [] })); });
  });
  await new Promise((r) => srv.listen(sock, r));
  const env = { HMX_API_SOCKET: sock, HMX_ASSIST_KEY_FILE: keyFile };
  const out = [];
  const on = H.createServer(env, (o) => out.push(o));
  await on({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  assert.deepEqual(out[0].result.tools.map((t) => t.name).sort(), ['ready', 'sessions', 'thread']);
  await on({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'sessions', arguments: {} } });
  await on({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'thread', arguments: { id: 'm1:S1', limit: 99 } } });
  await on({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'ready', arguments: {} } });
  await on({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'send', arguments: {} } });
  srv.close();
  assert.equal(out[1].result.isError, false);
  assert.deepEqual(seen.map((s) => `${s.m} ${s.url}`), ['GET /api/sessions', `GET /api/sessions/m1%3AS1/thread?limit=${A.LIMITS.threadLimitMax}`, 'POST /api/assistant/ready']);
  assert.ok(seen.every((s) => s.auth === `Bearer ${A.KEY_PREFIX}abc`));
  assert.deepEqual(JSON.parse(seen[2].body), { epoch: 3, keyId: 'k1' });
  assert.equal(out[4].error.code, -32602);
});

// ---------- REAL server.js ----------
function fakeClaude(version) {
  const d = tmp();
  fs.writeFileSync(path.join(d, 'claude'), `#!/bin/sh\necho "${version} (Claude Code)"\n`, { mode: 0o755 });
  return d;
}
async function fakeBridgeTcp() {
  const log = [];
  const srv = http.createServer((req, res) => {
    let b = ''; req.on('data', (c) => { b += c; });
    req.on('end', () => {
      log.push({ url: req.url, body: b });
      res.setHeader('content-type', 'application/json');
      if (req.url === '/cmux/new-workspace') return res.end(JSON.stringify({ ok: true, workspace: 'workspace:9', id: 'SURF-9', workspaces: [] }));
      if (req.url.startsWith('/cmux/sessions')) return res.end(JSON.stringify({ sessions: [] }));
      res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return { log, url: `http://127.0.0.1:${srv.address().port}`, close: () => srv.close() };
}
function req(base, method, p, token, body) {
  return new Promise((resolve, reject) => {
    const u = new URL(base + p);
    const data = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const r = http.request({ method, hostname: u.hostname, port: u.port, path: u.pathname + u.search,
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(data ? { 'content-type': 'application/json', 'content-length': data.length } : {}) } }, (res) => {
      let s = ''; res.on('data', (c) => { s += c; }); res.on('end', () => { let j = null; try { j = JSON.parse(s); } catch (_) {} resolve({ status: res.statusCode, body: j }); });
    });
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });
}

test('server: open mode start -> 409 assistant_needs_auth', async () => {
  const s = await bootServer({ env: { PATH: `${fakeClaude('2.1.0')}:${process.env.PATH}`, PUSH_ENABLED: '0' } });
  try {
    const r = await req(s.base, 'POST', '/api/assistant/start', null, { machine: 'default' });
    assert.deepEqual([r.status, r.body && r.body.error], [409, 'assistant_needs_auth']);
  } finally { await s.stop(); }
});

test('server: start requires auth, launches one workspace, read key gets only reads; mutations 403 read_only', async () => {
  const br = await fakeBridgeTcp();
  const TOKEN = 'p54-server-token';
  const s = await bootServer({ env: { PATH: `${fakeClaude('2.1.0')}:${process.env.PATH}`, SERVER_TOKEN: TOKEN, CMUX_MACHINE_URL: br.url, CMUX_MACHINE_SECRET: 'p54-secret', PUSH_ENABLED: '0' } });
  try {
    assert.equal((await req(s.base, 'POST', '/api/assistant/start', null, { machine: 'default' })).status, 401);
    const keyFile = path.join(s.cwd, '.hyprmux', 'assistant', 'key');
    // play hmx-assist: handshake as soon as the key exists
    const hs = (async () => {
      for (let i = 0; i < 400 && !fs.existsSync(keyFile); i++) await new Promise((r) => setTimeout(r, 25));
      const k = JSON.parse(fs.readFileSync(keyFile, 'utf8'));
      for (let i = 0; i < 40; i++) {
        const r = await req(s.base, 'POST', '/api/assistant/ready', k.key, { epoch: k.epoch, keyId: k.keyId });
        if (r.status === 200) return k;
        await new Promise((x) => setTimeout(x, 25));
      }
      return k;
    })();
    const [r1, r2] = await Promise.all([req(s.base, 'POST', '/api/assistant/start', TOKEN, { machine: 'default' }), req(s.base, 'POST', '/api/assistant/start', TOKEN, { machine: 'default' })]);
    const k = await hs;
    assert.equal(r1.status, 200, JSON.stringify(r1.body));
    assert.equal(r1.body.sessionId, 'default:SURF-9');
    assert.equal(r2.body.sessionId, r1.body.sessionId);
    assert.equal(br.log.filter((l) => l.url === '/cmux/new-workspace').length, 1);
    const launched = JSON.parse(br.log.find((l) => l.url === '/cmux/new-workspace').body);
    assert.ok(!launched.command.includes(TOKEN));
    assert.ok(launched.command.startsWith('claude --tools'));
    for (const p of ['/api/cmux/send', '/api/cmux/choose', '/api/cmux/new-workspace', '/api/cmux/focus-pane']) {
      const r = await req(s.base, 'POST', p, k.key, { machine: 'default' });
      assert.deepEqual([r.status, r.body && r.body.error], [403, 'read_only'], p);
    }
    assert.equal((await req(s.base, 'GET', '/api/sessions', k.key)).status, 200);
    assert.equal((await req(s.base, 'GET', '/api/assistant', TOKEN)).body.sessionId, 'default:SURF-9');
    assert.equal((await req(s.base, 'GET', '/api/sessions', A.KEY_PREFIX + 'forged')).status, 401);
    for (const f of fs.readdirSync(path.join(s.cwd, '.hyprmux', 'assistant'))) {
      assert.ok(!fs.readFileSync(path.join(s.cwd, '.hyprmux', 'assistant', f), 'utf8').includes(TOKEN), f);
    }
  } finally { await s.stop(); br.close(); }
});
