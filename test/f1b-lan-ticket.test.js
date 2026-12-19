'use strict';
// f1b-L2: direct-path tickets + the tunnel routes that mint them. Device key only; single use; 15 s; redeem rebuilds
// { kind: 'device', dev } and re-runs the plan policy; revoke / replace / owner change / pause / downgrade refuse;
// any error refuses (503), never allows. Example values only.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Readable } = require('stream');
const { createLanTickets } = require('../lib/lan-ticket');
const { createLanRoutes, TICKET_PATH, EVENT_PATH } = require('../lib/lan-routes');
const { createPolicy } = require('../lib/plan-policy');

const SPKI = 'AAAAexampleSpkiPinForTestsOnly_____________';
function world(extra = {}) {
  let t = 1_000_000;
  const devices = new Map([['dev1', { id: 'dev1', keyHash: 'h1', hubDeviceId: 'hub-1' }], ['dev2', { id: 'dev2', keyHash: 'h2' }]]);
  let own = { ownerSub: 'owner-example', ownerEpoch: 3 };
  const tickets = createLanTickets({ bootId: 'boot-a', now: () => t, byId: (id) => devices.get(id) || null, owner: () => own, ...extra });
  return { tickets, devices, tick: (ms) => { t += ms; }, setOwner: (o) => { own = o; } };
}
const want = { machine: 'm1', display: 1, spki: SPKI };
const mint = (w, id = 'dev1') => w.tickets.mint({ dev: w.devices.get(id), ...want });

test('mint + redeem -> device cred of the CURRENT record', () => {
  const w = world();
  const t = mint(w);
  assert.ok(t.ticket && t.exp);
  const r = w.tickets.redeem(t.ticket, want);
  assert.deepStrictEqual(r.cred, { kind: 'device', dev: w.devices.get('dev1') });
  assert.strictEqual(r.rec.keyId, 'dev1');
  for (const k of ['keyId', 'credHash', 'hubDeviceId', 'ownerSub', 'ownerEpoch', 'machine', 'display', 'bootId', 'spki']) assert.ok(k in r.rec, k);
});

test('single use: a second redeem is 401, also after a refused first one', () => {
  const w = world();
  const t = mint(w);
  assert.ok(w.tickets.redeem(t.ticket, want).cred);
  assert.strictEqual(w.tickets.redeem(t.ticket, want).status, 401);
  const t2 = mint(w);
  assert.strictEqual(w.tickets.redeem(t2.ticket, { ...want, display: 2 }).status, 401);
  assert.strictEqual(w.tickets.redeem(t2.ticket, want).status, 401, 'spent by the refused try');
});

test('expiry: ttl 15 s from LIMITS', () => {
  const w = world();
  const t = mint(w);
  assert.strictEqual(t.exp - 1_000_000, 15000);
  w.tick(15000);
  assert.strictEqual(w.tickets.redeem(t.ticket, want).status, 401);
  assert.strictEqual(w.tickets.unspent(), 0);
});

test('revoked key, replaced key, hub device change, owner change, other boot -> 401', () => {
  let w = world(); let t = mint(w);
  w.devices.delete('dev1');
  assert.strictEqual(w.tickets.redeem(t.ticket, want).status, 401, 'revoked');
  w = world(); t = mint(w);
  w.devices.set('dev1', { id: 'dev1', keyHash: 'h1-new', hubDeviceId: 'hub-1' });
  assert.strictEqual(w.tickets.redeem(t.ticket, want).status, 401, 'replaced');
  w = world(); t = mint(w);
  w.devices.set('dev1', { id: 'dev1', keyHash: 'h1', hubDeviceId: 'hub-2' });
  assert.strictEqual(w.tickets.redeem(t.ticket, want).status, 401, 'hub device');
  w = world(); t = mint(w);
  w.setOwner({ ownerSub: 'owner-example', ownerEpoch: 4 });
  assert.strictEqual(w.tickets.redeem(t.ticket, want).status, 401, 'owner epoch');
  const a = world(); const ta = mint(a);
  const b = createLanTickets({ bootId: 'boot-b', byId: (id) => a.devices.get(id), owner: () => ({ ownerSub: 'owner-example', ownerEpoch: 3 }) });
  assert.strictEqual(b.redeem(ta.ticket, want).status, 401, 'other boot');
});

test('other machine / display / pin -> 401; unknown and junk tickets -> 401', () => {
  for (const bad of [{ ...want, machine: 'm2' }, { ...want, display: 2 }, { ...want, spki: 'other' }, null]) {
    const w = world(); const t = mint(w);
    assert.strictEqual(w.tickets.redeem(t.ticket, bad).status, 401);
  }
  const w = world();
  for (const junk of ['', 'nope', null, 42, {}]) assert.strictEqual(w.tickets.redeem(junk, want).status, 401);
});

