'use strict';
// f1b-L1: the direct listener's cert. Key + cert 0600 in the state dir, CN hyprmux-lan, pin stable across restarts,
// disable then enable makes a new key, an expired cert keeps its pin, unreadable/corrupt key = unknown (no new key).
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createLanCert, spkiOfCertDer, spkiOfSpkiDer, KEY_FILE, CERT_FILE } = require('../lib/lan-cert');
const golden = require('./fixtures/f1b-spki-golden.json');

const quiet = () => { const lines = []; return { lines, error: (m) => lines.push(m) }; };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'f1b-cert-'));
const mode = (f) => fs.statSync(f).mode & 0o777;

test('first load writes key + cert 0600; cert parses, self-signed, CN hyprmux-lan only', () => {
  const dir = tmp();
  const c = createLanCert({ dir, log: quiet() });
  const r = c.load();
  assert.ok(r && r.spki);
  assert.strictEqual(mode(path.join(dir, KEY_FILE)), 0o600);
  assert.strictEqual(mode(path.join(dir, CERT_FILE)), 0o600);
  const x = new crypto.X509Certificate(r.certPem);
  assert.strictEqual(x.subject, 'CN=hyprmux-lan');
  assert.strictEqual(x.issuer, 'CN=hyprmux-lan');
  assert.ok(x.verify(x.publicKey));
  assert.strictEqual(x.publicKey.asymmetricKeyDetails.namedCurve, 'prime256v1');
  assert.ok(!x.subjectAltName, 'no host or address in the cert');
  assert.ok(!r.certPem.includes(os.hostname()) && !r.certPem.includes(os.userInfo().username));
  assert.strictEqual(r.spki, spkiOfCertDer(x.raw));
  assert.match(r.spki, /^[A-Za-z0-9_-]{43}$/);
});

test('pin stable across restart (a new instance on the same dir)', () => {
  const dir = tmp();
  const a = createLanCert({ dir, log: quiet() }).spki();
  const b = createLanCert({ dir, log: quiet() }).spki();
  assert.strictEqual(a, b);
});

test('a loose key file mode is tightened back to 0600', () => {
  const dir = tmp();
  createLanCert({ dir, log: quiet() }).load();
  fs.chmodSync(path.join(dir, KEY_FILE), 0o644);
  createLanCert({ dir, log: quiet() }).load();
  assert.strictEqual(mode(path.join(dir, KEY_FILE)), 0o600);
});

test('disable then enable makes a new key', () => {
  const dir = tmp();
  const c = createLanCert({ dir, log: quiet() });
  const a = c.spki();
  c.disable();
  assert.ok(!fs.existsSync(path.join(dir, KEY_FILE)) && !fs.existsSync(path.join(dir, CERT_FILE)));
  const b = createLanCert({ dir, log: quiet() }).spki();
  assert.ok(b && b !== a);
});

test('an expired cert is re-issued from the same key: the pin does not move', () => {
  const dir = tmp();
  let t = Date.now();
  const c = createLanCert({ dir, log: quiet(), now: () => t, limits: { certValidDays: 1 } });
  const a = c.load();
  t += 2 * 86400000;
  const b = c.load();
  assert.notStrictEqual(a.certPem, b.certPem);
  assert.strictEqual(a.spki, b.spki);
});

test('a missing or corrupt cert beside a good key is re-issued; pin unchanged', () => {
  const dir = tmp();
  const a = createLanCert({ dir, log: quiet() }).spki();
  fs.writeFileSync(path.join(dir, CERT_FILE), 'not a cert');
  assert.strictEqual(createLanCert({ dir, log: quiet() }).spki(), a);
  fs.unlinkSync(path.join(dir, CERT_FILE));
  assert.strictEqual(createLanCert({ dir, log: quiet() }).spki(), a);
});

test('corrupt key = unknown: null, file kept, no new key, one log line without key bytes', () => {
  const dir = tmp();
  createLanCert({ dir, log: quiet() }).load();
  fs.writeFileSync(path.join(dir, KEY_FILE), 'garbage', { mode: 0o600 });
  const log = quiet();
  const c = createLanCert({ dir, log });
  assert.strictEqual(c.load(), null);
  assert.strictEqual(c.spki(), null);
  assert.strictEqual(fs.readFileSync(path.join(dir, KEY_FILE), 'utf8'), 'garbage');
  assert.strictEqual(log.lines.length, 1);
  assert.doesNotMatch(log.lines[0], /BEGIN|garbage/);
});

test('unreadable key (EACCES) = unknown, not regenerated', { skip: process.getuid && process.getuid() === 0 }, () => {
  const dir = tmp();
  createLanCert({ dir, log: quiet() }).load();
  const kp = path.join(dir, KEY_FILE);
  const before = fs.readFileSync(kp);
  fs.chmodSync(kp, 0o000);
  try {
    assert.strictEqual(createLanCert({ dir, log: quiet() }).load(), null);
  } finally { fs.chmodSync(kp, 0o600); }
  assert.ok(fs.readFileSync(kp).equals(before));
});

test('golden vector (shared with the app, f1b-L5): cert DER -> spki; SPKI = 26-byte P-256 header + point', () => {
  const der = Buffer.from(golden.certDerB64, 'base64');
  assert.strictEqual(spkiOfCertDer(der), golden.spki);
  const rebuilt = Buffer.concat([Buffer.from(golden.p256SpkiHeaderHex, 'hex'), Buffer.from(golden.pointHex, 'hex')]);
  assert.strictEqual(Buffer.from(golden.p256SpkiHeaderHex, 'hex').length, 26);
  assert.strictEqual(spkiOfSpkiDer(rebuilt), golden.spki);
  // every key this module makes has the same 26-byte header, so the app's rebuild matches the Bridge's pin
  const dir = tmp();
  const x = new crypto.X509Certificate(createLanCert({ dir, log: quiet() }).load().certPem);
  assert.strictEqual(x.publicKey.export({ type: 'spki', format: 'der' }).subarray(0, 26).toString('hex'), golden.p256SpkiHeaderHex);
});

test('no subprocess in lib/lan-cert.js', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'lan-cert.js'), 'utf8');
  assert.doesNotMatch(src, /child_process|execFile|spawn\(/);
});
