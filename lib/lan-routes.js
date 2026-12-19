'use strict';
// f1b-L2: tunnel-side routes of the direct path. Dispatched by server.js BEFORE the authed() gate: each route checks
// its own credential, and only a paired DEVICE key passes (never SERVER_TOKEN, never open mode; f1b A4).
//
//   POST /api/cmux/screen/lan-ticket?machine=&display=&scope=rd|sessions  -> { v: 1, ticket, exp, endpoints, spki, scope }
//   POST /api/cmux/screen/lan-event  { event: 'lan_pin_fail', endpointIndex }  -> { ok: true } (a counter only)
//
// Both answer 404 unless the setting is on (HMX_LAN_DIRECT=1) and SERVER_TOKEN is set. The SPKI pin leaves the
// Bridge only in the mint reply, i.e. over the tunnel. No ticket, key, pin or endpoint value is ever logged.
const { LIMITS } = require('../config/limits');

const TICKET_PATH = '/api/cmux/screen/lan-ticket';
const EVENT_PATH = '/api/cmux/screen/lan-event';
const WS_PATH = '/api/cmux/screen/ws';
const SESSIONS_PATH = '/api/sessions';

function readSmall(req, max) {
  return new Promise((resolve) => {
    let body = '', over = false;
    req.on('data', (c) => { if (over) return; body += c; if (body.length > max) { over = true; resolve({ tooBig: true }); } });
    req.on('end', () => { if (over) return; try { resolve({ b: JSON.parse(body || '{}') }); } catch (_) { resolve({ bad: true }); } });
    req.on('error', () => { if (!over) { over = true; resolve({ bad: true }); } });
  });
}

/**
 * o: { enabled: () => bool, serverToken: () => string, planCred(req, u), policy (plan policy | null), pairing
 *      ({ localOnly(req), list() }), findMachine(id), ensureMachine(id), machineOrder(), cert ({ spki() }),
 *      tickets (lib/lan-ticket.js), door ({ open(), endpoints() } | null; f1b-L3), sendJson(res, status, obj), log }
 */
function createLanRoutes(o) {
  const L = { ...LIMITS.lanDirect, ...(o.limits || {}) };
  const log = o.log || ((m) => console.log(m));
  const handles = (p) => p === TICKET_PATH || p === EVENT_PATH;

  async function handle(req, res, u) {
    const p = u.pathname;
    if (!o.enabled() || !o.serverToken()) return o.sendJson(res, 404, { error: 'not_found' });
    if (req.method !== 'POST') return o.sendJson(res, 405, { error: 'method_not_allowed' });
    const cred = o.planCred(req, u);
    if (!cred || cred.kind !== 'device' || !cred.dev) return o.sendJson(res, 401, { error: 'unauthorized' });   // A4: explicit, never authed()

    if (p === EVENT_PATH) {
      const r = await readSmall(req, L.eventBodyMax);
      if (r.tooBig) return o.sendJson(res, 413, { error: 'too_large' });
      const b = r.b;
      if (!b || b.event !== 'lan_pin_fail' || !Number.isInteger(b.endpointIndex) || b.endpointIndex < 0 || b.endpointIndex >= L.maxEndpoints) {
        return o.sendJson(res, 400, { error: 'bad_event' });
      }
      const n = o.tickets.pinFail();
      log(`lan-direct: pin_fail count=${n}`);   // R10: a counter, no peer, ticket or endpoint value
      return o.sendJson(res, 200, { ok: true });
    }

    // mint
    const qm = u.searchParams.get('machine');
    if (qm && o.ensureMachine) await Promise.resolve(o.ensureMachine(qm)).catch(() => {});
    const m = o.findMachine(qm);
    const scope = u.searchParams.get('scope') || 'rd';
    if (scope !== 'rd' && scope !== 'sessions') return o.sendJson(res, 400, { error: 'bad_scope' });
    const display = scope === 'rd' ? Number(u.searchParams.get('display') || 1) : null;
    if (o.policy) {
      // The same check the screen socket gate runs, on the device cred. failClosed: an exception is 503, not allow.
      let refusal;
      try {
        refusal = await o.policy.authorize(req, u, { op: 'api', method: 'GET', path: scope === 'rd' ? WS_PATH : SESSIONS_PATH, cred, local: o.pairing.localOnly(req),
          machineId: m ? m.id : null, machineIds: o.machineOrder(), keys: o.pairing.list(), failClosed: true });
      } catch (_) { return o.sendJson(res, 503, { error: 'unavailable' }); }
      if (refusal) return o.sendJson(res, refusal.status || 402, refusal.body || { error: 'plan_limit' });
    }
    if (!m) return o.sendJson(res, 404, { error: 'no_machine' });
    if (scope === 'rd' && (!Number.isInteger(display) || display < 1 || display > 8)) return o.sendJson(res, 400, { error: 'bad_display' });
    const spki = o.cert.spki();
    if (!spki) return o.sendJson(res, 503, { error: 'lan_unavailable' });
    const t = o.tickets.mint({ dev: cred.dev, machine: m.id, display, spki, scope });
    if (!t.ticket) return o.sendJson(res, t.status, t.body);
    let endpoints = [];
    if (o.door) {
      try { if ((await o.door.open()) === false) throw new Error('closed'); endpoints = (o.door.endpoints() || []).slice(0, L.maxEndpoints); } catch (_) { endpoints = []; }
    }
    return o.sendJson(res, 200, { v: 1, ticket: t.ticket, exp: t.exp, endpoints, spki, scope });
  }

  return { handles, handle };
}

module.exports = { createLanRoutes, TICKET_PATH, EVENT_PATH };