test('a record with no keyId is never minted (device only, A4)', () => {
  const w = world();
  assert.strictEqual(w.tickets.mint({ dev: null, ...want }).status, 400);
  assert.strictEqual(w.tickets.mint({ dev: { keyHash: 'h' }, ...want }).status, 400);
  assert.strictEqual(w.tickets.mint({ dev: { id: 'dev1' }, ...want }).status, 400);
});

test('caps: 4 per device, 32 total -> 429', () => {
  const w = world();
  for (let i = 0; i < 4; i++) assert.ok(mint(w).ticket);
  assert.strictEqual(mint(w).status, 429);
  assert.ok(mint(w, 'dev2').ticket);
  const small = world({ limits: { ticketsTotal: 2 } });
  mint(small); mint(small, 'dev2');
  assert.strictEqual(mint(small, 'dev2').status, 429);
});

test('redeem error refuses (503), never allows', () => {
  const w = world({ byId: () => { throw new Error('boom'); } });
  const t = mint(w);
  assert.deepStrictEqual(w.tickets.redeem(t.ticket, want), { status: 503, body: { error: 'unavailable' } });
});

test('admit: policy refusal (paused / downgrade) passes through; throw or odd answer -> 503', async () => {
  const w = world();
  let t = mint(w);
  const paused = { status: 402, body: { error: 'PLAN_LIMIT', code: 'PLAN_LIMIT', details: { limit: 'devices', reason: 'paused' } } };
  assert.deepStrictEqual(await w.tickets.admit(t.ticket, want, async () => paused), paused);
  t = mint(w);
  let seen = null;
  const ok = await w.tickets.admit(t.ticket, want, async (cred) => { seen = cred; return null; });
  assert.strictEqual(ok.cred.kind, 'device');
  assert.strictEqual(seen.dev, w.devices.get('dev1'));
  t = mint(w);
  assert.strictEqual((await w.tickets.admit(t.ticket, want, async () => { throw new Error('x'); })).status, 503);
  t = mint(w);
  assert.strictEqual((await w.tickets.admit(t.ticket, want, async () => true)).status, 503);
});

test('plan policy failClosed: an authorize exception is 503 BUSY there, null (unchanged) elsewhere', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'f1b-pol-'));
  const p = createPolicy({ stateDir: dir, hub: { fetchPolicy: async () => { throw new Error('offline'); } }, log: { error() {}, info() {} } });
  const cred = { kind: 'device', get dev() { throw new Error('boom'); } };
  const r = await p.authorize({}, new URL('http://x/'), { op: 'api', cred, failClosed: true });
  assert.notStrictEqual(p.decide().mode, 'D', 'fresh install is F: the throw is reached');
  assert.strictEqual(r.status, 503);
  assert.strictEqual(await p.authorize({}, new URL('http://x/'), { op: 'api', cred }), null);
});

test('the raw ticket is not kept in memory (stored by hash)', () => {
  const w = world();
  const t = mint(w);
  const seen = new Set();
  const walk = (x) => { if (x && typeof x === 'object' && !seen.has(x)) { seen.add(x); for (const v of Object.values(x)) walk(v); } };
  walk(w.tickets);
  assert.ok(!JSON.stringify(w.tickets.counters()).includes(t.ticket));
});

// ---- routes ----
function res() {
  const r = { status: 0, body: null };
  return r;
}
function req(method, { headers = {}, body } = {}) {
  const r = Readable.from(body ? [Buffer.from(body)] : []);
  r.method = method; r.headers = headers;
  return r;
}
function routes(over = {}) {
  const w = world();
  const logs = [];
  const credFor = (rq) => {
    const h = rq.headers.authorization || '';
    if (h === 'Bearer srv') return { kind: 'server' };
    if (h === 'Bearer devkey1') return { kind: 'device', dev: w.devices.get('dev1') };
    return { kind: 'none' };
  };
  const o = { enabled: () => true, serverToken: () => 'srv', planCred: (rq) => credFor(rq), policy: null,
    pairing: { localOnly: () => false, list: () => [] }, findMachine: (id) => (!id || id === 'm1' ? { id: 'm1' } : null),
    ensureMachine: async () => {}, machineOrder: () => ['m1'], cert: { spki: () => SPKI }, tickets: w.tickets, door: null,
    sendJson: (r, s, b) => { r.status = s; r.body = b; }, log: (m) => logs.push(m), ...over };
  return { w, logs, r: createLanRoutes(o) };
}
const call = async (rt, method, p, opts) => { const out = res(); await rt.handle(req(method, opts), out, new URL('http://x' + p)); return out; };
const dev = { headers: { authorization: 'Bearer devkey1' } };

test('route: 404 when the setting is off or SERVER_TOKEN is empty (open mode)', async () => {
  for (const over of [{ enabled: () => false }, { serverToken: () => '' }]) {
    const { r } = routes(over);
    assert.strictEqual((await call(r, 'POST', TICKET_PATH + '?machine=m1', dev)).status, 404);
    assert.strictEqual((await call(r, 'POST', EVENT_PATH, dev)).status, 404);
  }
});

