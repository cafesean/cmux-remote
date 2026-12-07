'use strict';
// p54 V-4 (Build A): the read-only Assistant session + hmx-assist read tools.
// Unit: the selecting side (createAssistant) talks to one target-Mac host per machine
// (createAssistantHost on its own REAL lib/pairing.js) through the literal host-op objects the Bridge
// daemon forwards; the init probe is faked by fixture events. hmx-assist runs over a UNIX socket.
// Integration: REAL server.js + REAL bridge.js children: selecting server -> daemon /cmux/assistant ->
// the daemon's own loopback server /api/assistant/host; a fake `claude` on PATH prints the init event.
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
const { bootBridge } = require('./helpers/bridge-child');
const { writeFakeCmux } = require('./helpers/fake-cmux');
const { createPairing } = require('../lib/pairing');

const dirs = [];
function tmp() { const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'p54-'))); dirs.push(d); return d; }
after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });

const INIT_OK = { type: 'system', subtype: 'init', claude_code_version: '2.1.0', tools: [...A.LAUNCH.allow.tools],
  mcp_servers: [{ name: 'hmx-assist', status: 'connected' }], plugins: [] };
const quiet = { error() {}, log() {}, warn() {} };
// The init shape a real claude 2.1.337 printed for the pinned argv (tier-2 run), example paths/ids.
const REAL = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'p54', 'init-real-2.1.337.json'), 'utf8'));
const REAL_PLUGINS = REAL.init.plugins.map((p) => p.name);

function mk(over = {}) {
  let t = 1_000_000;
  const calls = { launch: [], close: [], probe: [], target: [] };
  const d = tmp();
  const hosts = {};
  const offline = new Set(over.offline || []);
  const hostOf = (machine) => hosts[machine] || (hosts[machine] = (() => {
    const pairing = (over.pairingFor && over.pairingFor(machine)) || createPairing({ file: path.join(d, machine, 'devices.json'), now: () => t, log: quiet });
    const h = A.createAssistantHost({ dir: path.join(d, machine, 'assistant'), pairing, api: { url: 'http://127.0.0.1:1' }, runtime: '/usr/bin/env', now: () => t,
      setTimer: over.setTimer, accounts: over.accounts || { keychainStatus: async () => 'ok', exists: async (n) => n === 'acc1' }, probeInit: async (x) => { calls.probe.push(x); return over.init !== undefined ? over.init : INIT_OK; } });
    h.pairing = pairing;
    return h;
  })());
  const a = A.createAssistant({
    dir: path.join(d, 'selecting'), serverToken: () => 'tok', now: () => t,
    // the wire: what the selecting server sends is what the host reads (JSON round trip, like the daemon hop)
    target: async (machine, body) => { calls.target.push({ machine, body }); if (offline.has(machine)) throw new Error('offline'); return hostOf(machine).handle(JSON.parse(JSON.stringify(body))); },
    launch: async (x) => { calls.launch.push(x); if (over.onLaunch) over.onLaunch(hostOf(x.machine)); return { workspace: 'workspace:' + calls.launch.length, surface: 'S' + calls.launch.length }; },
    close: async (x) => { calls.close.push(x); },
    ...over.deps,
  });
  return { a, hostOf, offline, calls, tick: (ms) => { t += ms; } };
}
const readKeyFile = (h) => JSON.parse(fs.readFileSync(h.keyFile, 'utf8'));
const credOf = (h, secret) => h.presentedKey({ headers: { authorization: `Bearer ${secret}` } }, new URL('http://x/'));
// The literal body hmx-assist sends to /api/assistant/ready (app<->Bridge shape rule: assert the other side's shape).
const handshakeAs = (h) => { const r = readKeyFile(h); return h.ready(credOf(h, r.key), { epoch: r.epoch, keyId: r.keyId }); };
const autoReady = (over = {}) => mk({ ...over, onLaunch: (h) => setImmediate(() => handshakeAs(h)) });

test('hmx-assist exposes only sessions, thread, ready (no propose/send/choose)', () => {
  assert.deepEqual(H.TOOLS.map((t) => t.name).sort(), ['ready', 'sessions', 'thread']);
  assert.deepEqual([...A.LAUNCH.allow.tools].sort(), ['mcp__hmx-assist__ready', 'mcp__hmx-assist__sessions', 'mcp__hmx-assist__thread']);
});

