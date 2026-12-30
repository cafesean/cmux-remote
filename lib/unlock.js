'use strict';
// p58 U5 sealed transit, Bridge Node side (specs §§ 5, 13.4, 13.5, 13.18-I). Node issues one-time challenges on the
// Bridge clock and RELAYS the iPad's HPKE envelope to the Swift helper as an opaque string. It never holds the X25519
// private key, never decodes or opens the envelope and never logs it. Only the public record (keyId + public key,
// written by the helper's `--unlock-key <pubPath>` pass at Bridge start, BridgeCore/UnlockKeyStore.swift; Node owns the path:
// hm-home statePath('unlock-key.pub.json')) is read here.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { LIMITS } = require('../config/limits');

const OPS = new Set(['setup_verify', 'unlock', 'fill']);   // p64: 'fill' binds a pane/screen target (bind)
const PUB_FILE = 'unlock-key.pub.json';
const B64 = /^[A-Za-z0-9+/]+={0,2}$/;

// Pairing-answer field `{ v, keyId, publicKey }` (public only) or null when the core has not written it yet.
function readPublicRecord(stateDir) {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(stateDir, PUB_FILE), 'utf8'));
    if (j && j.v === 1 && typeof j.keyId === 'string' && /^[0-9a-f]{16}$/.test(j.keyId) && typeof j.publicKey === 'string'
      && B64.test(j.publicKey) && Buffer.from(j.publicKey, 'base64').length === LIMITS.unlock.publicKeyBytes) {   // R3: standard base64 only
      return { v: 1, keyId: j.keyId, publicKey: j.publicKey };
    }
  } catch { /* absent or unreadable: no unlock offer */ }
  return null;
}

// deps: { now() ms, randomBytes(n), keyId() -> string|null, limits }
function createUnlock(deps = {}) {
  const L = deps.limits || LIMITS.unlock;
  const now = deps.now || Date.now;
  const rnd = deps.randomBytes || crypto.randomBytes;
  const keyId = deps.keyId || (() => null);
  const pending = new Map(); // challengeId -> { op, deviceId, sessionId, machineId, credentialVersion, keyId, nonce, expiresAtMs }

  function sweep(t) { for (const [id, c] of pending) if (c.expiresAtMs <= t) pending.delete(id); }

  // unlock_begin. Identity (deviceId, sessionId) comes from the authenticated connection, never the body.
  // p64: `bind` (fill only) = { paneId | screen, promptHash } kept with the challenge; take() hands it back.
  function begin({ op, deviceId, sessionId, machineId, credentialVersion, bind }) {
    if (!OPS.has(op)) return { error: 'bad_op' };
    if (!deviceId || !sessionId || !machineId || !Number.isInteger(credentialVersion) || credentialVersion < 0) return { error: 'mismatch' };
    const kid = keyId();
    if (!kid) return { error: 'helper_unavailable' };
    const t = now();
    sweep(t);
    if (pending.size >= L.challengeMax) return { error: 'busy' }; // refuse, never evict
    const challengeId = rnd(12).toString('base64url');
    const nonce = rnd(L.nonceBytes).toString('base64');
    pending.set(challengeId, { op, deviceId, sessionId, machineId, credentialVersion, keyId: kid, nonce, expiresAtMs: t + L.envelopeExpiryMs,
      ...(op === 'fill' && bind && typeof bind === 'object' ? { bind: { ...bind } } : {}) });
    return { challengeId, nonce, keyId: kid, credentialVersion, expiresInMs: L.envelopeExpiryMs };
  }

  // setup_verify / unlock: consume the challenge (before any await), check the outer shape only, and hand the helper
  // the challenge record + the opaque envelope. Returns { error } or { forward } for the caller to write to the helper.
  function take(msg, conn) {
    if (!msg || typeof msg !== 'object') return { error: 'malformed' };
    const { challengeId, envelope, credentialVersion } = msg;
    const op = msg.type === 'setup_verify' ? 'setup_verify' : msg.type === 'unlock' ? 'unlock' : msg.type === 'fill' ? 'fill' : null;
    if (!op || typeof challengeId !== 'string' || typeof envelope !== 'string') return { error: 'malformed' };
    if (envelope.length > L.envelopeMaxB64 || !B64.test(envelope)) return { error: 'malformed' };
    const c = pending.get(challengeId);
    if (!c) return { error: 'expired_or_used' };
    pending.delete(challengeId); // consume-before-await: a second use of this id is refused from here on
    if (c.expiresAtMs <= now()) return { error: 'expired_or_used' };
    if (c.op !== op || c.deviceId !== conn.deviceId || c.sessionId !== conn.sessionId || c.credentialVersion !== credentialVersion) return { error: 'mismatch' };
    if (c.keyId !== keyId()) return { error: 'key_changed' };
    return {
      forward: {
        type: 'unlock_open', op, machineId: c.machineId, deviceId: c.deviceId, credentialVersion: c.credentialVersion,
        keyId: c.keyId, challengeId, nonce: c.nonce, expiresAtMs: c.expiresAtMs, envelope,
        ...(c.bind ? { bind: c.bind } : {}),
      },
    };
  }

  // Restart, revocation, key rotation, switch-off, disconnect: drop everything (fail closed).
  function dropAll() { pending.clear(); }
  function dropSession(sessionId) { for (const [id, c] of pending) if (c.sessionId === sessionId) pending.delete(id); }

  return { begin, take, dropAll, dropSession, size: () => pending.size };
}

