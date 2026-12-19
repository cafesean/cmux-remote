'use strict';
// f1b-L1: the direct listener's TLS identity. A self-signed P-256 cert (CN hyprmux-lan, no host or user name),
// key + cert PEM written 0600 in the Bridge state dir. The app trusts it only through its SPKI pin, which the
// Bridge hands out in the tunnel mint reply (lib/lan-routes.js), never on the direct listener itself.
//
// spki = sha256 of the SubjectPublicKeyInfo DER, base64url. Stable across restarts (the key is kept); an expired
// cert is re-issued from the same key, so the pin does not move. disable() removes both files: the next enable
// makes a new key. No subprocess; the DER is built here and parses with crypto.X509Certificate.
//
// Reads: a missing key file is "none yet" (generate). Any other failed or corrupt read is unknown: no new key is
// minted over it, the file is kept, load() answers null (the caller refuses), one log line, retried next call.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { LIMITS } = require('../config/limits');

const KEY_FILE = 'lan-key.pem';
const CERT_FILE = 'lan-cert.pem';
const CN = 'hyprmux-lan';
const DAY_MS = 86400000;

// ---- minimal DER ----
function len(n) {
  if (n < 0x80) return Buffer.from([n]);
  const b = [];
  for (let x = n; x > 0; x = Math.floor(x / 256)) b.unshift(x & 0xff);
  return Buffer.from([0x80 | b.length, ...b]);
}
const tlv = (tag, body) => Buffer.concat([Buffer.from([tag]), len(body.length), body]);
const seq = (...xs) => tlv(0x30, Buffer.concat(xs));
const set = (...xs) => tlv(0x31, Buffer.concat(xs));
function oid(s) {
  const a = s.split('.').map(Number);
  const out = [40 * a[0] + a[1]];
  for (const v of a.slice(2)) {
    const b = [v & 0x7f];
    for (let x = Math.floor(v / 128); x > 0; x = Math.floor(x / 128)) b.unshift(0x80 | (x & 0x7f));
    out.push(...b);
  }
  return tlv(0x06, Buffer.from(out));
}
function uint(buf) {                       // positive INTEGER from big-endian bytes
  let i = 0;
  while (i < buf.length - 1 && buf[i] === 0) i++;
  const b = buf.subarray(i);
  return tlv(0x02, b[0] & 0x80 ? Buffer.concat([Buffer.from([0]), b]) : b);
}
function time(ms) {
  const d = new Date(ms), p = (n) => String(n).padStart(2, '0');
  const tail = `${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`;
  const y = d.getUTCFullYear();
  return y < 2050 ? tlv(0x17, Buffer.from(p(y % 100) + tail)) : tlv(0x18, Buffer.from(String(y) + tail));
}
const bits = (buf) => tlv(0x03, Buffer.concat([Buffer.from([0]), buf]));
const octets = (buf) => tlv(0x04, buf);
const ext = (id, critical, value) => seq(oid(id), ...(critical ? [Buffer.from([0x01, 0x01, 0xff])] : []), octets(value));

/** A self-signed v3 cert DER for a P-256 key pair (KeyObjects). */
function buildCertDer(privateKey, publicKey, nowMs, validDays) {
  const spkiDer = publicKey.export({ type: 'spki', format: 'der' });
  const sigAlg = seq(oid('1.2.840.10045.4.3.2'));                        // ecdsa-with-SHA256
  const name = seq(set(seq(oid('2.5.4.3'), tlv(0x0c, Buffer.from(CN)))));
  const extensions = tlv(0xa3, seq(
    ext('2.5.29.19', true, seq()),                                        // basicConstraints: not a CA
    ext('2.5.29.15', true, bits(Buffer.from([0x80]))),                    // keyUsage: digitalSignature
    ext('2.5.29.37', false, seq(oid('1.3.6.1.5.5.7.3.1'))),               // extKeyUsage: serverAuth
  ));
  const tbs = seq(
    tlv(0xa0, uint(Buffer.from([2]))),                                    // v3
    uint(crypto.randomBytes(16)),
    sigAlg, name,
    seq(time(nowMs), time(nowMs + validDays * DAY_MS)),
    name, spkiDer, extensions);
  const sig = crypto.sign('sha256', tbs, { key: privateKey, dsaEncoding: 'der' });
  return seq(tbs, sigAlg, bits(sig));
}

