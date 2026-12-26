'use strict';
// p63 AM-3: verify a hub pair grant for POST /api/pair/grant (specs p63 § Grant contract).
// grant = compact JWS, ES256, header kid, signed by the hub; public keys at
// <hub>/api/v1/apps/<slug>/pair-grant/jwks (no auth), fetched and cached here (LIMITS pairGrant.*).
// Checks, in order: Bridge signed in (else 409 signed_out); signature with the kid's key and iss = the hub origin
// (else bad_signature); aud = hmx-tunnel:<this Bridge's tunnel id from last-tunnel.json> (wrong_audience);
// sub = this Bridge's signed-in owner, owner.json ownerSub (wrong_owner); hdi = body hubDeviceId (device_mismatch);
// exp (expired); jti single use, kept in pair-grant-jti.json until its exp passes, so a restart does not reopen it (reused).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const cfg = require('../config/limits');
const { writeAtomic, APP_SLUG } = require('./pairing');

const L = (k) => cfg.get('pairGrant', k);
const refuse = (reason, status = 401) => ({ status, reason });
const decode = (s) => JSON.parse(Buffer.from(s, 'base64url').toString('utf8'));
const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { return null; }
}

/**
 * o.stateDir   Bridge state dir (owner.json, last-tunnel.json written by the Swift Bridge)
 * o.hubBase    hub base URL (HMX_HUB_URL); its origin is the expected iss
 * o.owner()    -> { ownerSub, ownerEpoch } of this Bridge now (plan policy owner)
 * o.fetchImpl  fetch (tests may pass one); o.now ms clock
 */
function createPairGrant({ stateDir, hubBase, owner, slug = APP_SLUG, fetchImpl = fetch, now = Date.now, log = console }) {
  const issuer = new URL(hubBase).origin;
  const jwksUrl = `${issuer}/api/v1/apps/${encodeURIComponent(slug)}/pair-grant/jwks`;
  const jtiFile = path.join(stateDir, 'pair-grant-jti.json');
  let keys = null;              // Map kid -> KeyObject
  let fetchedAt = 0;
  let inflight = null;

  const tunnelId = () => { const t = readJson(path.join(stateDir, 'last-tunnel.json')); return isObj(t) && typeof t.id === 'string' && t.id ? t.id : null; };

  async function fetchKeys() {
    const r = await fetchImpl(jwksUrl, { signal: AbortSignal.timeout(L('jwksFetchTimeoutMs')) });
    if (!r.ok) throw new Error(`jwks http ${r.status}`);
    const body = await r.json();
    const m = new Map();
    for (const k of (isObj(body) && Array.isArray(body.keys) ? body.keys : [])) {
      if (!isObj(k) || typeof k.kid !== 'string' || k.kty !== 'EC' || k.crv !== 'P-256') continue;
      try { m.set(k.kid, crypto.createPublicKey({ key: { kty: k.kty, crv: k.crv, x: k.x, y: k.y }, format: 'jwk' })); } catch (_) { /* skip a bad key */ }
    }
    keys = m;
    fetchedAt = now();
    return m;
  }
  // The kid's key: from cache while fresh; an unknown kid (hub rotated) refetches at most every jwksMinRefetchMs.
  async function keyFor(kid) {
    const age = now() - fetchedAt;
    const stale = !keys || age >= L('jwksCacheMs');
    const miss = keys && !keys.has(kid) && age >= L('jwksMinRefetchMs');
    if (stale || miss) {
      inflight = inflight || fetchKeys().finally(() => { inflight = null; });
      try { await inflight; } catch (e) {
        log.error(`pair-grant: jwks fetch failed: ${e.message}`);
        if (!keys) return { unavailable: true };
      }
    }
    return { key: keys.get(kid) || null };
  }

  function jtiSeen(jti) {
    const t = Math.floor(now() / 1000);
    const d = readJson(jtiFile);
    const live = {};
    for (const [k, exp] of Object.entries(isObj(d) ? d : {})) if (Number(exp) + L('clockSkewSec') > t) live[k] = Number(exp);
    return { seen: Object.prototype.hasOwnProperty.call(live, jti), live };
  }

  // -> { ok: true, claims, owner } | { status, reason }
  async function verify({ grant, hubDeviceId }) {
    const o = owner();
    if (!o || !o.ownerSub) return refuse('signed_out', 409);
    const parts = typeof grant === 'string' ? grant.split('.') : [];
    if (parts.length !== 3) return refuse('bad_signature');
    let header, claims;
    try { header = decode(parts[0]); claims = decode(parts[1]); } catch (_) { return refuse('bad_signature'); }
    if (!isObj(header) || !isObj(claims) || header.alg !== 'ES256' || typeof header.kid !== 'string') return refuse('bad_signature');
    const k = await keyFor(header.kid);
    if (k.unavailable) return refuse('jwks_unavailable', 503);
    if (!k.key) return refuse('bad_signature');
    let good = false;
    try { good = crypto.verify('sha256', Buffer.from(parts[0] + '.' + parts[1]), { key: k.key, dsaEncoding: 'ieee-p1363' }, Buffer.from(parts[2], 'base64url')); } catch (_) { good = false; }
    if (!good || claims.iss !== issuer) return refuse('bad_signature');
    const tid = tunnelId();
    if (!tid || claims.aud !== 'hmx-tunnel:' + tid) return refuse('wrong_audience');
    if (claims.sub !== o.ownerSub) return refuse('wrong_owner');
    if (typeof hubDeviceId !== 'string' || claims.hdi !== hubDeviceId) return refuse('device_mismatch');
    if (typeof claims.exp !== 'number' || Math.floor(now() / 1000) >= claims.exp + L('clockSkewSec')) return refuse('expired');
    if (typeof claims.jti !== 'string' || !claims.jti) return refuse('bad_signature');
    const { seen, live } = jtiSeen(claims.jti);
    if (seen) return refuse('reused');
    live[claims.jti] = claims.exp;
    try { writeAtomic(jtiFile, JSON.stringify(live)); } catch (e) {
      log.error(`pair-grant: could not write ${jtiFile}: ${e.message}`);
      return refuse('storage_failed', 500);
    }
    return { ok: true, claims, owner: o };
  }

  return { verify, owner, tunnelId, jwksUrl };
}

module.exports = { createPairGrant };
