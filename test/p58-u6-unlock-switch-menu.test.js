'use strict';
// p58 U6 "Allow Unlock from iPad" (specs D3): the Bridge menu (BridgeCore/UnlockSwitch.swift) writes unlock-switch.json
// in the folder Node reads it from. This replays the literal bytes the Swift side writes
// (native/hyprmux-bridge/Tests/BridgeCoreTests/UnlockSwitchU6Tests.swift) through Node's own readSwitch, and keeps the
// Swift folder rule equal to server.js unlockStateDirOf().
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { readSwitch, unlockCapability, SWITCH_FILE } = require('../lib/unlock-run');

const SWIFT_ON = '{"enabledBy":"owner","mac":"on","v":1}';
const SWIFT_OFF = '{"mac":"off_by_owner","v":1}';

test('Node reads the menu file as the state the menu shows (on / off_by_owner / absent = unset)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p58u6sw-'));
  assert.strictEqual(SWITCH_FILE, 'unlock-switch.json');
  assert.strictEqual(readSwitch(dir), 'unset');
  fs.writeFileSync(path.join(dir, SWITCH_FILE), SWIFT_ON);
  assert.strictEqual(readSwitch(dir), 'on');
  assert.strictEqual(unlockCapability({ stateDir: dir, darwinRelease: '25.0.0', helperPresent: true, axTrusted: true }).macSwitch, 'on');
  fs.writeFileSync(path.join(dir, SWITCH_FILE), SWIFT_OFF);
  assert.strictEqual(readSwitch(dir), 'off_by_owner');
  assert.strictEqual(unlockCapability({ stateDir: dir, darwinRelease: '25.0.0', helperPresent: true, axTrusted: true }).macSwitch, 'off_by_owner');
});

test('the Swift literals are the ones its test asserts, and its folder rule is server.js unlockStateDirOf()', () => {
  const swiftTest = fs.readFileSync(path.join(__dirname, '..', 'native/hyprmux-bridge/Tests/BridgeCoreTests/UnlockSwitchU6Tests.swift'), 'utf8');
  assert.ok(swiftTest.includes(`#"${SWIFT_ON}"#`));
  assert.ok(swiftTest.includes(`#"${SWIFT_OFF}"#`));
  assert.ok(swiftTest.includes('"/Users/u/.config/cmux-remote/unlock-switch.json"'));
  const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  assert.match(src, /function unlockStateDirOf\(\) \{ return path\.dirname\(require\('\.\/lib\/hm-home'\)\.statePath\('unlock-key\.pub\.json', path\.join\(require\('os'\)\.homedir\(\), '\.config', 'cmux-remote', 'unlock-key\.pub\.json'\)\)\); \}/);
  const swift = fs.readFileSync(path.join(__dirname, '..', 'native/hyprmux-bridge/Sources/BridgeCore/UnlockSwitch.swift'), 'utf8');
  assert.match(swift, /env\["HYPERMUX_HOME"\]/);
  assert.match(swift, /return home \+ "\/\.config\/cmux-remote"/);
  // hm-home: absolute HYPERMUX_HOME wins, relative ignored (the Swift test asserts the same two cases).
  const hm = require('../lib/hm-home');
  assert.strictEqual(path.dirname(hm.statePath('unlock-key.pub.json', '/Users/u/.config/cmux-remote/unlock-key.pub.json', { HYPERMUX_HOME: '/srv/hm' })), '/srv/hm');
  assert.strictEqual(path.dirname(hm.statePath('unlock-key.pub.json', '/Users/u/.config/cmux-remote/unlock-key.pub.json', { HYPERMUX_HOME: 'rel/x' })), '/Users/u/.config/cmux-remote');
});

test('a menu change reaches the running Bridge: server.js watches the unlock folder for this file name', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  assert.match(src, /fs\.watch\(unlockStateDir, \(ev, name\) => \{ if \(name === unlockRunLib\.SWITCH_FILE\) \{ try \{ unlockRun\.switchChanged\(\); \}/);
});