const b64url = (buf) => Buffer.from(buf).toString('base64url');
/** The pin: sha256(SubjectPublicKeyInfo DER), base64url. */
const spkiOfSpkiDer = (der) => b64url(crypto.createHash('sha256').update(der).digest());
const spkiOfCertDer = (der) => spkiOfSpkiDer(new crypto.X509Certificate(der).publicKey.export({ type: 'spki', format: 'der' }));
const pemOf = (label, der) => `-----BEGIN ${label}-----\n${der.toString('base64').match(/.{1,64}/g).join('\n')}\n-----END ${label}-----\n`;

function writePrivate(file, data) {
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, data, { mode: 0o600 });
  try { fs.chmodSync(tmp, 0o600); fs.renameSync(tmp, file); } catch (e) { try { fs.unlinkSync(tmp); } catch (_) {} throw e; }
}

function createLanCert({ dir, limits = LIMITS.lanDirect, now = Date.now, log = console } = {}) {
  const keyPath = path.join(dir, KEY_FILE), certPath = path.join(dir, CERT_FILE);
  let cached = null;           // { certPem, keyPem, spki, notAfterMs }
  let warned = null;
  const warnOnce = (what) => { if (warned !== what) { warned = what; log.error(`lan-cert: ${what}`); } };

  function readOrNone(file) {
    try { return { text: fs.readFileSync(file, 'utf8') }; } catch (e) { return e && e.code === 'ENOENT' ? { none: true } : { err: (e && e.code) || 'read_failed' }; }
  }
  function tighten(file) { try { if (fs.statSync(file).mode & 0o077) fs.chmodSync(file, 0o600); } catch (_) {} }

  function issue(privateKey, keyPem) {
    const publicKey = crypto.createPublicKey(privateKey);
    const der = buildCertDer(privateKey, publicKey, now(), limits.certValidDays);
    const certPem = pemOf('CERTIFICATE', der);
    writePrivate(certPath, certPem);
    return { certPem, keyPem, spki: spkiOfCertDer(der), notAfterMs: Date.parse(new crypto.X509Certificate(der).validTo) };
  }

  /** -> { certPem, keyPem, spki } | null (unknown: refuse). Never logs key or cert bytes. */
  function load() {
    if (cached && cached.notAfterMs > now()) return cached;
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const k = readOrNone(keyPath);
      if (k.err) { warnOnce(`key unreadable (${k.err})`); return null; }
      let privateKey, keyPem;
      if (k.none) {
        ({ privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' }));
        keyPem = privateKey.export({ type: 'pkcs8', format: 'pem' });
        writePrivate(keyPath, keyPem);
        try { fs.unlinkSync(certPath); } catch (_) {}
      } else {
        try { privateKey = crypto.createPrivateKey(k.text); } catch (_) { warnOnce('key unreadable (corrupt)'); return null; }
        if (privateKey.asymmetricKeyType !== 'ec' || privateKey.asymmetricKeyDetails.namedCurve !== 'prime256v1') { warnOnce('key unreadable (not P-256)'); return null; }
        keyPem = k.text;
        tighten(keyPath);
      }
      const c = readOrNone(certPath);
      if (c.err) { warnOnce(`cert unreadable (${c.err})`); return null; }
      let out = null;
      if (c.text) {
        try {
          const x = new crypto.X509Certificate(c.text);
          const sameKey = x.publicKey.export({ type: 'spki', format: 'der' }).equals(crypto.createPublicKey(privateKey).export({ type: 'spki', format: 'der' }));
          const notAfterMs = Date.parse(x.validTo);
          if (sameKey && notAfterMs > now()) { tighten(certPath); out = { certPem: c.text, keyPem, spki: spkiOfCertDer(x.raw), notAfterMs }; }
        } catch (_) { /* a cert is derived from the key: a bad one is re-issued, the pin stays */ }
      }
      cached = out || issue(privateKey, keyPem);
      warned = null;
      return cached;
    } catch (e) { warnOnce(`unavailable (${(e && e.code) || 'error'})`); return null; }
  }

  /** The pin for the tunnel mint reply, or null (unknown). */
  const spki = () => { const c = load(); return c ? c.spki : null; };

  /** Setting off: remove key + cert, so the next enable makes a new key. */
  function disable() {
    cached = null;
    for (const f of [keyPath, certPath]) { try { fs.unlinkSync(f); } catch (_) {} }
  }

  return { load, spki, disable, keyPath, certPath };
}

module.exports = { createLanCert, buildCertDer, spkiOfCertDer, spkiOfSpkiDer, KEY_FILE, CERT_FILE, CN };