// p58 U8 scrubber: the ONE emitter of `unlock.*` log lines. A line is a fixed event name plus allow-listed fields:
// `reason` must be a code in config/unlock-results.json (else `unknown`), counts must be non-negative integers (else 0),
// `errno` must look like a Node errno code (else `error`). Any other field is dropped, so no caller can put a message
// object, envelope, nonce, key or password into a log line through this helper. -> the line written.
const RESULT_CODES = new Set(require('../config/unlock-results.json').results.map((r) => r.code));
const LOG_EVENTS = new Set(['unlock.requested', 'unlock.ok', 'unlock.fail', 'unlock.refused', 'unlock.setup.verified',
  'unlock.setup.fail', 'unlock.setup.committed', 'unlock.commit.refused', 'unlock.revoke', 'unlock.revoke.write_failed',
  'unlock.switch off_by_owner cleared']);
const LOG_COUNTS = new Set(['removed', 'setups', 'cancelled']);
function logEvent(log, event, fields = {}) {
  let line = LOG_EVENTS.has(event) ? event : 'unlock.bad_event';
  for (const [k, v] of Object.entries(fields || {})) {
    if (k === 'reason') line += ' reason=' + (RESULT_CODES.has(v) ? v : 'unknown');
    else if (LOG_COUNTS.has(k)) line += ' ' + k + '=' + (Number.isInteger(v) && v >= 0 ? v : 0);
    else if (k === 'errno') line += ' errno=' + (typeof v === 'string' && /^E[A-Z]+$/.test(v) ? v : 'error');
  }
  log(line);
  return line;
}

// Parse a raw unlock message with the size cap applied before JSON.parse (the one unlock size cap; lib/screen-ws.js
// routes every unlock frame through here, F18). -> { msg } | { error: 'too_large' | 'bad_json' }.
function readMessage(raw) {
  const s = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw));
  if (s.length > LIMITS.unlock.messageMaxBytes) return { error: 'too_large' };
  try { return { msg: JSON.parse(s.toString('utf8')) }; } catch { return { error: 'bad_json' }; }
}
function parseMessage(raw) { const r = readMessage(raw); return r.error ? null : r.msg; }

// p58-U6g R1/R2: create the unlock key once at Bridge start. Node owns the public-record path and passes it to the
// helper (`--unlock-key <pubPath>`); the helper loads the key from the login Keychain with no UI, creates it only on a
// definite not-found and writes the record there. Parent folder made 0700 here too (clean install, as the RD-2 journal).
// deps: { pubPath, lookup() -> { bin } | { error }, execFile, mkdir(dir), log, timeoutMs }
// -> Promise<'ready' | 'unknown' | 'failed' | 'helper_missing' | 'timeout'>; never rejects.
function ensureUnlockKey(o = {}) {
  const log = o.log || ((m) => console.error(m));
  const run = o.execFile || require('child_process').execFile;
  const mkdir = o.mkdir || ((d) => fs.mkdirSync(d, { recursive: true, mode: 0o700 }));
  const ms = o.timeoutMs != null ? o.timeoutMs : LIMITS.unlock.keyEnsureMs;
  return new Promise((resolve) => {
    if (typeof o.pubPath !== 'string' || !path.isAbsolute(o.pubPath)) { log('unlock-key: bad pub path'); return resolve('failed'); }
    try { mkdir(path.dirname(o.pubPath)); } catch (e) { log(`unlock-key: state dir ${(e && typeof e.code === 'string' && /^E[A-Z]+$/.test(e.code)) ? e.code : 'error'}`); return resolve('failed'); }   // U8: errno only, never e.message
    const L = (o.lookup || (() => ({ error: 'helper_missing' })))();
    if (!L || L.error) { log(`unlock-key: ${(L && L.error) || 'helper_missing'}`); return resolve('helper_missing'); }
    run(L.bin, ['--unlock-key', o.pubPath], { timeout: ms, killSignal: 'SIGKILL', encoding: 'utf8' }, (err, stdout) => {
      if (err && (err.killed || err.signal)) { log('unlock-key: timeout'); return resolve('timeout'); }
      let outcome = 'failed', how = null;
      try {
        const j = JSON.parse(String(stdout || '').trim().split('\n').pop());
        if (j && typeof j.outcome === 'string') outcome = j.outcome;
        if (j && (j.key === 'created' || j.key === 'loaded')) how = j.key;
      } catch (_) { /* no line */ }
      if (outcome === 'ready' && err) outcome = 'failed';
      if (!['ready', 'unknown'].includes(outcome)) outcome = 'failed';
      // Never the key: the helper prints only keyId + outcome + created|loaded. `ready` alone = a helper older than this.
      log(`unlock-key: ${outcome === 'ready' && how ? how : outcome}`);
      resolve(outcome);
    });
  });
}

module.exports = { createUnlock, readPublicRecord, parseMessage, readMessage, ensureUnlockKey, logEvent, LOG_EVENTS, PUB_FILE };
