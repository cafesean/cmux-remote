'use strict';
// p58 U6d: one result union (specs § 13.18-I + cases.md reasons) in config/unlock-results.json. Every literal result
// code the Bridge and the helper sources can emit is in it; the Node sets are subsets; lib/unlock.js internal errors
// map into it. (The Swift set's equality with the JSON is asserted in UnlockWireTests.swift.)
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { RESULTS, HELPER_RESULTS, SETUP_RESULTS, wireCode } = require('../lib/unlock-run');

const ROOT = path.join(__dirname, '..');
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), 'utf8');
const J = JSON.parse(read('config', 'unlock-results.json'));
const SW = path.join('native', 'hyprmux-bridge', 'Sources');

test('union JSON: unique codes, each with a spec source', () => {
  const codes = J.results.map((r) => r.code);
  assert.equal(new Set(codes).size, codes.length);
  for (const r of J.results) assert.match(r.src, /^(13\.|F\d\d)/, r.code);
  assert.deepEqual([...RESULTS].sort(), [...codes].sort());
});

test('Node sets and internal error mapping stay inside the union', () => {
  for (const c of [...HELPER_RESULTS, ...SETUP_RESULTS]) assert.ok(RESULTS.has(c), c);
  for (const e of ['malformed', 'bad_op', 'expired_or_used', 'mismatch', 'busy', 'helper_unavailable', 'key_changed']) assert.ok(RESULTS.has(wireCode(e)), e);
});

test('every literal result code in the Bridge unlock sources is in the union', () => {
  const run = read('lib', 'unlock-run.js');
  const found = new Set();
  for (const m of run.matchAll(/(?:result|error): '([a-z_]+)'/g)) found.add(m[1]);
  for (const m of run.matchAll(/refuse\(msg, '([a-z_]+)'/g)) found.add(m[1]);
  const ss = read('lib', 'screen-stream.js');
  const sec = ss.slice(ss.indexOf('---- p58 U6 unlock'), ss.indexOf('function stopAll'));
  for (const m of sec.matchAll(/result: '([a-z_]+)'/g)) found.add(m[1]);
  const ws = read('lib', 'screen-ws.js');
  for (const m of ws.slice(ws.indexOf('p58 U6 unlock')).matchAll(/t: 'unlock_result'[^}]*result: '([a-z_]+)'/g)) found.add(m[1]);
  assert.ok(found.size >= 10, 'scan found the codes: ' + found.size);
  for (const c of found) assert.ok(RESULTS.has(c), 'Bridge code outside the union: ' + c);
});

test('every literal result code in the helper sources is in the union', () => {
  // p64: the --pane-fill branch of main.swift has its own union (lib/pane-fill.js RESULTS, test/p64-pane-fill.test.js).
  const cutFill = (s) => { const a = s.indexOf('} else if args == ["--pane-fill"]'), b = s.indexOf('} else if args.contains("--probe")'); return a >= 0 && b > a ? s.slice(0, a) + s.slice(b) : s; };
  const src = ['ScreenStreamCore/UnlockRun.swift', 'ScreenStreamCore/UnlockWire.swift', 'HMScreenStream/main.swift'].map((f) => cutFill(read(SW, f))).join('\n');
  const found = new Set();
  for (const m of src.matchAll(/(?:\.result = |fail\(|refused\()"([a-z_]+)"/g)) found.add(m[1]);
  const code = src.slice(src.indexOf('static func code('), src.indexOf('static func object('));
  for (const m of code.matchAll(/return "([a-z_]+)"/g)) found.add(m[1]);
  for (const m of src.matchAll(/return "(too_short|bad_chars|too_late|cancelled)"/g)) found.add(m[1]);
  assert.ok(found.size >= 10, 'scan found the codes: ' + found.size);
  for (const c of found) assert.ok(RESULTS.has(c), 'helper code outside the union: ' + c);
  for (const old of ['key_missing', 'key_unavailable', 'key_mismatch', 'expired', 'replayed', 'open_failed']) {
    assert.ok(!new RegExp('"' + old + '"').test(src), 'made-up code gone: ' + old);
  }
});
