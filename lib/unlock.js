'use strict';
// p58 U5 sealed transit, Bridge Node side (specs §§ 5, 13.4, 13.5, 13.18-I). Node issues one-time challenges on the
// Bridge clock and RELAYS the iPad's HPKE envelope to the Swift helper as an opaque string. It never holds the X25519
// private key, never decodes or opens the envelope and never logs it. Only the public record (keyId + public key,
// written by the Bridge app core: BridgeCore/UnlockKeyStore.swift -> <stateDir>/unlock-key.pub.json) is read here.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { LIMITS } = require('../config/limits');

const OPS = new Set(['setup_verify', 'unlock']);
const PUB_FILE = 'unlock-key.pub.json';
const B64 = /^[A-Za-z0-9+/]+={0,2}$/;

// Pairing-answer field `{ v, keyId, publicKey }` (public only) or null when the core has not written it yet.
function readPublicRecord(stateDir) {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(stateDir, PUB_FILE), 'utf8'));
    if (j && j.v === 1 && typeof j.keyId === 'string' && /^[0-9a-f]{16}$/.test(j.keyId) && typeof j.publicKey === 'string') {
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
  function begin({ op, deviceId, sessionId, machineId, credentialVersion }) {
    if (!OPS.has(op)) return { error: 'bad_op' };
    if (!deviceId || !sessionId || !machineId || !Number.isInteger(credentialVersion) || credentialVersion < 0) return { error: 'mismatch' };
    const kid = keyId();
    if (!kid) return { error: 'helper_unavailable' };
    const t = now();
    sweep(t);
    if (pending.size >= L.challengeMax) return { error: 'busy' }; // refuse, never evict
    const challengeId = rnd(12).toString('base64url');
    const nonce = rnd(L.nonceBytes).toString('base64');
    pending.set(challengeId, { op, deviceId, sessionId, machineId, credentialVersion, keyId: kid, nonce, expiresAtMs: t + L.envelopeExpiryMs });
    return { challengeId, nonce, keyId: kid, credentialVersion, expiresInMs: L.envelopeExpiryMs };
  }

  // setup_verify / unlock: consume the challenge (before any await), check the outer shape only, and hand the helper
  // the challenge record + the opaque envelope. Returns { error } or { forward } for the caller to write to the helper.
  function take(msg, conn) {
    if (!msg || typeof msg !== 'object') return { error: 'malformed' };
    const { challengeId, envelope, credentialVersion } = msg;
    const op = msg.type === 'setup_verify' ? 'setup_verify' : msg.type === 'unlock' ? 'unlock' : null;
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
      },
    };
  }

  // Restart, revocation, key rotation, switch-off, disconnect: drop everything (fail closed).
  function dropAll() { pending.clear(); }
  function dropSession(sessionId) { for (const [id, c] of pending) if (c.sessionId === sessionId) pending.delete(id); }

  return { begin, take, dropAll, dropSession, size: () => pending.size };
}

// Parse a raw unlock message with the size cap applied before JSON.parse.
function parseMessage(raw) {
  const s = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw));
  if (s.length > LIMITS.unlock.messageMaxBytes) return null;
  try { return JSON.parse(s.toString('utf8')); } catch { return null; }
}

module.exports = { createUnlock, readPublicRecord, parseMessage, PUB_FILE };
