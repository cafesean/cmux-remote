'use strict';
// p57 H1: lib/health.js checks (fakes) + GET /cmux/health on a REAL bridge.js child (x-bridge-secret gate)
// + GET /api/health relayed by a REAL server.js child (device/token auth). Example values only.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHealth, receiverPathOf } = require('../lib/health');
const { bootBridge } = require('./helpers/bridge-child');
const { bootServer } = require('./helpers/server-boot');
const { call } = require('./helpers/unix-call');

const RECV = '/opt/example/hook-receiver.js';
const hookGroup = (cmd) => [{ hooks: [{ type: 'command', command: cmd, timeout: 5 }] }];
const goodSettings = () => JSON.stringify({ hooks: {
  Notification: hookGroup(`/usr/local/bin/node ${RECV}`),
  Stop: hookGroup(`/usr/local/bin/node "${RECV}"`),
  UserPromptSubmit: hookGroup(`/usr/local/bin/node '${RECV}'`),
} });
function fakeDeps(over) {
  return {
    backend: 'cmux',
    cmuxProbe: async () => ({ ok: true }),
    cmuxVersion: async () => ({ version: '0.64.25', min: '0.64.19', supported: true }),
    statusSource: () => ({ claude: 3, hook: 2, transcript: 1, none: 0, at: 1 }),
    home: '/home/example',
    readFile: async () => goodSettings(),
    exists: (p) => p === RECV,
    bundlePath: '/opt/example/cmux-remote',
    now: () => 1000,
    ...over,
  };
}
const byId = (checks) => Object.fromEntries(checks.map((c) => [c.id, c]));
async function runWith(over) { return byId(await createHealth(fakeDeps(over)).run()); }

test('all ok: every check answers ok with fix null and the shape', async () => {
  const h = createHealth(fakeDeps());
  const checks = await h.run();
  assert.deepEqual(checks.map((c) => c.id), ['cmux', 'cmux-version', 'panes', 'status-source', 'hooks', 'permissions', 'tunnel', 'single-copy']);
  for (const c of checks) {
    assert.equal(c.state, 'ok', c.id);
    assert.equal(c.fix, null, c.id);
    assert.equal(typeof c.reason, 'string');
    assert.equal(c.since, 1000);
    assert.equal(typeof c.skipped, 'boolean', c.id);   // p57 H8
  }
  assert.deepEqual(h.last(), checks);
  assert.equal(h.at(), 1000);
});

test('cmux: unreachable = broken/button, access denied = broken/auto, probe throws = broken', async () => {
  assert.deepEqual([(await runWith({ cmuxProbe: async () => ({ ok: false }) })).cmux.state, (await runWith({ cmuxProbe: async () => ({ ok: false }) })).cmux.fix], ['broken', 'button']);
  const d = (await runWith({ cmuxProbe: async () => ({ ok: false, denied: true }) })).cmux;
  assert.deepEqual([d.state, d.fix], ['broken', 'auto']);
  assert.equal((await runWith({ cmuxProbe: async () => { throw new Error('x'); } })).cmux.state, 'broken');
});

test('cmux-version: too old and unreadable = warn/steps', async () => {
  const old = (await runWith({ cmuxVersion: async () => ({ version: '0.62.1', min: '0.64.19', supported: false }) }))['cmux-version'];
  assert.deepEqual([old.state, old.fix], ['warn', 'steps']);
  assert.match(old.reason, /0\.62\.1.*0\.64\.19/);
  const unk = (await runWith({ cmuxVersion: async () => ({ version: null, min: '0.64.19', supported: null }) }))['cmux-version'];
  assert.deepEqual([unk.state, unk.fix], ['warn', 'steps']);
});

test('tmux backend: cmux checks are not run', async () => {
  let probed = 0;
  const r = await runWith({ backend: 'tmux', cmuxProbe: async () => { probed++; return { ok: false }; } });
  assert.equal(probed, 0);
  assert.equal(r.cmux.state, 'ok');
  assert.equal(r['cmux-version'].state, 'ok');
});

test('status-source: rows with neither hook events nor turn record = warn; no build yet = ok', async () => {
  const w = (await runWith({ statusSource: () => ({ claude: 4, hook: 1, transcript: 1, none: 2, at: 1 }) }))['status-source'];
  assert.equal(w.state, 'warn');
  assert.match(w.reason, /^2 of 4 /);
  assert.equal((await runWith({ statusSource: () => null }))['status-source'].state, 'ok');
  assert.equal((await runWith({ statusSource: () => { throw new Error('x'); } }))['status-source'].state, 'ok');
});

