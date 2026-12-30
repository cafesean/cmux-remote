'use strict';
// p58 U5 shared context vectors (specs § 13.18-I: "Encoding is tested by a shared test vector file (U5)").
// test/fixtures/p58-u5-unlock-vectors.json pins the canonical envelope context bytes (HPKE info / AAD) that the app
// (RemoteScreenUnlock.swift) and the helper (ScreenStreamCore/UnlockOpen.swift UnlockContext.encoded()) both build;
// UnlockOpenTests.testSharedVectorFile checks the helper against the same file. Node never builds the context in
// product code; the encoder below is the test's reading of § 13.18-I. Example values only.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const FIX = (n) => JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', n), 'utf8'));
const V = FIX('p58-u5-unlock-vectors.json');
const FIELDS = ['machineId', 'deviceId', 'op', 'credentialVersion', 'keyId', 'challengeId', 'nonceHex'];

function encode(c) {
  const nonce = Buffer.from(c.nonceHex, 'hex');
  if (!['setup_verify', 'unlock'].includes(c.op) || !Number.isInteger(c.credentialVersion) || c.credentialVersion < 0 || nonce.length !== 16) return null;
  const parts = [Buffer.from([1])];
  for (const f of [c.machineId, c.deviceId, c.op, String(c.credentialVersion), c.keyId, c.challengeId]) {
    const b = Buffer.from(f, 'utf8');
    if (!b.length || b.length > 0xffff) return null;
    parts.push(Buffer.from([b.length >> 8, b.length & 0xff]), b);
  }
  parts.push(Buffer.from([0, nonce.length]), nonce);
  return Buffer.concat(parts).toString('hex');
}

test('U5 vectors: every valid context encodes to its infoHex (format 1, 2-byte BE prefixes, UTF-8 byte lengths); invalid ones to nothing', () => {
  assert.equal(V.v, 1);
  assert.ok(V.valid.length >= 3 && V.invalid.length >= 4);
  for (const c of V.valid) assert.equal(encode(c), c.infoHex, c.machineId);
  assert.ok(V.valid.some((c) => Buffer.byteLength(c.machineId) !== c.machineId.length), 'a multibyte vector pins bytes, not chars');
  for (const c of V.invalid) assert.equal(encode(c), null, c.why);
});

test('U5 vectors: the app-sealed and bridge-sealed fixtures carry exactly the vector context bytes for their fields', () => {
  for (const name of ['p58-u5-app-sealed.json', 'p58-u5-bridge-sealed.json']) {
    for (const c of FIX(name).cases) {
      const v = V.valid.find((x) => FIELDS.every((k) => x[k] === c[k]));
      assert.ok(v, name + ' case ' + c.challengeId + ' has a vector');
      assert.equal(c.infoHex, v.infoHex, name);
    }
  }
});

test('U5 vectors: the file the helper header names exists and the Swift test reads it', () => {
  const root = path.join(__dirname, '..', 'native', 'hyprmux-bridge');
  assert.match(fs.readFileSync(path.join(root, 'Sources', 'ScreenStreamCore', 'UnlockOpen.swift'), 'utf8'), /test\/fixtures\/p58-u5-unlock-vectors\.json/);
  assert.match(fs.readFileSync(path.join(root, 'Tests', 'ScreenStreamCoreTests', 'UnlockOpenTests.swift'), 'utf8'), /func testSharedVectorFile\b[\s\S]*p58-u5-unlock-vectors\.json/);
});