test('read key passes only the session reads and its heartbeat', () => {
  assert.equal(A.readAllowed('GET', '/api/sessions'), true);
  assert.equal(A.readAllowed('GET', '/api/sessions/m1:S1/thread'), true);
  assert.equal(A.readAllowed('POST', '/api/assistant/ready'), true);
  for (const [m, p] of [['POST', '/api/cmux/send'], ['POST', '/api/cmux/choose'], ['POST', '/api/cmux/new-workspace'], ['POST', '/api/cmux/focus-pane'],
    ['POST', '/api/assistant/start'], ['POST', '/api/assistant/host'], ['GET', '/api/sessions/x/attachment/1'], ['POST', '/api/sessions'], ['GET', '/api/cmux/tree']]) assert.equal(A.readAllowed(m, p), false, p);
});

test('host ops: the literal objects the selecting server sends pass hostBody unchanged; anything else is refused', () => {
  const lit = [{ op: 'prepare', epoch: 2 }, { op: 'prepare', epoch: 2, account: 'acc1' }, { op: 'prepare', epoch: 2, account: 'default' }, { op: 'wait', epoch: 2, keyId: 'k1', timeoutMs: 1000 }, { op: 'status', epoch: 2, keyId: 'k1' }, { op: 'retire', epoch: 3, keyId: 'k1' }, { op: 'retire', epoch: 3 }];
  for (const b of lit) assert.deepEqual(A.hostBody(b), b);
  assert.equal(A.hostBody({ op: 'wait', epoch: 1, keyId: 'k', timeoutMs: A.LIMITS.readyMs * 10 }).timeoutMs, A.LIMITS.readyMs);
  for (const b of [{ op: 'send', epoch: 1 }, { op: 'prepare' }, { op: 'prepare', epoch: -1 }, null]) assert.equal(A.hostBody(b), null);
});

test('pinned launch: no --bare, no built-in tools, only hmx-assist, hooks off, CLAUDE.md by flag; argv carries no secret', () => {
  const argv = A.launchArgv({ mcpConfig: '/x/mcp.json', settings: '/x/settings.json', claudeMd: '/x/CLAUDE.md', account: 'acc1' });
  // the account launcher every Bridge-started Claude session uses, then the account, then the claude flags
  assert.deepEqual(argv.slice(0, 3), [A.launcherPath(), 'acc1', '--']);
  assert.ok(A.launcherPath().endsWith('/bin/hypermux-claude') && fs.existsSync(A.launcherPath()));
  assert.equal(A.launchArgv({ mcpConfig: '/m', settings: '/s', claudeMd: '/c', account: 'default' })[1], 'a', "'default' = the Mac's own login, as new-session maps it");
  // no token or env value in argv: only the launcher, the account name, fixed flags and our own file paths
  assert.ok(argv.every((a) => !/TOKEN|OAUTH|sk-ant|=/.test(a)), 'no env assignment or token in argv');
  assert.equal(A.LAUNCH_ENV_PREFIX, 'CMUX_CLAUDE_HOOKS_DISABLED=1 HYPERMUX_SKIP_PERMISSIONS= ', 'the command prefix is fixed literals only');
  assert.ok(!argv.includes('--bare'), '--bare drops OAuth/keychain auth');
  assert.equal(argv[argv.indexOf('--append-system-prompt-file') + 1], '/x/CLAUDE.md');
  assert.equal(argv[argv.indexOf('--settings') + 1], '/x/settings.json');
  assert.ok(argv.every((a) => !/\{[A-Z_]+\}/.test(a)), 'every placeholder filled');
  assert.ok(!argv.includes('-p'), 'print mode is the probe\'s only, never in the pinned argv');
  assert.equal(A.LAUNCH.allow.plugins, undefined, 'plugins are recorded, not allow-listed');
  assert.equal(argv[argv.indexOf('--tools') + 1], '');
  assert.ok(argv.includes('--strict-mcp-config'));
  assert.equal(argv[argv.indexOf('--setting-sources') + 1], '');
  const settings = JSON.parse(fs.readFileSync(path.join(A.PKG_DIR, 'settings.json'), 'utf8'));
  for (const t of ['Bash', 'Edit', 'Write', 'WebFetch']) assert.ok(settings.permissions.deny.includes(t), t);
  assert.equal(settings.disableAllHooks, true);
});

