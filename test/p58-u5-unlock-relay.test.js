'use strict';
// p58 U5: Node issues one-time challenges and relays the sealed envelope opaque (specs §§ 13.4, 13.5, 13.18-I).
// Uses the app-sealed fixture (cmux-remote-app RSUnlockSeal) so the bytes are real HPKE ciphertext of an example value.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createUnlock, readPublicRecord, parseMessage } = require('../lib/unlock');

const FIX = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'p58-u5-app-sealed.json'), 'utf8'));
const KID = FIX.cases[0].keyId;
const conn = { deviceId: 'example-ipad-1', sessionId: 's1' };

function mk(over = {}) {
  let t = 1000;
  let seq = 0;
  const u = createUnlock({
    now: () => t,
    randomBytes: (n) => Buffer.alloc(n, ++seq),
    keyId: () => over.kid === undefined ? KID : over.kid,
    limits: { envelopeExpiryMs: 15000, challengeMax: over.max || 16, nonceBytes: 16, envelopeMaxB64: 700, messageMaxBytes: 2048 },
  });
  return { u, adv: (ms) => { t += ms; } };
}
const begin = (u, op = 'unlock') => u.begin({ op, ...conn, machineId: 'example-mac-1', credentialVersion: 1 });

test('challenge shape: server expiry, keyId, 16-byte nonce', () => {
  const { u } = mk();
  const c = begin(u);
  assert.equal(c.expiresInMs, 15000);
  assert.equal(c.keyId, KID);
  assert.equal(Buffer.from(c.nonce, 'base64').length, 16);
  assert.equal(begin(u, 'type').error, 'bad_op');
});

test('relay forwards the envelope byte-identical and never sees plaintext', () => {
  const { u } = mk();
  const logs = [];
  const orig = { log: console.log, warn: console.warn, error: console.error };
  for (const k of Object.keys(orig)) console[k] = (...a) => logs.push(a.join(' '));
  try {
    for (const f of FIX.cases) {
      const c = begin(u, f.op);
      const env = f.envelope;
      const r = u.take({ type: f.op, challengeId: c.challengeId, credentialVersion: 1, envelope: env }, conn);
      assert.ok(r.forward, JSON.stringify(r));
      assert.equal(r.forward.envelope, env);
      const out = JSON.stringify(r) + logs.join('\n');
      const p = Buffer.from(f.plaintext, 'utf8');
      for (const needle of [f.plaintext, p.toString('base64'), p.toString('hex'), p.toString('base64url')]) {
        assert.equal(out.includes(needle), false, 'plaintext form leaked to Node output');
      }
    }
  } finally { Object.assign(console, orig); }
  assert.equal(logs.length, 0, 'relay logs nothing');
});

test('Node holds no opener: lib/unlock.js has no decrypt/ECDH/HPKE code', () => {
  // Code only: comments may name the design (HPKE, X25519) without holding it.
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'unlock.js'), 'utf8').replace(/\/\/.*$/gm, '');
  for (const bad of ['createDecipheriv', 'diffieHellman', 'createECDH', 'hpke', 'privateKey', 'x25519']) {
    assert.equal(src.toLowerCase().includes(bad.toLowerCase()), false, bad);
  }
});

test('replay refused: a challenge is consumed on first use', () => {
  const { u } = mk();
  const c = begin(u);
  const m = { type: 'unlock', challengeId: c.challengeId, credentialVersion: 1, envelope: FIX.cases[0].envelope };
  assert.ok(u.take(m, conn).forward);
  assert.equal(u.take(m, conn).error, 'expired_or_used');
});

test('expired challenge refused (Bridge clock)', () => {
  const { u, adv } = mk();
  const c = begin(u);
  adv(15000);
  assert.equal(u.take({ type: 'unlock', challengeId: c.challengeId, credentialVersion: 1, envelope: FIX.cases[0].envelope }, conn).error, 'expired_or_used');
});

test('wrong key refused: key rotated after the challenge', () => {
  let kid = KID;
  const u = createUnlock({ keyId: () => kid, limits: { envelopeExpiryMs: 15000, challengeMax: 4, nonceBytes: 16, envelopeMaxB64: 700, messageMaxBytes: 2048 } });
  const c = begin(u);
  kid = '00000000000000ff';
  assert.equal(u.take({ type: 'unlock', challengeId: c.challengeId, credentialVersion: 1, envelope: FIX.cases[0].envelope }, conn).error, 'key_changed');
  assert.equal(mk({ kid: null }).u.begin({ op: 'unlock', ...conn, machineId: 'm', credentialVersion: 1 }).error, 'helper_unavailable');
});

test('wrong op, other device, other session, stale version: mismatch, and the challenge is spent', () => {
  const { u } = mk();
  for (const [m, cn] of [
    [{ type: 'setup_verify', credentialVersion: 1 }, conn],
    [{ type: 'unlock', credentialVersion: 1 }, { deviceId: 'example-ipad-9', sessionId: 's1' }],
    [{ type: 'unlock', credentialVersion: 1 }, { deviceId: 'example-ipad-1', sessionId: 's2' }],
    [{ type: 'unlock', credentialVersion: 2 }, conn],
  ]) {
    const c = begin(u);
    const msg = { ...m, challengeId: c.challengeId, envelope: FIX.cases[0].envelope };
    assert.equal(u.take(msg, cn).error, 'mismatch');
    assert.equal(u.take({ ...msg, type: 'unlock', credentialVersion: 1 }, conn).error, 'expired_or_used');
  }
});

test('full store refuses, never evicts; dropAll and dropSession fail closed', () => {
  const { u } = mk({ max: 2 });
  const a = begin(u);
  begin(u);
  assert.equal(begin(u).error, 'busy');
  u.dropSession('s1');
  assert.equal(u.size(), 0);
  const b = begin(u);
  u.dropAll();
  assert.equal(u.take({ type: 'unlock', challengeId: b.challengeId, credentialVersion: 1, envelope: FIX.cases[0].envelope }, conn).error, 'expired_or_used');
  assert.ok(a.challengeId);
});

test('outer size limits: oversize envelope and message refused before use', () => {
  const { u } = mk();
  const c = begin(u);
  assert.equal(u.take({ type: 'unlock', challengeId: c.challengeId, credentialVersion: 1, envelope: 'A'.repeat(704) }, conn).error, 'malformed');
  assert.equal(u.take({ type: 'unlock', challengeId: c.challengeId, credentialVersion: 1, envelope: 'not base64!' }, conn).error, 'malformed');
  assert.equal(parseMessage('x'.repeat(3000)), null);
  assert.deepEqual(parseMessage('{"a":1}'), { a: 1 });
});

test('public record: only keyId + public key are read for the pairing answer', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'p58u5-'));
  assert.equal(readPublicRecord(d), null);
  const PUB = Buffer.alloc(32, 7).toString('base64');   // made-up 32-byte key, standard base64
  fs.writeFileSync(path.join(d, 'unlock-key.pub.json'), JSON.stringify({ v: 1, keyId: KID, publicKey: PUB, extra: 1 }));
  assert.deepEqual(readPublicRecord(d), { v: 1, keyId: KID, publicKey: PUB });
  fs.rmSync(d, { recursive: true, force: true });
});
