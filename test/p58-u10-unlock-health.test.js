'use strict';
// p58 U10 Bridge side (implementation § U10, specs § 13.15, § 13.18-L): lib/health.js `unlock` row. ok = readiness
// ready (helper, key, route permission, OS) + an enrolment exists + Mac switch on; `off_by_owner` = "off", not a fault;
// never skipped while the Mac is locked (reads Bridge state only). Fakes only; example values.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { createHealth, unlockCheck } = require('../lib/health');

const row = (u) => unlockCheck({ unlock: async () => u });

test('ready + enrolled + switch on = ok "ready"', async () => {
  const c = await row({ ready: true, macSwitch: 'on', enrolled: 2 });
  assert.equal(c.id, 'unlock'); assert.equal(c.state, 'ok'); assert.equal(c.value, 'ready'); assert.equal(c.skipped, false); assert.equal(c.fix, null);
  assert.match(c.reason, /ready \(2 iPads set up\)/);
});

test('off_by_owner shows off, not a fault (even when not ready or not enrolled)', async () => {
  for (const u of [{ ready: true, macSwitch: 'off_by_owner', enrolled: 1 }, { ready: false, reason: 'helper_unavailable', macSwitch: 'off_by_owner', enrolled: 0 }]) {
    const c = await row(u);
    assert.equal(c.state, 'ok'); assert.equal(c.value, 'off'); assert.equal(c.fix, null); assert.equal(c.skipped, false);
  }
  const rd = await row({ rdOff: true });
  assert.equal(rd.state, 'ok'); assert.equal(rd.value, 'off');
});

test('not ready (§ 13.18-L fixtures): key/helper missing, Accessibility revoked, too old = warn with steps; unsupported macOS = not a fault', async () => {
  for (const [reason, re] of [['helper_unavailable', /helper or its unlock key is missing/], ['route_permission_missing', /Accessibility/],
    ['bridge_too_old', /newer HyprMux Bridge/], ['key_changed', /key changed/], ['something_else', /not ready/]]) {
    const c = await row({ ready: false, reason, macSwitch: 'on', enrolled: 1 });
    assert.equal(c.state, 'warn', reason); assert.equal(c.fix, 'steps'); assert.equal(c.value, 'not_ready'); assert.match(c.reason, re);
  }
  const u = await row({ ready: false, reason: 'unsupported_mac_os', macSwitch: 'unset', enrolled: 0 });
  assert.equal(u.state, 'ok'); assert.equal(u.value, 'unsupported');
});

test('no enrolment = not set up (not a fault); enrolled but switch not on = warn', async () => {
  for (const s of ['unset', 'on']) {
    const c = await row({ ready: true, macSwitch: s, enrolled: 0 });
    assert.equal(c.state, 'ok'); assert.equal(c.value, 'not_set_up');
  }
  const c = await row({ ready: true, macSwitch: 'unset', enrolled: 1 });
  assert.equal(c.state, 'warn'); assert.equal(c.value, 'not_ready');
});

test('unreadable state = warn (never ok); not wired = no row; reasons name no path or secret', async () => {
  const c = await row(null);
  assert.equal(c.state, 'warn'); assert.equal(c.value, 'not_ready');
  assert.equal(await unlockCheck({ unlock: async () => { throw new Error('x'); } }).then((r) => r.state), 'warn');
  assert.equal(await unlockCheck({}), null);
  const r = await row({ ready: true, macSwitch: 'on', enrolled: 1 });
  assert.ok(!/\/|keyId|password/.test(r.reason));
});

test('in the default list, after permissions, NOT skipped while the Mac is locked', async () => {
  const h = createHealth({
    permissions: async () => ({ view: true, locked: true }),
    unlock: async () => ({ ready: true, macSwitch: 'on', enrolled: 1 }),
    now: () => 1,
  });
  const list = await h.run();
  const ids = list.map((c) => c.id);
  assert.ok(ids.indexOf('unlock') === ids.indexOf('permissions') + 1, ids.join(','));
  const perm = list.find((c) => c.id === 'permissions'), u = list.find((c) => c.id === 'unlock');
  assert.equal(perm.skipped, true, 'permissions skips while locked');
  assert.equal(u.skipped, false, 'unlock does not'); assert.equal(u.value, 'ready'); assert.equal(u.since, 1);
});

test('bridge.js wires the unlock row from /cmux/screen/info `unlock` + the enrolment count (GET /cmux/health -> /api/health)', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'bridge.js'), 'utf8');
  const i = src.indexOf("require('./lib/health').createHealth({");
  const block = src.slice(i, src.indexOf('\n});', i));
  assert.match(block, /unlock: async \(\) => \{/);
  assert.match(block, /r\.body\.unlock/);
  assert.match(block, /countEnrolments\(UNLOCK_STATE_DIR\)/);
  assert.ok(!/lockState/.test(block.slice(block.indexOf('unlock: async'))), 'the unlock row never waits on the lock');
});