// R-8 through the real entry: start -> prepare on the target runs the probe and refuses on its init event.
for (const [name, init, reason] of [
  ['extra tool', { ...INIT_OK, tools: [...INIT_OK.tools, 'Bash'] }, 'tools'],
  ['inherited hook', { ...INIT_OK, hooks: ['Stop'] }, 'hooks'],
  ['a hook event in the probe', { ...INIT_OK, hook_events: ['SessionStart:startup'] }, 'hooks'],
  ['real init shape + Bash', { ...REAL.init, tools: [...REAL.init.tools, 'Bash'] }, 'tools'],
  ['real init shape + extra MCP server', { ...REAL.init, mcp_servers: [...REAL.init.mcp_servers, { name: 'extra', status: 'connected' }] }, 'mcp_servers'],
  ['real init shape + hook event', { ...REAL.init, hook_events: ['SessionStart:startup'] }, 'hooks'],
  ['missing MCP config', { ...INIT_OK, mcp_servers: [] }, 'mcp_servers'],
  ['MCP failed to start', { ...INIT_OK, mcp_servers: [{ name: 'hmx-assist', status: 'failed' }] }, 'mcp_servers'],
  ['unsupported claude version', { ...INIT_OK, claude_code_version: '9.0.0' }, 'claude_version'],
  ['no init event', null, 'no_init'],
]) {
  test(`start fails closed on ${name}: 500 assistant_config_rejected, nothing launched, key revoked`, async () => {
    const m = mk({ init });
    const r = await m.a.start({ machine: 'm1', account: 'acc1' });
    assert.deepEqual([r.status, r.body.error, r.body.reason], [500, 'assistant_config_rejected', reason]);
    assert.equal(m.calls.launch.length, 0);
    assert.equal(m.calls.probe.length, 1);
    assert.ok(!fs.existsSync(m.hostOf('m1').keyFile));
  });
}

test('real init shape (6 built-in plugins, exact tools/MCP, no hook) passes; plugin names are returned', () => {
  assert.deepEqual(A.checkEffectiveConfig(REAL.init), { ok: true, plugins: REAL_PLUGINS });
  assert.deepEqual(A.checkEffectiveConfig({ ...REAL.init, hook_events: [] }), { ok: true, plugins: REAL_PLUGINS });
  assert.deepEqual(A.checkEffectiveConfig({ ...REAL.init, plugins: REAL_PLUGINS }), { ok: true, plugins: REAL_PLUGINS }, 'plugins as bare names');
});

test('start with the real init shape: 200, plugins recorded on the start record and on GET status', async () => {
  const m = autoReady({ init: REAL.init });
  const r = await m.a.start({ machine: 'm1', account: 'acc1' });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.plugins, REAL_PLUGINS);
  assert.equal(m.calls.launch.length, 1);
  assert.ok(m.calls.launch[0].command.startsWith(`${A.LAUNCH_ENV_PREFIX}${A.launcherPath()} acc1 -- --tools`));
  assert.ok(m.calls.launch[0].command.includes(`--append-system-prompt-file ${path.join(A.PKG_DIR, 'CLAUDE.md')}`));
  assert.ok(fs.existsSync(path.join(A.PKG_DIR, 'CLAUDE.md')));
  assert.ok(!fs.existsSync(path.join(m.hostOf('m1').dir, 'CLAUDE.md')), 'no cwd copy: one source, no double load');
  assert.deepEqual(JSON.parse(fs.readFileSync(m.a.selFile, 'utf8')).plugins, REAL_PLUGINS);
  assert.deepEqual((await m.a.status()).body.plugins, REAL_PLUGINS);
  assert.deepEqual((await m.a.stop()).body.plugins, [], 'stop clears the record');
});

test('the probe runs with the probe flag in its MCP env; the launch config has no probe flag', async () => {
  let probeEnv = null;
  // read the probe env from inside the probe
  const m2 = autoReady({ init: undefined });
  const h2 = m2.hostOf('m1');
  m2.calls.probe.push = function (x) { probeEnv = JSON.parse(fs.readFileSync(h2.mcpFile, 'utf8')).mcpServers['hmx-assist'].env; return Array.prototype.push.call(this, x); };
  assert.equal((await m2.a.start({ machine: 'm1', account: 'acc1' })).status, 200);
  assert.equal(probeEnv.HMX_ASSIST_PROBE, '1');
  assert.equal(JSON.parse(fs.readFileSync(h2.mcpFile, 'utf8')).mcpServers['hmx-assist'].env.HMX_ASSIST_PROBE, undefined);
});

