'use strict';
// p58 (specs § 13.18-A/L): an unsupported macOS is a clear readiness reason that names its major, so the app and the
// health row can say "not available on macOS 27 yet". The gate-1 candidate ships supportedMacOS [27] (runbook § 1.3);
// a major outside the list is never ready by guess. Fakes only; example values.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { unlockCapability, unlockReadiness, macOsMajor } = require('../lib/unlock-run');
const { unlockCheck } = require('../lib/health');
const { LIMITS } = require('../config/limits');

const keyDir = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p58os-'));
  fs.writeFileSync(path.join(dir, 'unlock-key.pub.json'), JSON.stringify({ v: 1, keyId: '0123456789abcdef', publicKey: Buffer.alloc(32).toString('base64') }));
  return dir;
};

test('HMX-216 gate-1 candidate: supportedMacOS is [27] only: macOS 27 is ready, 15 and 26 stay off', () => {
  assert.deepEqual(LIMITS.unlock.supportedMacOS, [27]);
  const dir = keyDir();
  for (const rel of ['25.5.0', '24.6.0', '26.0.0']) {
    const c = unlockCapability({ stateDir: dir, darwinRelease: rel, helperPresent: true, axTrusted: true });
    assert.equal(c.ready, false, rel); assert.equal(c.reason, 'unsupported_mac_os', rel);
  }
  const c27 = unlockCapability({ stateDir: dir, darwinRelease: '27.3.0', helperPresent: true, axTrusted: true });
  assert.equal(c27.ready, true); assert.equal('macOS' in c27, false);
});

test('macOS 27 (Darwin 27) reads unsupported_mac_os with macOS: 27; 26 and 15 stay ready', () => {
  assert.equal(macOsMajor('27.3.0'), 27);   // macOS 27.3 reports Darwin 27.3.0 (u1-results-27.md)
  assert.equal(macOsMajor('26.0.0'), null);   // no release reports Darwin 26: fail closed
  assert.equal(macOsMajor('25.5.0'), 26); assert.equal(macOsMajor('24.6.0'), 15);
  const dir = keyDir();
  const PROVEN = { supportedMacOS: [15, 26] };   // the U1-proven majors, passed in while the shipped list is empty (U11)
  const c27 = unlockCapability({ stateDir: dir, darwinRelease: '27.3.0', helperPresent: true, axTrusted: true, limits: PROVEN });
  assert.deepEqual(c27, { v: 1, ready: false, reason: 'unsupported_mac_os', macOS: 27, macSwitch: 'unset', keyId: '0123456789abcdef' });
  for (const rel of ['25.5.0', '24.6.0']) {
    const c = unlockCapability({ stateDir: dir, darwinRelease: rel, helperPresent: true, axTrusted: true, limits: PROVEN });
    assert.equal(c.ready, true, rel); assert.equal('macOS' in c, false, rel);
  }
  // unknown release: still unsupported, no made-up major
  const cx = unlockCapability({ stateDir: dir, darwinRelease: '', helperPresent: true, axTrusted: true, limits: PROVEN });
  assert.equal(cx.reason, 'unsupported_mac_os'); assert.equal('macOS' in cx, false);
  // other not-ready reasons never carry a version
  const ax = unlockCapability({ stateDir: dir, darwinRelease: '25.5.0', helperPresent: true, axTrusted: false, limits: PROVEN });
  assert.equal(ax.reason, 'route_permission_missing'); assert.equal('macOS' in ax, false);
});

test('unlockReadiness (/cmux/screen/unlock/ready) passes macOS through only with unsupported_mac_os', () => {
  assert.deepEqual(unlockReadiness({ ready: false, reason: 'unsupported_mac_os', macOS: 27 }), { ready: false, reason: 'unsupported_mac_os', macOS: 27 });
  assert.deepEqual(unlockReadiness({ ready: false, reason: 'unsupported_mac_os' }), { ready: false, reason: 'unsupported_mac_os' });
  assert.deepEqual(unlockReadiness({ ready: false, reason: 'unsupported_mac_os', macOS: '27' }), { ready: false, reason: 'unsupported_mac_os' });
  assert.deepEqual(unlockReadiness({ ready: false, reason: 'helper_unavailable', macOS: 27 }), { ready: false, reason: 'helper_unavailable' });
  assert.deepEqual(unlockReadiness({ ready: true, macOS: 27 }), { ready: true });
  assert.deepEqual(unlockReadiness(null), { ready: false, reason: 'helper_unavailable' });
});

test('health row names the version: "not available on macOS 27 yet"; no version = "this macOS version"', async () => {
  const c = await unlockCheck({ unlock: async () => ({ ready: false, reason: 'unsupported_mac_os', macOS: 27, macSwitch: 'unset', enrolled: 0 }) });
  assert.equal(c.state, 'ok'); assert.equal(c.value, 'unsupported');
  assert.equal(c.reason, 'Unlock from iPad is not available on macOS 27 yet');
  const n = await unlockCheck({ unlock: async () => ({ ready: false, reason: 'unsupported_mac_os', macSwitch: 'unset', enrolled: 0 }) });
  assert.equal(n.reason, 'Unlock from iPad is not available on this macOS version yet');
});