test('hooks: missing event, missing receiver file, no settings file, unreadable, bad JSON', async () => {
  const noStop = JSON.stringify({ hooks: { Notification: hookGroup(`node ${RECV}`), UserPromptSubmit: hookGroup(`node ${RECV}`) } });
  const a = (await runWith({ readFile: async () => noStop })).hooks;
  assert.deepEqual([a.state, a.fix], ['warn', 'button']);
  assert.match(a.reason, /Stop/);
  assert.doesNotMatch(a.reason, /\//, 'no path in the reason');
  const gone = (await runWith({ exists: () => false })).hooks;
  assert.equal(gone.state, 'warn');
  const relative = JSON.stringify({ hooks: { Notification: hookGroup('node hook-receiver.js'), Stop: hookGroup('node hook-receiver.js'), UserPromptSubmit: hookGroup('node hook-receiver.js') } });
  assert.equal((await runWith({ readFile: async () => relative, exists: () => true })).hooks.state, 'warn');
  const enoent = (await runWith({ readFile: async () => { const e = new Error('x'); e.code = 'ENOENT'; throw e; } })).hooks;
  assert.deepEqual([enoent.state, enoent.fix], ['warn', 'button']);
  const eacces = (await runWith({ readFile: async () => { const e = new Error('x'); e.code = 'EACCES'; throw e; } })).hooks;
  assert.deepEqual([eacces.state, eacces.reason], ['warn', 'unreadable']);
  const bad = (await runWith({ readFile: async () => '{not json' })).hooks;
  assert.deepEqual([bad.state, bad.reason], ['warn', 'unreadable']);
  const nullJson = (await runWith({ readFile: async () => 'null' })).hooks;
  assert.equal(nullJson.state, 'warn');
});

test('receiverPathOf: bare, double and single quoted', () => {
  assert.equal(receiverPathOf(`node ${RECV}`), RECV);
  assert.equal(receiverPathOf('node "/opt/a b/hook-receiver.js" --x'), '/opt/a b/hook-receiver.js');
  assert.equal(receiverPathOf("node '/opt/c/hook-receiver.js'"), '/opt/c/hook-receiver.js');
  assert.equal(receiverPathOf('node other.js'), null);
});

// p57 H8: a dev run is skipped; without an agent path reader the own bundle path decides (broken, steps without reconcile).
test('single-copy: dev run skipped; own bundle in Applications ok, elsewhere broken', async () => {
  const dev = (await runWith({}))['single-copy'];
  assert.deepEqual([dev.reason, dev.skipped, dev.state], ['dev run', true, 'ok']);
  assert.equal((await runWith({ bundlePath: '/Applications/HyprMux Bridge.app/Contents/Resources/app' }))['single-copy'].state, 'ok');
  const w = (await runWith({ bundlePath: '/tmp/example/HyprMux Bridge.app/Contents/Resources/app' }))['single-copy'];
  assert.deepEqual([w.state, w.fix], ['broken', 'steps']);
});

test('since holds while the state holds and moves when it changes; run() is single-flight', async () => {
  let t = 1000; let ok = true; let probes = 0;
  const h = createHealth(fakeDeps({ now: () => t, cmuxProbe: async () => { probes++; return { ok }; } }));
  await h.run();
  t = 2000; await h.run();
  assert.equal(byId(h.last()).cmux.since, 1000);
  ok = false; t = 3000; await h.run();
  assert.equal(byId(h.last()).cmux.since, 3000);
  probes = 0;
  await Promise.all([h.run(), h.run(), h.run()]);
  assert.equal(probes, 1);
});

// ---- routes: real bridge.js (secret gate) and real server.js (token auth) ----
const SECRET = 'p57-h1-secret';   // fake, test-only
const TOKEN = 'p57-h1-token';     // fake, test-only

function fakeCmux(dir) {
  const bin = path.join(dir, 'fake-cmux');
  fs.writeFileSync(bin, `#!/bin/bash
case "$*" in
  *--version*) echo 'cmux 0.64.25 (1) [example]' ;;
  ping) echo 'PONG' ;;
  *tree*) echo '{"windows":[]}' ;;
  *) echo '[]' ;;
esac
`, { mode: 0o755 });
  return bin;
}

test('GET /cmux/health: 200 with checks behind x-bridge-secret, 403 without; /api/health relays with auth, 401 without', async () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'p57h1-')));
  const b = await bootBridge({ cwd: dir, env: { BRIDGE_SECRET: SECRET, CMUX_BIN: fakeCmux(dir), GIT_PANEL_ENABLED: '0', COMPLETIONS_ENABLED: '0' } });
  let server = null;
  try {
    const denied = await call(b.base, 'GET', '/cmux/health', {});
    assert.equal(denied.status, 403);
    const r = await call(b.base, 'GET', '/cmux/health', { headers: { 'x-bridge-secret': SECRET } });
    assert.equal(r.status, 200);
    assert.ok(Array.isArray(r.json.checks));
    const ids = r.json.checks.map((c) => c.id);
    for (const id of ['cmux', 'cmux-version', 'status-source', 'hooks', 'single-copy']) assert.ok(ids.includes(id), id);
    assert.equal(typeof r.json.at, 'number');
    const c = byId(r.json.checks);
    assert.equal(c.cmux.state, 'ok');
    assert.equal(c['cmux-version'].state, 'ok');
    assert.equal(c.hooks.state, 'warn', 'scratch HOME has no Claude settings');
    assert.ok(!JSON.stringify(r.json).includes(dir), 'no path in the answer');

    server = await bootServer({ env: { SERVER_TOKEN: TOKEN,
      CMUX_MACHINES: JSON.stringify([{ id: 'a', label: 'A', baseUrl: b.base, secret: SECRET }]) } });
    const no = await call(server.base, 'GET', '/api/health', {});
    assert.equal(no.status, 401);
    const yes = await call(server.base, 'GET', '/api/health', { token: TOKEN });
    assert.equal(yes.status, 200);
    // p57 H4: this server sends the phone alerts, so its own Mac's answer gains the push row before single-copy.
    const withPush = ids.filter((x) => x !== 'single-copy').concat(['push', 'single-copy']);
    assert.deepEqual(yes.json.checks.map((x) => x.id), withPush);
  } finally {
    if (server) await server.stop();
    await b.stop();
  }
});