test('probeInitWith returns the first system/init line of the real child, print mode added', async () => {
  const d = tmp();
  const bin = path.join(d, 'claude');
  const argsFile = path.join(d, 'args');
  fs.writeFileSync(bin, `#!/bin/sh\necho "$@" > '${argsFile}'\necho '{"type":"other"}'\necho '${JSON.stringify(INIT_OK)}'\nsleep 5\n`, { mode: 0o755 });
  const init = await A.probeInitWith(spawn)({ argv: [bin, '--tools', ''], cwd: d, timeoutMs: 3000 });
  assert.deepEqual(init, { ...INIT_OK, hook_events: [] });
  assert.match(fs.readFileSync(argsFile, 'utf8'), /-p --output-format stream-json --verbose --include-hook-events/);
});

test('probeInitWith reports hook events printed before init (real order); the check refuses it', async () => {
  const d = tmp();
  const bin = path.join(d, 'claude');
  fs.writeFileSync(bin, `#!/bin/sh\necho '${JSON.stringify(REAL.hookEvent)}'\necho '${JSON.stringify(REAL.init)}'\nsleep 5\n`, { mode: 0o755 });
  const init = await A.probeInitWith(spawn)({ argv: [bin], cwd: d, timeoutMs: 3000 });
  assert.deepEqual(init.hook_events, ['SessionStart:startup']);
  assert.deepEqual(A.checkEffectiveConfig(init), { ok: false, reason: 'hooks' });
});

for (const [name, body, accounts, want] of [
  ['no account in the request', { machine: 'm1' }, null, [400, 'assistant_needs_account']],
  ["'terminal' (no launcher)", { machine: 'm1', account: 'terminal' }, null, [400, 'assistant_needs_account']],
  ['a bad account name', { machine: 'm1', account: 'Bad Name' }, null, [400, 'bad_account']],
  ['an account this Mac does not have', { machine: 'm1', account: 'zz' }, null, [409, 'assistant_needs_account']],
  ['a locked Keychain', { machine: 'm1', account: 'acc1' }, { keychainStatus: async () => 'locked', exists: async () => true }, [409, 'keychain_locked']],
]) {
  test(`start refuses ${name}: ${want[1]}, no key minted, no probe, nothing launched`, async () => {
    const m = mk(accounts ? { accounts } : {});
    const r = await m.a.start(body);
    assert.deepEqual([r.status, r.body.error], want);
    assert.equal(m.calls.probe.length, 0);
    assert.equal(m.calls.launch.length, 0);
    if (m.calls.target.length) assert.ok(!fs.existsSync(m.hostOf('m1').keyFile));
  });
}

test("start on 'default' runs the launcher on the Mac's own login without a Keychain check", async () => {
  let checked = 0;
  const m = autoReady({ accounts: { keychainStatus: async () => { checked++; return 'locked'; }, exists: async () => { checked++; return false; } } });
  const r = await m.a.start({ machine: 'm1', account: 'default' });
  assert.deepEqual([r.status, r.body.account, checked], [200, 'default', 0]);
  assert.deepEqual(m.calls.probe[0].argv.slice(0, 3), [A.launcherPath(), 'a', '--']);
});

// Release blocker (packaging): the app ships only what build-runtime.sh copies into Resources/server.
test('packaging: build-runtime.sh ships assistant/ and config/; every assistant file and relative require resolves inside the shipped dirs', () => {
  const repo = path.join(__dirname, '..');
  const sh = fs.readFileSync(path.join(repo, 'scripts', 'bridge-app', 'build-runtime.sh'), 'utf8');
  const cp = sh.split('\n').find((l) => /^cp -R \$SRC\/public /.test(l));
  assert.ok(cp, 'the server copy line');
  const shipped = [...cp.matchAll(/\$SRC\/([a-z-]+)/g)].map((m) => m[1]);
  for (const d of ['public', 'bin', 'lib', 'assistant', 'config']) assert.ok(shipped.includes(d), `build-runtime.sh copies ${d}/`);
  assert.equal(A.PKG_DIR, path.join(repo, 'assistant'), 'PKG_DIR = pkgRoot()/assistant');
  for (const f of ['launch.json', 'settings.json', 'CLAUDE.md', 'hmx-assist.js']) assert.ok(fs.existsSync(path.join(A.PKG_DIR, f)), f);
  // hmx-assist.js runs from disk as its own script: each relative require must land in a shipped dir
  for (const f of fs.readdirSync(A.PKG_DIR).filter((x) => x.endsWith('.js'))) {
    for (const m of fs.readFileSync(path.join(A.PKG_DIR, f), 'utf8').matchAll(/require\('(\.{1,2}\/[^']+)'\)/g)) {
      const top = path.relative(repo, path.resolve(A.PKG_DIR, m[1])).split(path.sep)[0];
      assert.ok(shipped.includes(top), `${f} requires ${m[1]} (${top}/ must ship)`);
    }
  }
  // the server agent gets the bundled launcher wrapper dir, like the bridge (lib/assistant.js launcherPath)
  const rt = fs.readFileSync(path.join(repo, 'scripts', 'bridge-app', 'hyprmux-runtime.js'), 'utf8');
  assert.match(rt, /\n  if \(!process\.env\.HYPERMUX_BIN_DIR\) process\.env\.HYPERMUX_BIN_DIR = /);
});

