'use strict';
// p57 H2: lib/hooks-install.js against scratch HOME dirs (never the real ~/.claude) + POST /cmux/health/fix on a
// REAL bridge.js child (x-bridge-secret gate) + POST /api/health/fix relayed by a REAL server.js child.
// Example values only.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { install, commandFor } = require('../lib/hooks-install');
const { createHealth } = require('../lib/health');
const { bootBridge } = require('./helpers/bridge-child');
const { bootServer } = require('./helpers/server-boot');
const { call } = require('./helpers/unix-call');

const EVENTS = ['Notification', 'Stop', 'UserPromptSubmit'];

function scratch(prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  const home = path.join(dir, 'home');
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  // a fake app bundle: Contents/Resources/server/{radar/hook-receiver.js,node-compat/node}
  const root = path.join(dir, 'Example Bridge.app', 'Contents', 'Resources', 'server');
  fs.mkdirSync(path.join(root, 'radar'), { recursive: true });
  fs.mkdirSync(path.join(root, 'node-compat'), { recursive: true });
  fs.writeFileSync(path.join(root, 'radar', 'hook-receiver.js'), '// example\n');
  fs.writeFileSync(path.join(root, 'node-compat', 'node'), '#!/bin/sh\n', { mode: 0o755 });
  const settings = path.join(home, '.claude', 'settings.json');
  const t = { receiver: path.join(root, 'radar', 'hook-receiver.js'), runner: path.join(root, 'node-compat', 'node') };
  return { dir, home, root, settings, cmd: commandFor(t) };
}
const write = (p, obj) => fs.writeFileSync(p, JSON.stringify(obj, null, 2) + '\n', { mode: 0o600 });
const read = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));
const backups = (s) => fs.readdirSync(path.dirname(s.settings)).filter((f) => f.startsWith('settings.json.bak-hyprmux-'));
const cmds = (settings, ev) => (settings.hooks[ev] || []).flatMap((g) => g.hooks.map((h) => h.command));
async function hooksState(s) {
  return (await createHealth({ home: s.home }).run()).find((c) => c.id === 'hooks').state;
}

test('fresh settings (no hooks key): one entry per event, other keys kept, 2-space JSON, backup, health ok', async () => {
  const s = scratch('p57h2-fresh-');
  write(s.settings, { theme: 'dark', env: { EXAMPLE: '1' } });
  assert.equal(await hooksState(s), 'warn');
  const r = await install({ home: s.home, bundleRoot: s.root });
  assert.equal(r.ok, true);
  assert.deepEqual([r.changed, r.added, r.replaced, r.removed, r.backup], [true, EVENTS, [], 0, true]);
  const out = read(s.settings);
  assert.equal(out.theme, 'dark');
  assert.deepEqual(out.env, { EXAMPLE: '1' });
  for (const ev of EVENTS) assert.deepEqual(cmds(out, ev), [s.cmd], ev);
  assert.equal(out.hooks.Notification[0].matcher, '*');
  assert.equal(out.hooks.Stop[0].matcher, undefined);
  assert.equal(out.hooks.Stop[0].hooks[0].timeout, 5);
  const text = fs.readFileSync(s.settings, 'utf8');
  assert.equal(text, JSON.stringify(out, null, 2) + '\n');
  assert.equal(fs.statSync(s.settings).mode & 0o777, 0o600);
  assert.equal(backups(s).length, 1);
  assert.deepEqual(read(path.join(path.dirname(s.settings), backups(s)[0])), { theme: 'dark', env: { EXAMPLE: '1' } });
  assert.ok(!fs.readdirSync(path.dirname(s.settings)).some((f) => f.endsWith('.tmp')), 'no temp file left');
  assert.equal(await hooksState(s), 'ok');
});

test('other hooks kept in place and order; ours appended last', async () => {
  const s = scratch('p57h2-keep-');
  const other = (c) => ({ hooks: [{ type: 'command', command: c }] });
  write(s.settings, { hooks: {
    Notification: [{ matcher: 'permission_prompt', hooks: [{ type: 'command', command: '/opt/example/notify.sh' }] }],
    Stop: [other('afplay /System/Library/Sounds/Glass.aiff'), other('/opt/example/stop.sh')],
    UserPromptSubmit: [other('/opt/example/prompt.sh')],
    PreToolUse: [other('/opt/example/pre.sh')],
  } });
  const before = read(s.settings);
  const r = await install({ home: s.home, bundleRoot: s.root });
  assert.equal(r.ok, true);
  const out = read(s.settings);
  for (const ev of EVENTS) {
    assert.deepEqual(out.hooks[ev].slice(0, before.hooks[ev].length), before.hooks[ev], `${ev} kept`);
    assert.deepEqual(cmds(out, ev).slice(-1), [s.cmd]);
    assert.equal(out.hooks[ev].length, before.hooks[ev].length + 1);
  }
  assert.deepEqual(out.hooks.PreToolUse, before.hooks.PreToolUse);
});