// ---- sessions/routes.js statusSource(): counts from the newest list build (no second transcript read) ----
const { createSessionRoutes } = require('../sessions/routes.js');
const { parsePs } = require('../sessions/procs.js');

test('routes.statusSource(): null before a build; a Claude row with a hook event counts as hook', async () => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'p57h1-r-')));
  const transcript = path.join(home, '.claude', 'projects', '-w', 'p57-sid.jsonl');
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  fs.writeFileSync(transcript, JSON.stringify({ type: 'user', sessionId: 'p57-sid', message: { role: 'user', content: 'hi' } }) + '\n');
  const r = createSessionRoutes({
    machineId: 'mini', backend: 'cmux', home, listSnapshotMs: 0,
    loadTree: async () => [{ ref: 'workspace:1', title: 'W', tabs: [{ id: 'surface:t', ref: '%7', title: 'x-w', type: 'terminal', tmuxPane: '%7', tmuxSocket: '/s' }] }],
    procSnapshot: async () => ({ table: parsePs('300 1 -zsh\n301 300 claude\n'),
      sessions: [{ socket: '/s', name: 'x-w', panes: [{ id: '%7', pid: 300, active: true }] }] }),
    readEvents: async () => ({ events: [{ ts: Date.now(), event: 'UserPromptSubmit', tmuxPane: '%7', tmuxSocket: '/s', transcriptPath: transcript, sessionId: 'p57-sid' }], more: false }),
  });
  assert.equal(r.statusSource(), null);
  const list = await new Promise((resolve) => {
    let code = 0;
    r.handle({ method: 'GET', headers: {} }, { writeHead(c) { code = c; }, end: (b) => resolve(code === 200 ? JSON.parse(b) : { code }) }, new URL('http://x/cmux/sessions'));
  });
  assert.equal(list.sessions[0].kind, 'claude');
  const s = r.statusSource();
  assert.deepEqual({ claude: s.claude, hook: s.hook, transcript: s.transcript, none: s.none }, { claude: 1, hook: 1, transcript: 0, none: 0 });
  assert.equal(typeof s.at, 'number');
});