test('the MCP config runs hmx-assist in bun-CLI mode (BUN_BE_BUN=1: the compiled runtime runs script files only so)', async () => {
  const m = autoReady();
  assert.equal((await m.a.start({ machine: 'm1', account: 'acc1' })).status, 200);
  const cfg = JSON.parse(fs.readFileSync(m.hostOf('m1').mcpFile, 'utf8')).mcpServers['hmx-assist'];
  assert.equal(cfg.env.BUN_BE_BUN, '1');
  assert.deepEqual(cfg.args, [path.join(A.PKG_DIR, 'hmx-assist.js')]);
});

test('start refuses in open mode with 409 assistant_needs_auth', async () => {
  const m = mk({ deps: { serverToken: () => '' } });
  const r = await m.a.start({ machine: 'm1', account: 'acc1' });
  assert.deepEqual([r.status, r.body.error], [409, 'assistant_needs_auth']);
  assert.equal(m.calls.target.length, 0);
});

test('concurrent starts return the same sessionId and launch one workspace; key file 0600 on the target; no SERVER_TOKEN anywhere', async () => {
  const m = autoReady();
  const [r1, r2] = await Promise.all([m.a.start({ machine: 'm1', account: 'acc1' }), m.a.start({ machine: 'm1', account: 'acc1' })]);
  assert.equal(r1.status, 200);
  assert.equal(r1.body.sessionId, 'm1:S1');
  assert.equal(r2.body.sessionId, r1.body.sessionId);
  assert.equal(r2.body.epoch, r1.body.epoch);
  assert.equal(m.calls.launch.length, 1);
  const h = m.hostOf('m1');
  assert.equal(fs.statSync(h.keyFile).mode & 0o777, 0o600);
  assert.ok(!m.calls.launch[0].command.includes('tok'));
  for (const dir of [h.dir, m.a.dir]) for (const f of fs.readdirSync(dir)) assert.ok(!fs.readFileSync(path.join(dir, f), 'utf8').includes('"tok"'), f);
  assert.ok(!fs.existsSync(path.join(m.a.dir, 'key')), 'the selecting server never holds a key');
  const mcp = JSON.parse(fs.readFileSync(h.mcpFile, 'utf8'));
  assert.deepEqual(Object.keys(mcp.mcpServers), ['hmx-assist']);
  assert.ok(!('SERVER_TOKEN' in mcp.mcpServers['hmx-assist'].env));
  // the literal sequence the target saw
  assert.deepEqual(m.calls.target.map((c) => c.body.op), ['prepare', 'wait', 'status']);
});

test('startup timeout -> 504 assistant_not_ready, workspace closed, key revoked, lock released', async () => {
  let waitedMs = null;
  const m = mk({ setTimer: (fn, ms) => { waitedMs = ms; return setTimeout(fn, 5); } });
  let r0 = null;
  m.calls.launch.push = function (x) { r0 = readKeyFile(m.hostOf('m1')); return Array.prototype.push.call(this, x); };
  const r = await m.a.start({ machine: 'm1', account: 'acc1' });
  assert.deepEqual([r.status, r.body.error], [504, 'assistant_not_ready']);
  assert.ok(waitedMs > 0 && waitedMs <= A.LIMITS.readyMs);
  assert.equal(m.calls.close.length, 1);
  assert.equal(credOf(m.hostOf('m1'), r0.key), null);
  assert.ok(!fs.existsSync(path.join(m.a.dir, 'lock')));
  assert.ok(!fs.existsSync(m.hostOf('m1').keyFile));
});

