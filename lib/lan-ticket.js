'use strict';
// f1b-L2: single-use, short-lived tickets for the direct listener. Minted over the tunnel for an authenticated
// DEVICE key only; redeemed (f1b-L3, the direct door) into the same { kind: 'device', dev } credential the tunnel
// path builds, so revoke / pause / downgrade apply unchanged.
//
// Record = { keyId, credHash, hubDeviceId, ownerSub, ownerEpoch, machine, display, bootId, spki } (copied from the
// p42 R1 download tickets, but device only: a record with no keyId is invalid, never "no check").
// Tickets live in memory, keyed by their sha256 (the raw value is never stored or logged). Any lookup spends it.
// Any exception in redeem or authorize = 503 refuse, never allow.
const crypto = require('crypto');
const { LIMITS } = require('../config/limits');

const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const REFUSED = Object.freeze({ status: 401, body: Object.freeze({ error: 'unauthorized' }) });
const UNAVAILABLE = Object.freeze({ status: 503, body: Object.freeze({ error: 'unavailable' }) });

/**
 * o.byId(keyId) -> current device record | null (lib/pairing.js byId)
 * o.owner() -> { ownerSub, ownerEpoch } of this Bridge now (plan policy owner; none = { ownerSub: null, ownerEpoch: 0 })
 * o.bootId: this process's boot id (tickets from an earlier boot never redeem)
 */
function createLanTickets(o) {
  const L = { ...LIMITS.lanDirect, ...(o.limits || {}) };
  const now = o.now || Date.now;
  const random = o.random || ((n) => crypto.randomBytes(n));
  const owner = o.owner || (() => ({ ownerSub: null, ownerEpoch: 0 }));
  const byHash = new Map();          // sha256(ticket) -> { rec, exp }
  let pinFails = 0;

  function sweep() { const t = now(); for (const [k, v] of byHash) if (v.exp <= t) byHash.delete(k); }

  /** dev: the device record the tunnel request authenticated as. -> { ticket, exp } | { status, body } */
  // scope (lead ruling, f1b-L3): 'rd' = machine + display (the screen socket); 'sessions' = machine only (the
  // sessions list, thread reads and sends). A ticket redeems only for its own scope.
  function mint({ dev, machine, display, spki, scope = 'rd' }) {
    if (!dev || typeof dev.id !== 'string' || !dev.id || typeof dev.keyHash !== 'string' || !dev.keyHash) return { status: 400, body: { error: 'invalid' } };
    if (scope !== 'rd' && scope !== 'sessions') return { status: 400, body: { error: 'invalid' } };
    if (scope === 'sessions') display = null;
    if (!machine || (scope === 'rd' && !Number.isInteger(display)) || typeof spki !== 'string' || !spki) return { status: 400, body: { error: 'invalid' } };
    sweep();
    let mine = 0;
    for (const v of byHash.values()) if (v.rec.keyId === dev.id) mine++;
    if (mine >= L.ticketsPerDevice || byHash.size >= L.ticketsTotal) return { status: 429, body: { error: 'too_many_tickets' } };
    const own = owner() || {};
    const rec = Object.freeze({ keyId: dev.id, credHash: dev.keyHash, hubDeviceId: dev.hubDeviceId || null,
      ownerSub: own.ownerSub || null, ownerEpoch: Number(own.ownerEpoch) || 0, scope, machine, display, bootId: o.bootId, spki });
    const ticket = random(24).toString('base64url');
    const exp = now() + L.ticketTtlMs;
    byHash.set(sha(ticket), { rec, exp });
    return { ticket, exp };
  }

  /** want: { scope ('rd' default), machine, display (rd only), spki } the door serves. -> { cred, rec } | { status, body }. Spends the ticket. */
  function redeem(ticket, want) {
    try {
      if (typeof ticket !== 'string' || !ticket) return REFUSED;
      const k = sha(ticket);
      const hit = byHash.get(k);
      byHash.delete(k);                                     // single use, good or not
      if (!hit || hit.exp <= now()) return REFUSED;
      const r = hit.rec;
      if (!r.keyId || r.keyId === 'server' || !r.credHash) return REFUSED;
      if (r.bootId !== o.bootId) return REFUSED;
      if (!want || (want.scope || 'rd') !== r.scope) return REFUSED;                // wrong scope
      if (r.machine !== want.machine || (r.scope === 'rd' && r.display !== want.display) || r.spki !== want.spki) return REFUSED;
      const dev = o.byId(r.keyId);
      if (!dev || dev.keyHash !== r.credHash) return REFUSED;                  // revoked or replaced key
      if ((dev.hubDeviceId || null) !== r.hubDeviceId) return REFUSED;
      const own = owner() || {};
      if ((own.ownerSub || null) !== r.ownerSub || (Number(own.ownerEpoch) || 0) !== r.ownerEpoch) return REFUSED;   // signed out / new owner
      return { cred: { kind: 'device', dev }, rec: r };
    } catch (_) { return UNAVAILABLE; }
  }

  /**
   * Redeem, then run the plan policy with the rebuilt device cred. authorize(cred, rec) -> refusal | null; it must
   * not fail open: a throw (or a non-object answer) is 503. -> { cred, rec } | { status, body }
   */
  async function admit(ticket, want, authorize) {
    const r = redeem(ticket, want);
    if (!r.cred) return r;
    try {
      const refusal = await authorize(r.cred, r.rec);
      if (refusal === null || refusal === undefined) return r;
      if (typeof refusal !== 'object') return UNAVAILABLE;
      return { status: refusal.status || 402, body: refusal.body || { error: 'plan_limit' } };
    } catch (_) { return UNAVAILABLE; }
  }

  /** Unspent, unexpired tickets (the door stays open while > 0; f1b-L3). */
  const unspent = () => { sweep(); return byHash.size; };
  const pinFail = () => ++pinFails;
  const counters = () => ({ pinFails, unspent: unspent() });

  return { mint, redeem, admit, unspent, pinFail, counters };
}

module.exports = { createLanTickets, REFUSED, UNAVAILABLE };
