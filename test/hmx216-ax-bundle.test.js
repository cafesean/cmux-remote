'use strict';
// HMX-216 AX-BUNDLE: lib/ax-helper.js finds the helper bundled next to the runtime (Contents/MacOS/ax-dialogs) and
// never reaches for the toolchain in a compiled runtime; a source checkout (node) still builds from source.
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { createAxHelper, bundledLookup, BUNDLED_NAME } = require('../lib/ax-helper');

const MACOS = '/Applications/HyprMux Bridge.app/Contents/MacOS';
const RT = path.join(MACOS, 'hyprmux-runtime');
const BUNDLED = path.join(MACOS, 'ax-dialogs');

test('bundled helper next to the compiled runtime is found first', async () => {
  assert.strictEqual(BUNDLED_NAME, 'ax-dialogs');
  assert.deepStrictEqual(bundledLookup({ env: {}, execPath: RT, exists: (p) => p === BUNDLED }), { bin: BUNDLED });
  const h = createAxHelper({ env: {}, execPath: RT, exists: (p) => p === BUNDLED, log: () => {} });
  assert.strictEqual(h.ready(), true);
  assert.deepStrictEqual(await h.ensure(), { bin: BUNDLED });
});

test('compiled runtime without the bundled helper reports missing, no swiftc, not ready', async () => {
  assert.deepStrictEqual(bundledLookup({ env: {}, execPath: RT, exists: () => false }), { missing: true });
  const h = createAxHelper({ env: {}, execPath: RT, exists: () => false, log: () => {} });
  assert.strictEqual(h.ready(), false);
  assert.deepStrictEqual(await h.ensure(), { err: 'helper_missing' });
  assert.deepStrictEqual(await h.run({ op: 'focused' }), { error: 'helper_missing' });
});

test('source checkout (node) with no bundled file falls back to the swiftc cache path; AX_HELPER_BIN wins', () => {
  assert.strictEqual(bundledLookup({ env: {}, execPath: '/opt/homebrew/bin/node', exists: () => false }), null);
  assert.deepStrictEqual(bundledLookup({ env: { AX_HELPER_BIN: '/x/ax' }, execPath: RT, exists: () => false }), { bin: '/x/ax' });
});