test('Mac change bumps epoch; the old Mac retires its key; offline old Mac keeps pendingRevoke, applied on reconnect, its API then refuses', async () => {
  const m = autoReady();
  const r1 = await m.a.start({ machine: 'm1', account: 'acc1' });
  const h1 = m.hostOf('m1');
  const k1 = readKeyFile(h1);
  m.offline.add('m1');
  const r2 = await m.a.start({ machine: 'm2', account: 'acc1' });
  assert.equal(r2.status, 200);
  assert.equal(r2.body.epoch, r1.body.epoch + 1);
  assert.ok(JSON.parse(fs.readFileSync(m.a.selFile, 'utf8')).pendingRevoke);
  m.offline.delete('m1');
  await m.a.status();   // m1 reachable again: the held revoke is applied
  assert.equal(JSON.parse(fs.readFileSync(m.a.selFile, 'utf8')).pendingRevoke, null);
  assert.equal(credOf(h1, k1.key), null);
  assert.equal(h1.pairing.renewAssistant(k1.keyId, k1.epoch, A.LIMITS.keyTtlMs), false);
});

test('online Mac change revokes the old key at once (other epoch refused by the old Mac)', async () => {
  const m = autoReady();
  await m.a.start({ machine: 'm1', account: 'acc1' });
  const h1 = m.hostOf('m1');
  const k1 = readKeyFile(h1);
  await m.a.start({ machine: 'm2', account: 'acc1' });
  assert.equal(credOf(h1, k1.key), null);
  assert.equal(JSON.parse(fs.readFileSync(m.a.selFile, 'utf8')).pendingRevoke, null);
});

test('key expires at TTL when nothing renews it; renewal only for the current epoch', async () => {
  const m = autoReady();
  await m.a.start({ machine: 'm1', account: 'acc1' });
  const h = m.hostOf('m1');
  const k = readKeyFile(h);
  assert.ok(credOf(h, k.key));
  assert.equal(h.pairing.renewAssistant(k.keyId, k.epoch + 1, A.LIMITS.keyTtlMs), false);
  m.tick(A.LIMITS.keyTtlMs + 1);
  assert.equal(credOf(h, k.key), null);
});

test('readiness: process gone (no heartbeat) -> not ready, closed, key revoked, sessionId null; healthy start returns as-is', async () => {
  const m = autoReady();
  const r1 = await m.a.start({ machine: 'm1', account: 'acc1' });
  const again = await m.a.start({ machine: 'm1', account: 'acc1' });
  assert.equal(again.body.epoch, r1.body.epoch);
  assert.equal(m.calls.launch.length, 1);
  const h = m.hostOf('m1');
  const k = readKeyFile(h);
  m.tick(A.LIMITS.heartbeatMs * 2 + 1);
  const s = await m.a.status();
  assert.equal(s.body.sessionId, null);
  assert.equal(m.calls.close.length, 1);
  assert.equal(credOf(h, k.key), null);
});

test('an unreachable target leaves the record as it is (unknown, never cleared)', async () => {
  const m = autoReady();
  const r1 = await m.a.start({ machine: 'm1', account: 'acc1' });
  m.offline.add('m1');
  const s = await m.a.status();
  assert.equal(s.body.sessionId, r1.body.sessionId);
});

test('stale-epoch handshake is refused', async () => {
  const m = autoReady();
  await m.a.start({ machine: 'm1', account: 'acc1' });
  const h = m.hostOf('m1');
  const k = readKeyFile(h);
  assert.equal(h.ready(credOf(h, k.key), { epoch: k.epoch - 1, keyId: k.keyId }).status, 409);
});

test('revoking the Assistant key in pairing ends the Assistant session', async () => {
  const m = autoReady();
  await m.a.start({ machine: 'm1', account: 'acc1' });
  const h = m.hostOf('m1');
  const k = readKeyFile(h);
  assert.equal(h.pairing.revoke(k.keyId), true);
  assert.equal(credOf(h, k.key), null);
  const s = await m.a.status();
  assert.equal(s.body.sessionId, null);
  assert.equal(m.calls.close.length, 1);
});

test('an unreadable devices.json on the target refuses start and mints nothing', async () => {
  const d = tmp();
  const file = path.join(d, 'devices.json');
  fs.writeFileSync(file, '{not json');
  const m = mk({ pairingFor: () => createPairing({ file, log: quiet }) });
  const r = await m.a.start({ machine: 'm1', account: 'acc1' });
  assert.deepEqual([r.status, r.body.error], [503, 'assistant_storage_failed']);
  assert.equal(m.calls.probe.length + m.calls.launch.length, 0);
  assert.ok(!fs.existsSync(m.hostOf('m1').keyFile));
  assert.equal(fs.readFileSync(file, 'utf8'), '{not json');
});