test('stale receiver path replaced in place; extra dead receivers dropped; a live receiver anywhere is left alone', async () => {
  const s = scratch('p57h2-stale-');
  const live = path.join(s.dir, 'live', 'hook-receiver.js');
  fs.mkdirSync(path.dirname(live));
  fs.writeFileSync(live, '// example\n');
  write(s.settings, { hooks: {
    Notification: [{ matcher: '*', hooks: [{ type: 'command', command: '/usr/local/bin/node /gone/example/radar/hook-receiver.js', timeout: 5 }] }],
    Stop: [
      { hooks: [{ type: 'command', command: '/opt/example/stop.sh' }, { type: 'command', command: 'node /gone/a/hook-receiver.js' }] },
      { hooks: [{ type: 'command', command: 'node /gone/b/hook-receiver.js' }] },
    ],
    UserPromptSubmit: [{ hooks: [{ type: 'command', command: `/usr/local/bin/node "${live}"` }] }],
  } });
  const r = await install({ home: s.home, bundleRoot: s.root });
  assert.equal(r.ok, true);
  assert.deepEqual([r.added, r.replaced, r.removed], [[], ['Notification', 'Stop'], 1]);
  const out = read(s.settings);
  assert.deepEqual(out.hooks.Notification, [{ matcher: '*', hooks: [{ type: 'command', command: s.cmd, timeout: 5 }] }]);
  assert.deepEqual(cmds(out, 'Stop'), ['/opt/example/stop.sh', s.cmd]);
  assert.equal(out.hooks.Stop.length, 1, 'group emptied by the dropped dead receiver is removed');
  assert.deepEqual(cmds(out, 'UserPromptSubmit'), [`/usr/local/bin/node "${live}"`], 'live receiver untouched');
  assert.equal(await hooksState(s), 'ok');
});

test('second run is a no-op: no write, no second backup', async () => {
  const s = scratch('p57h2-idem-');
  write(s.settings, {});
  assert.equal((await install({ home: s.home, bundleRoot: s.root, now: () => 1000 })).changed, true);
  const text = fs.readFileSync(s.settings, 'utf8');
  const mtime = fs.statSync(s.settings).mtimeMs;
  const r = await install({ home: s.home, bundleRoot: s.root, now: () => 5000000 });
  assert.deepEqual([r.ok, r.changed, r.backup], [true, false, false]);
  assert.equal(fs.readFileSync(s.settings, 'utf8'), text);
  assert.equal(fs.statSync(s.settings).mtimeMs, mtime);
  assert.equal(backups(s).length, 1);
});

test('unreadable / unparseable / bad hooks shape: refused, file unchanged, no backup', async () => {
  const s = scratch('p57h2-bad-');
  fs.writeFileSync(s.settings, '{ "hooks": { , }', { mode: 0o600 });
  assert.deepEqual(await install({ home: s.home, bundleRoot: s.root }), { ok: false, refused: 'unparseable' });
  assert.equal(fs.readFileSync(s.settings, 'utf8'), '{ "hooks": { , }');

  write(s.settings, { hooks: { Stop: { not: 'an array' } } });
  const shape = fs.readFileSync(s.settings, 'utf8');
  assert.deepEqual(await install({ home: s.home, bundleRoot: s.root }), { ok: false, refused: 'bad_hooks_shape' });
  assert.equal(fs.readFileSync(s.settings, 'utf8'), shape);

  if (process.getuid && process.getuid() !== 0) {
    fs.chmodSync(s.settings, 0o000);
    try {
      assert.deepEqual(await install({ home: s.home, bundleRoot: s.root }), { ok: false, refused: 'unreadable' });
    } finally { fs.chmodSync(s.settings, 0o600); }
    assert.equal(fs.readFileSync(s.settings, 'utf8'), shape);
  }
  assert.equal(backups(s).length, 0);
});

test('no settings file: created when ~/.claude exists, refused when it does not; not bundled = refused', async () => {
  const s = scratch('p57h2-new-');
  const r = await install({ home: s.home, bundleRoot: s.root });
  assert.deepEqual([r.ok, r.added, r.backup], [true, EVENTS, false]);
  assert.equal(fs.statSync(s.settings).mode & 0o777, 0o600);
  fs.rmSync(path.join(s.home, '.claude'), { recursive: true });
  assert.deepEqual(await install({ home: s.home, bundleRoot: s.root }), { ok: false, refused: 'no_claude_dir' });
  assert.deepEqual(await install({ home: s.home, bundleRoot: null }), { ok: false, refused: 'not_bundled' });
  assert.deepEqual(await install({ home: s.home, bundleRoot: path.join(s.dir, 'nope') }), { ok: false, refused: 'receiver_missing' });
});

test('symlinked settings.json keeps its link; the target is rewritten', async () => {
  const s = scratch('p57h2-link-');
  const target = path.join(s.dir, 'dotfiles-settings.json');
  write(target, { theme: 'light' });
  fs.symlinkSync(target, s.settings);
  assert.equal((await install({ home: s.home, bundleRoot: s.root })).ok, true);
  assert.ok(fs.lstatSync(s.settings).isSymbolicLink());
  assert.deepEqual(cmds(read(target), 'Stop'), [s.cmd]);
});