test('route: SERVER_TOKEN or no credential -> 401 (device key only)', async () => {
  const { r } = routes();
  assert.strictEqual((await call(r, 'POST', TICKET_PATH, { headers: { authorization: 'Bearer srv' } })).status, 401);
  assert.strictEqual((await call(r, 'POST', TICKET_PATH, {})).status, 401);
  assert.strictEqual((await call(r, 'POST', EVENT_PATH, { headers: { authorization: 'Bearer srv' }, body: '{"event":"lan_pin_fail","endpointIndex":0}' })).status, 401);
});

test('route: device mint -> {v:1, ticket, exp, endpoints, spki}; the ticket redeems once', async () => {
  const { r, w, logs } = routes();
  const out = await call(r, 'POST', TICKET_PATH + '?machine=m1&display=1', dev);
  assert.strictEqual(out.status, 200);
  assert.deepStrictEqual(Object.keys(out.body).sort(), ['endpoints', 'exp', 'scope', 'spki', 'ticket', 'v']);
  assert.strictEqual(out.body.v, 1);
  assert.deepStrictEqual(out.body.endpoints, []);
  assert.strictEqual(out.body.spki, SPKI);
  assert.ok(w.tickets.redeem(out.body.ticket, want).cred);
  assert.strictEqual(w.tickets.redeem(out.body.ticket, want).status, 401);
  assert.ok(!logs.some((l) => l.includes(out.body.ticket) || l.includes(SPKI)));
});

test('route: bad machine 404, bad display 400, cert unknown 503, GET 405', async () => {
  let { r } = routes();
  assert.strictEqual((await call(r, 'POST', TICKET_PATH + '?machine=zz', dev)).status, 404);
  assert.strictEqual((await call(r, 'POST', TICKET_PATH + '?machine=m1&display=9', dev)).status, 400);
  assert.strictEqual((await call(r, 'GET', TICKET_PATH + '?machine=m1', dev)).status, 405);
  ({ r } = routes({ cert: { spki: () => null } }));
  assert.strictEqual((await call(r, 'POST', TICKET_PATH + '?machine=m1', dev)).status, 503);
});

test('route: mint runs the plan policy with the device cred, failClosed; refusal and throw refuse', async () => {
  let ctxSeen = null;
  const paused = { status: 402, body: { error: 'PLAN_LIMIT', code: 'PLAN_LIMIT', details: { limit: 'devices', reason: 'paused' } } };
  let { r } = routes({ policy: { authorize: async (_q, _u, ctx) => { ctxSeen = ctx; return paused; } } });
  const out = await call(r, 'POST', TICKET_PATH + '?machine=m1', dev);
  assert.deepStrictEqual([out.status, out.body], [402, paused.body]);
  assert.strictEqual(ctxSeen.cred.kind, 'device');
  assert.strictEqual(ctxSeen.failClosed, true);
  assert.strictEqual(ctxSeen.machineId, 'm1');
  ({ r } = routes({ policy: { authorize: async () => { throw new Error('x'); } } }));
  assert.strictEqual((await call(r, 'POST', TICKET_PATH + '?machine=m1', dev)).status, 503);
});

test('route: lan-event pin fail -> counter only; bad events refused; no value logged', async () => {
  const { r, w, logs } = routes();
  const ok = await call(r, 'POST', EVENT_PATH, { ...dev, body: '{"event":"lan_pin_fail","endpointIndex":1}' });
  assert.deepStrictEqual([ok.status, ok.body], [200, { ok: true }]);
  assert.strictEqual(w.tickets.counters().pinFails, 1);
  assert.deepStrictEqual(logs, ['lan-direct: pin_fail count=1']);
  for (const body of ['{"event":"other","endpointIndex":0}', '{"event":"lan_pin_fail","endpointIndex":4}', '{"event":"lan_pin_fail"}', 'nope']) {
    assert.strictEqual((await call(r, 'POST', EVENT_PATH, { ...dev, body })).status, 400, body);
  }
  assert.strictEqual((await call(r, 'POST', EVENT_PATH, { ...dev, body: 'x'.repeat(300) })).status, 413);
  assert.strictEqual(w.tickets.counters().pinFails, 1);
});

test('route: door (f1b-L3) asked to open; endpoints capped at maxEndpoints', async () => {
  let opened = 0;
  const eps = Array.from({ length: 6 }, (_, i) => ({ host: `192.0.2.${10 + i}`, port: 40000 }));
  const { r } = routes({ door: { open: () => { opened++; }, endpoints: () => eps } });
  const out = await call(r, 'POST', TICKET_PATH + '?machine=m1', dev);
  assert.strictEqual(opened, 1);
  assert.strictEqual(out.body.endpoints.length, 4);
});