test('an Assistant key is never a device credential, never listed, and its revoke keeps the follow token', async () => {
  const m = autoReady();
  await m.a.start({ machine: 'm1', account: 'acc1' });
  const h = m.hostOf('m1');
  const k = readKeyFile(h);
  assert.equal(h.pairing.verifyKey(k.key), null);
  assert.equal(h.pairing.list().length, 0);
  const before = h.pairing.followToken();
  h.pairing.revoke(k.keyId);
  assert.equal(h.pairing.followToken(), before);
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
  await on({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'thread', arguments: { id: 'm1:S1', before: 'c-40' } } });
  srv.close();
  assert.equal(out[1].result.isError, false);
  // the thread route's own query (sessions/routes.js: ?before=&limit= -> {messages, cursor}): paging back keeps every message reachable
  assert.deepEqual(seen.map((s) => `${s.m} ${s.url}`), ['GET /api/sessions', `GET /api/sessions/m1%3AS1/thread?limit=${A.LIMITS.threadPageSize}`, 'POST /api/assistant/ready',
    `GET /api/sessions/m1%3AS1/thread?limit=${A.LIMITS.threadPageSize}&before=c-40`]);
  assert.ok(seen.every((s) => s.auth === `Bearer ${A.KEY_PREFIX}abc`));
  assert.deepEqual(JSON.parse(seen[2].body), { epoch: 3, keyId: 'k1' });
  assert.equal(out[4].error.code, -32602);
});

