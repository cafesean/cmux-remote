'use strict';
// p58 U6 pairing field (specs §§ 5, 13.5; implementation U5): the Bridge unlock PUBLIC key a device pins at pairing.
// GET /api/pair/me and the claim reply carry it (lib/pairing.js `unlockKey`). The record is the one the app hands as is
// to native `unlockPinFromPairing` (cmux-remote-app modules/remote-screen/index.ts UnlockPinRecord
// { v: 1, keyId, publicKey }), plus `alg`: the suite the key is for, RFC 9180 DHKEM(X25519, HKDF-SHA256),
// HKDF-SHA256, ChaCha20-Poly1305 (ScreenStreamCore/UnlockOpen.swift and the app's seal). Native reads v, keyId and
// publicKey and ignores `alg`. One source: lib/unlock.js readPublicRecord, the record the core writes and
// /screen/info's keyId reads. Kept out of lib/unlock.js, whose code holds no crypto names (p58-u5 relay test).
const { readPublicRecord } = require('./unlock');

const UNLOCK_ALG = 'HPKE-X25519-SHA256-ChaCha20Poly1305';

// -> { v: 1, keyId, publicKey (standard base64, 32 raw bytes), alg } | null (no record yet, or not offerable).
function pairingRecord(stateDir) {
  const r = readPublicRecord(stateDir);
  return r ? { v: r.v, keyId: r.keyId, publicKey: r.publicKey, alg: UNLOCK_ALG } : null;
}

module.exports = { pairingRecord, UNLOCK_ALG };
