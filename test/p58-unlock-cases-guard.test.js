'use strict';
// p58 U9 guard (specs § 13.18-M: "U9 is accepted only when every id has a test named with the id"). Every Bridge-surface
// id below must have at least one test named with it in the Node case files; every helper-surface id also one in
// UnlockCasesTests.swift (func testFnn_...). Delete a test or add a surface here without its test and this fails.
// Not listed on purpose (app only, or out of scope): F01 F02 F13 F19 F22 (iPad), F11 (FileVault pre-boot, out of scope,
// documented), F32 (removed U6e). F26 is listed: its Bridge part is a test; control_lost itself is the app's code.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const BRIDGE_IDS = ['F03', 'F04', 'F05', 'F06', 'F07', 'F08', 'F09', 'F10', 'F12', 'F14', 'F15', 'F16', 'F17', 'F18', 'F20',
  'F21', 'F23', 'F24', 'F25', 'F26', 'F27', 'F28', 'F29', 'F30', 'F31', 'F33', 'F34', 'F35'];
const HELPER_IDS = ['F03', 'F04', 'F05', 'F07', 'F12', 'F15', 'F16', 'F17', 'F20', 'F23', 'F28', 'F34'];
const APP_ONLY = ['F01', 'F02', 'F13', 'F19', 'F22'];

const dir = __dirname;
const nodeFiles = fs.readdirSync(dir).filter((f) => /^p58-unlock-cases-(run|setup|ws)\.test\.js$/.test(f));
const named = new Set();
for (const f of nodeFiles) for (const m of fs.readFileSync(path.join(dir, f), 'utf8').matchAll(/^test\('(F\d\d)\b/gm)) named.add(m[1]);
const swift = fs.readFileSync(path.join(dir, '..', 'native', 'hyprmux-bridge', 'Tests', 'ScreenStreamCoreTests', 'UnlockCasesTests.swift'), 'utf8');
const swiftNamed = new Set([...swift.matchAll(/func test(F\d\d)_/g)].map((m) => m[1]));

test('guard: the three Node case files exist', () => assert.equal(nodeFiles.length, 3));
test('guard: every Bridge-surface id has a Node test named with it', () => {
  const missing = BRIDGE_IDS.filter((id) => !named.has(id));
  assert.deepEqual(missing, [], 'missing Node tests: ' + missing.join(' '));
});
test('guard: every helper-surface id has a Swift test named testFnn_', () => {
  const missing = HELPER_IDS.filter((id) => !swiftNamed.has(id));
  assert.deepEqual(missing, [], 'missing Swift tests: ' + missing.join(' '));
});
test('guard: the id lists cover cases.md (every id F01..F35 is Bridge, app-only, out of scope or removed)', () => {
  const other = new Set([...APP_ONLY, 'F11', 'F32']);
  for (let i = 1; i <= 35; i++) {
    const id = 'F' + String(i).padStart(2, '0');
    assert.ok(BRIDGE_IDS.includes(id) || other.has(id), id + ' is in no list');
  }
  assert.ok(HELPER_IDS.every((id) => BRIDGE_IDS.includes(id)));
  assert.ok(![...named].some((id) => other.has(id)), 'an app-only or removed id has a Bridge test');
});