// ---------- REAL server.js ----------
function fakeClaude(init) {
  const d = tmp();
  fs.writeFileSync(path.join(d, 'claude'), `#!/bin/sh\necho '${JSON.stringify(init)}'\nsleep 5\n`, { mode: 0o755 });
  return d;
}
// The probe runs through the real bin/hypermux-claude; its claude is the fake (HYPERMUX_CLAUDE_BIN, the launcher's seam).
const fakeClaudeEnv = (init) => { const d = fakeClaude(init); return { PATH: `${d}:${process.env.PATH}`, HYPERMUX_CLAUDE_BIN: path.join(d, 'claude') }; };
async function fakeBridgeTcp() {
  const log = [];
  const srv = http.createServer((req, res) => {
    let b = ''; req.on('data', (c) => { b += c; });
    req.on('end', () => {
      log.push({ url: req.url, body: b });
      res.setHeader('content-type', 'application/json');
      if (req.url === '/cmux/new-workspace') return res.end(JSON.stringify({ ok: true, workspace: 'workspace:9', id: 'SURF-9', workspaces: [] }));
      if (req.url === '/cmux/assistant') {   // plays the daemon with the real forwarder (the bridge.js hop has its own test below)
        return A.forwardToServer({ port: fb.serverPort }, A.hostBody(JSON.parse(b)), req.headers['x-bridge-secret'], A.HOST_RELAY_MS)
          .then((r) => { res.statusCode = r.status; res.end(JSON.stringify(r.body)); });
      }
      if (req.url.startsWith('/cmux/sessions')) return res.end(JSON.stringify({ sessions: [] }));
      res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const fb = { log, url: `http://127.0.0.1:${srv.address().port}`, close: () => srv.close(), serverPort: 0 };
  return fb;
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
  const s = await bootServer({ env: { ...fakeClaudeEnv(INIT_OK), PUSH_ENABLED: '0' } });
  try {
    const r = await req(s.base, 'POST', '/api/assistant/start', null, { machine: 'default', account: 'default' });
    assert.deepEqual([r.status, r.body && r.body.error], [409, 'assistant_needs_auth']);
  } finally { await s.stop(); }
});

test('server: an extra tool in the real init event refuses start (500 assistant_config_rejected), nothing launched', async () => {
  const br = await fakeBridgeTcp();
  const TOKEN = 'p54-server-token';
  const s = await bootServer({ env: { ...fakeClaudeEnv({ ...INIT_OK, tools: [...INIT_OK.tools, 'Bash'] }), SERVER_TOKEN: TOKEN, CMUX_MACHINE_URL: br.url, CMUX_MACHINE_SECRET: 'p54-secret', PUSH_ENABLED: '0' } });
  br.serverPort = s.port;
  try {
    const r = await req(s.base, 'POST', '/api/assistant/start', TOKEN, { machine: 'default', account: 'default' });
    assert.deepEqual([r.status, r.body && r.body.error, r.body && r.body.reason], [500, 'assistant_config_rejected', 'tools']);
    assert.equal(br.log.filter((l) => l.url === '/cmux/new-workspace').length, 0);
  } finally { await s.stop(); br.close(); }
});

test('server: start requires auth, launches one workspace, read key gets only reads; mutations 403 read_only', async () => {
  const br = await fakeBridgeTcp();
  const TOKEN = 'p54-server-token';
  const s = await bootServer({ env: { ...fakeClaudeEnv(INIT_OK), SERVER_TOKEN: TOKEN, CMUX_MACHINE_URL: br.url, CMUX_MACHINE_SECRET: 'p54-secret', PUSH_ENABLED: '0' } });
  br.serverPort = s.port;
  try {
    assert.equal((await req(s.base, 'POST', '/api/assistant/start', null, { machine: 'default', account: 'default' })).status, 401);
    // the host route is the daemon's only: a client credential does not open it
    assert.equal((await req(s.base, 'POST', '/api/assistant/host', TOKEN, { op: 'prepare', epoch: 1 })).status, 403);
    const keyFile = path.join(s.cwd, '.hyprmux', 'assistant', 'key');
    // play hmx-assist: handshake once the workspace was launched
    const hs = (async () => {
      for (let i = 0; i < 400 && !br.log.some((l) => l.url === '/cmux/new-workspace'); i++) await new Promise((r) => setTimeout(r, 25));
      const k = JSON.parse(fs.readFileSync(keyFile, 'utf8'));
      for (let i = 0; i < 40; i++) {
        const r = await req(s.base, 'POST', '/api/assistant/ready', k.key, { epoch: k.epoch, keyId: k.keyId });
        if (r.status === 200) return k;
        await new Promise((x) => setTimeout(x, 25));
      }
      return k;
    })();
    const [r1, r2] = await Promise.all([req(s.base, 'POST', '/api/assistant/start', TOKEN, { machine: 'default', account: 'default' }), req(s.base, 'POST', '/api/assistant/start', TOKEN, { machine: 'default', account: 'default' })]);
    const k = await hs;
    assert.equal(r1.status, 200, JSON.stringify(r1.body));
    assert.equal(r1.body.sessionId, 'default:SURF-9');
    assert.equal(r2.body.sessionId, r1.body.sessionId);
    assert.equal(br.log.filter((l) => l.url === '/cmux/new-workspace').length, 1);
    const launched = JSON.parse(br.log.find((l) => l.url === '/cmux/new-workspace').body);
    assert.ok(!launched.command.includes(TOKEN));
    assert.ok(launched.command.startsWith(`${A.LAUNCH_ENV_PREFIX}${A.launcherPath()} a -- --tools`));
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

test('bridge.js hop: POST /cmux/assistant forwards the literal host op + its BRIDGE_SECRET to its own loopback server', async () => {
  const seen = [];
  const srv = http.createServer((q, res) => {
    let b = ''; q.on('data', (c) => { b += c; });
    q.on('end', () => { seen.push({ url: q.url, secret: q.headers['x-bridge-secret'], body: JSON.parse(b) }); res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ alive: true })); });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const fake = writeFakeCmux(tmp());
  const b = await bootBridge({ env: { CMUX_BIN: fake.file, BRIDGE_SECRET: 'p54-bridge-secret', PORT: String(srv.address().port) } });
  try {
    const lit = { op: 'status', epoch: 4, keyId: 'k9' };   // what lib/assistant.js createAssistant sends
    const r = await new Promise((resolve, reject) => {
      const data = Buffer.from(JSON.stringify(lit));
      const u = new URL(b.base + '/cmux/assistant');
      const q = http.request({ method: 'POST', hostname: u.hostname, port: u.port, path: u.pathname, headers: { 'x-bridge-secret': 'p54-bridge-secret', 'content-type': 'application/json', 'content-length': data.length } }, (res) => {
        let s = ''; res.on('data', (c) => { s += c; }); res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(s) }));
      });
      q.on('error', reject); q.end(data);
    });
    assert.deepEqual(r, { status: 200, body: { alive: true } });
    assert.deepEqual(seen, [{ url: '/api/assistant/host', secret: 'p54-bridge-secret', body: lit }]);
  } finally { await b.stop(); srv.close(); }
});