// ---- routes: real bridge.js (secret gate) and real server.js (token auth) ----
const SECRET = 'p57-h2-secret';   // fake, test-only
const TOKEN = 'p57-h2-token';     // fake, test-only

test('POST /cmux/health/fix: 403 without secret, 400 unknown id, 200 installs + answers the ok check; /api/health/fix relays', async () => {
  const s = scratch('p57h2-route-');
  write(s.settings, { theme: 'dark' });
  // bridge HOME = s.home (helper sets HOME to cwd); the test bundle root stands in for the app bundle
  const b = await bootBridge({ cwd: s.home, env: { BRIDGE_SECRET: SECRET, HYPRMUX_TEST_BUNDLE_ROOT: s.root, GIT_PANEL_ENABLED: '0', COMPLETIONS_ENABLED: '0' } });
  let server = null;
  try {
    assert.equal((await call(b.base, 'POST', '/cmux/health/fix', { body: { id: 'hooks' } })).status, 403);
    assert.deepEqual(read(s.settings), { theme: 'dark' }, '403 wrote nothing');
    const bad = await call(b.base, 'POST', '/cmux/health/fix', { headers: { 'x-bridge-secret': SECRET }, body: { id: 'cmux' } });
    assert.equal(bad.status, 400);
    assert.equal(bad.json.error, 'unknown_fix');
    const ok = await call(b.base, 'POST', '/cmux/health/fix', { headers: { 'x-bridge-secret': SECRET }, body: { id: 'hooks' } });
    assert.equal(ok.status, 200, ok.text);
    assert.deepEqual([ok.json.id, ok.json.result.changed, ok.json.result.added], ['hooks', true, EVENTS]);
    assert.equal(ok.json.check.id, 'hooks');
    assert.equal(ok.json.check.state, 'ok');
    assert.ok(!ok.text.includes(s.dir), 'no path in the answer');
    for (const ev of EVENTS) assert.deepEqual(cmds(read(s.settings), ev), [s.cmd]);

    server = await bootServer({ env: { SERVER_TOKEN: TOKEN,
      CMUX_MACHINES: JSON.stringify([{ id: 'a', label: 'A', baseUrl: b.base, secret: SECRET }]) } });
    assert.equal((await call(server.base, 'POST', '/api/health/fix', { body: { machine: 'a', id: 'hooks' } })).status, 401);
    const again = await call(server.base, 'POST', '/api/health/fix', { token: TOKEN, body: { machine: 'a', id: 'hooks' } });
    assert.equal(again.status, 200, again.text);
    assert.deepEqual([again.json.result.changed, again.json.check.state], [false, 'ok']);
    const unk = await call(server.base, 'POST', '/api/health/fix', { token: TOKEN, body: { machine: 'a', id: 'nope' } });
    assert.equal(unk.status, 400);
    assert.equal((await call(server.base, 'POST', '/api/health/fix', { token: TOKEN, body: { machine: 'zz', id: 'hooks' } })).status, 404);
  } finally {
    if (server) await server.stop();
    await b.stop();
  }
});

test('POST /cmux/health/fix on a node (dev) bridge with no bundle: 409 not_bundled, settings untouched', async () => {
  const s = scratch('p57h2-dev-');
  write(s.settings, { theme: 'dark' });
  const b = await bootBridge({ cwd: s.home, env: { BRIDGE_SECRET: SECRET, GIT_PANEL_ENABLED: '0', COMPLETIONS_ENABLED: '0' } });
  try {
    const r = await call(b.base, 'POST', '/cmux/health/fix', { headers: { 'x-bridge-secret': SECRET }, body: { id: 'hooks' } });
    assert.equal(r.status, 409);
    assert.deepEqual([r.json.error, r.json.reason, r.json.check.id], ['fix_refused', 'not_bundled', 'hooks']);
    assert.deepEqual(read(s.settings), { theme: 'dark' });
    assert.equal(backups(s).length, 0);
    // lead ruling (H4 merged): 'tunnel' is accepted and runs health.fix('tunnel'); outside the app bundle there is
    // no tunnel agent to restart, so it answers 409 with the re-run tunnel check (not 400)
    const t = await call(b.base, 'POST', '/cmux/health/fix', { headers: { 'x-bridge-secret': SECRET }, body: { id: 'tunnel' } });
    assert.equal(t.status, 409, t.text);
    assert.deepEqual([t.json.error, t.json.reason, t.json.check.id], ['fix_refused', 'no automatic fix', 'tunnel']);
  } finally { await b.stop(); }
});

test('health.fix(tunnel) success path is what the route answers 200 on; runFresh starts a pass after an in-flight one', async () => {
  let restarts = 0;
  let probes = 0;
  const h = createHealth({ tunnelHost: async () => null, tunnelRestart: async () => { restarts += 1; return true; },
    cmuxProbe: async () => { probes += 1; await new Promise((r) => setTimeout(r, 20)); return { ok: true }; } });
  assert.deepEqual(await h.fix('tunnel'), { ok: true, reason: 'remote access restarted' });
  assert.equal(restarts, 1);
  const first = h.run();
  const fresh = h.runFresh();
  await first; await fresh;
  assert.equal(probes, 2, 'runFresh did not reuse the in-flight pass');
});
