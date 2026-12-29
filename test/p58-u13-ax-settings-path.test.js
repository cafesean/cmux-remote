'use strict';
// p58 U13 (story_list.json U13, u1-results-27.md Findings item 2): macOS 27 moved the Accessibility grant to
// Privacy & Security > System & App Protection Override ("+" -> Recently Requested -> HyprMux Bridge -> "Override System
// Protections"). Every place the Bridge names that path reads mac-screen settingsPathFor/settingsPathOf, picked by the
// macOS major (unlock-run macOsMajor: Darwin 27.3.0 = macOS 27, 25 = 26, 24 = 15).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { settingsPathFor, settingsPathOf, createMacScreen } = require('../lib/mac-screen');
const { permissionsCheck, unlockCheck } = require('../lib/health');

const OLD_AX = 'System Settings > Privacy & Security > Accessibility';
const DARWIN = { 27: '27.3.0', 26: '25.5.0', 15: '24.6.0' };
// expected Accessibility path per major, written out (not read from the code under test)
const AX_27 = 'System Settings > Privacy & Security > System & App Protection Override > + > Recently Requested > HyprMux Bridge > Override System Protections';
const WANT = { 27: AX_27, 26: OLD_AX, 15: OLD_AX };
const SR = 'System Settings > Privacy & Security > Screen & System Audio Recording';

test('macOS 27: settingsPath.accessibility names System & App Protection Override / Override System Protections', () => {
  for (const p of [settingsPathFor(27), settingsPathOf(DARWIN[27])]) {
    assert.equal(p.accessibility, AX_27);
    assert.equal(p.screen_recording, SR);
  }
});

test('macOS 26 and 15 (and an unknown major): settingsPath.accessibility stays Privacy & Security > Accessibility', () => {
  for (const m of [26, 15]) { assert.equal(settingsPathFor(m).accessibility, OLD_AX); assert.equal(settingsPathOf(DARWIN[m]).accessibility, OLD_AX); }
  assert.equal(settingsPathFor(null).accessibility, OLD_AX);
  assert.equal(settingsPathOf('26.0.0').accessibility, OLD_AX);   // no release reports Darwin 26: macOsMajor null
});

// /cmux/screen/info, with osascript faked (never the real screen, never real input).
function fakeBins() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'u13-'));
  const osa = path.join(dir, 'osascript');
  fs.writeFileSync(osa, '#!' + process.execPath + '\n' + "let s='';process.stdin.on('data',(d)=>{s+=d;});process.stdin.on('end',()=>{" +
    "process.stdout.write(s.includes('canCapture') ? JSON.stringify({ displays: [{ index: 1, x: 0, y: 0, w: 1512, h: 982, scale: 2 }], canCapture: true, canControl: false }) + '\\n' : 'ok\\n');});", { mode: 0o755 });
  return { dir, env: { SCREEN_OSASCRIPT_BIN: osa, SCREEN_IOREG_BIN: '/usr/bin/true', SCREEN_PS_BIN: '/usr/bin/true', SCREEN_SCREENCAPTURE_BIN: '/usr/bin/false' } };
}
test('/cmux/screen/info settingsPath follows the macOS major: 27 new path, 26 and 15 old path', async () => {
  const { dir, env } = fakeBins();
  try {
    for (const [m, want] of Object.entries(WANT)) {
      const s = createMacScreen({ darwinRelease: DARWIN[m], secret: 'example-secret', log: () => {}, env });
      const r = await s.info();
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.equal(r.body.settingsPath.accessibility, want, 'macOS ' + m);
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('health rows name the same path: Remote Desktop permissions and Unlock from iPad', async () => {
  for (const [m, want] of Object.entries(WANT)) {
    const perm = await permissionsCheck({ darwinRelease: DARWIN[m], permissions: async () => ({ view: true, locked: false, accessibility: false, screenRecording: true }) });
    assert.equal(perm.state, 'warn'); assert.ok(perm.reason.endsWith('turn it on in ' + want), perm.reason);
    const u = await unlockCheck({ darwinRelease: DARWIN[m], unlock: async () => ({ ready: false, reason: 'route_permission_missing', macSwitch: 'on', enrolled: 1 }) });
    assert.equal(u.state, 'warn'); assert.ok(u.reason.endsWith('turn it on in ' + want), u.reason);
  }
  const both = await permissionsCheck({ darwinRelease: DARWIN[27], permissions: async () => ({ view: true, locked: false, accessibility: false, screenRecording: false }) });
  assert.ok(both.reason.endsWith('turn them on in ' + SR + ' and ' + AX_27), both.reason);
});
