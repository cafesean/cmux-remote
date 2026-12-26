'use strict';
// p63 AM-8 a remove reaches every Mac of the account (specs p63 § Stories AM-8; story_list.json AM-8 criterion 1).
// Two Bridge cores (real pairing + pair-grant + plan-policy + hub client) signed in as one owner, against one in-memory hub
// (JWKS, plans, entitlement, devices list, DELETE /devices/{row} = revoke mark, GET /devices/revoked). The same phone pairs
// both Macs by grant; the Mac A remove sets the hub mark; Mac B revokes its key for that install id on its next plan refresh.
// Keys with no installId are never revoked by this path; a key minted after the mark (a code pairing in flight) is kept.
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { createPairing } = require('../lib/pairing');
const { createPairGrant } = require('../lib/pair-grant');
const { createPolicy, createHubClient } = require('../lib/plan-policy');
const { call } = require('./helpers/server-boot');

const TOKEN = 'srv-token-for-tests';
const OWNER = 'owner-sub-A';
const KID = 'grant-key-1';
const quiet = { error() {}, warn() {}, log() {} };
const b64u = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const ok = (res, data) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ success: true, data })); };

async function mountHub(clock) {
  const hubKey = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = { ...hubKey.publicKey.export({ format: 'jwk' }), kid: KID, alg: 'ES256', use: 'sig' };
  const rows = [];            // the owner's hub device rows { id, deviceId, status }
  const marks = new Map();    // app install deviceId -> revokedAt ISO (the hub's app_device_revocations)
  const state = { revokedStatus: 200 };
  const root = '/api/v1/apps/hyprmux';
  const hub = http.createServer((req, res) => {
    const p = req.url;
    if (p === root + '/pair-grant/jwks') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ keys: [jwk] })); }
    if (p === root + '/plans') return ok(res, { enforced: false });
    if (p === root + '/entitlement') return ok(res, { enforced: false, entitlement: null });
    if (req.headers.authorization !== 'Bearer owner-token') { res.writeHead(401); return res.end(); }
    if (req.method === 'GET' && p === root + '/devices') return ok(res, { devices: rows });
    if (req.method === 'GET' && p === root + '/devices/revoked') {
      if (state.revokedStatus !== 200) { res.writeHead(state.revokedStatus); return res.end(); }
      return ok(res, [...marks].map(([deviceId, revokedAt]) => ({ deviceId, revokedAt })));
    }
    const m = /^\/api\/v1\/apps\/hyprmux\/devices\/([^/]+)$/.exec(p);
    if (req.method === 'DELETE' && m) {
      const i = rows.findIndex((r) => r.id === decodeURIComponent(m[1]));
      if (i < 0) { res.writeHead(404, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ success: false, error: { code: 'NOT_FOUND' } })); }
      const [gone] = rows.splice(i, 1);
      marks.set(gone.deviceId, new Date(clock.t).toISOString());
      return ok(res, { id: gone.id, deleted: true });
    }
    res.writeHead(404); return res.end();
  });
  await new Promise((r) => hub.listen(0, '127.0.0.1', r));
  const hubBase = `http://127.0.0.1:${hub.address().port}`;
  const sign = (tunnel, over) => {
    const iat = Math.floor(clock.t / 1000);
    const input = b64u({ alg: 'ES256', kid: KID, typ: 'JWT' }) + '.' + b64u({ iss: new URL(hubBase).origin, aud: 'hmx-tunnel:' + tunnel, sub: OWNER,
      jti: crypto.randomUUID(), iat, exp: iat + 120, ...over });
    return input + '.' + crypto.sign('sha256', Buffer.from(input), { key: hubKey.privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url');
  };
  return { hubBase, rows, marks, state, sign, close: () => new Promise((r) => hub.close(r)) };
}

// One Bridge core (one Mac) signed in as OWNER, with its own state dir and tunnel.
async function mountMac(hub, clock, tunnel) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p63-am8-'));
  fs.writeFileSync(path.join(dir, 'last-tunnel.json'), JSON.stringify({ id: tunnel, hostname: tunnel + '.example.test' }));
  fs.writeFileSync(path.join(dir, 'owner.json'), JSON.stringify({ ownerSub: OWNER, ownerEpoch: 3 }));
  fs.writeFileSync(path.join(dir, 'hub-access-token'), JSON.stringify({ ownerSub: OWNER, ownerEpoch: 3, accessToken: 'owner-token' }));
  const lines = [];
  const log = { error: (s) => lines.push(s), warn: (s) => lines.push(s), log: (s) => lines.push(s) };
  const owner = { ownerSub: OWNER, ownerEpoch: 3 };
  const policy = createPolicy({ stateDir: dir, log: quiet, hub: createHubClient({ base: hub.hubBase }) });
  const grant = createPairGrant({ stateDir: dir, hubBase: hub.hubBase, owner: () => owner, now: () => clock.t, log: quiet });
  const pairing = createPairing({ file: path.join(dir, 'devices.json'), serverToken: TOKEN, publicUrl: 'https://' + tunnel + '.example.test',
    now: () => clock.t, log, grant, policy });
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname.startsWith('/api/pair/')) return pairing.handle(req, res, u);
    res.writeHead(404); res.end();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const pairByGrant = async (hdi, did) => {
    const r = await call(base, 'POST', '/api/pair/grant', { body: { grant: hub.sign(tunnel, { hdi, did }), hubDeviceId: hdi, label: 'phone ' + did } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.json));
    return r.json;
  };
  const regrant = (hdi, did) => call(base, 'POST', '/api/pair/grant', { body: { grant: hub.sign(tunnel, { hdi, did }), hubDeviceId: hdi, label: 'again' } });
  const del = (id) => call(base, 'DELETE', `/api/pair/devices/${encodeURIComponent(id)}`, { headers: { authorization: `Bearer ${TOKEN}` } });
  const me = async (key) => (await call(base, 'GET', '/api/pair/me', { headers: { authorization: `Bearer ${key}` } })).status;
  return { pairing, policy, pairByGrant, regrant, del, me, lines, close: () => new Promise((r) => server.close(r)) };
}

async function mount() {
  const clock = { t: 1_700_000_000_000 };
  const hub = await mountHub(clock);
  const a = await mountMac(hub, clock, 'tun-A');
  const b = await mountMac(hub, clock, 'tun-B');
  // The same phone (one hub row, one install id) signs in and pairs both Macs by grant.
  const phone = (hdi, did) => { hub.rows.push({ id: hdi, deviceId: did, status: 'active' }); return Promise.all([a.pairByGrant(hdi, did), b.pairByGrant(hdi, did)]); };
  return { clock, hub, a, b, phone, close: () => Promise.all([a.close(), b.close(), hub.close()]) };
}

test('p63 AM-8 #1 remove on Mac A: the same phone key on Mac B answers 401 after one plan refresh (tombstone, logged)', async () => {
  const m = await mount();
  try {
    const [ka, kb] = await m.phone('hubrow-1', 'install-1');
    const [, kb2] = await m.phone('hubrow-2', 'install-2');
    m.clock.t += 1000;
    const r = await m.a.del('hubrow-1');
    assert.deepStrictEqual([r.status, r.json.hub], [200, 'marked'], JSON.stringify(r.json));
    assert.strictEqual(await m.a.me(ka.deviceKey), 401, 'Mac A key dead');
    assert.strictEqual(await m.b.me(kb.deviceKey), 200, 'Mac B key alive before its refresh');
    assert.strictEqual(await m.b.policy.refresh(), true, 'plan refresh ok');
    assert.strictEqual(await m.b.me(kb.deviceKey), 401, 'Mac B key 401 after one refresh');
    assert.strictEqual(await m.b.me(kb2.deviceKey), 200, 'another phone on Mac B untouched');
    const back = await m.b.regrant('hubrow-1-new', 'install-1');
    assert.deepStrictEqual([back.status, back.json && back.json.reason], [401, 'device_removed'], 'Mac B tombstone: ' + JSON.stringify(back.json));
    assert.ok(m.b.lines.some((l) => /hub revoke mark/.test(l) && l.includes('install-1') && l.includes(kb.id)), 'logged: ' + JSON.stringify(m.b.lines));
    assert.strictEqual(m.b.pairing.list().length, 1);
  } finally { await m.close(); }
});

test('p63 AM-8 #2 a key with no installId is never revoked by the hub mark path', async () => {
  const m = await mount();
  try {
    await m.phone('hubrow-3', 'install-3');
    const s = m.b.pairing.start();
    const legacy = m.b.pairing.claim(s.code, 'old phone');             // a code claim from an app that sends no installId
    assert.ok(legacy.deviceKey);
    m.hub.marks.set('install-3', new Date(m.clock.t + 1000).toISOString());
    m.hub.marks.set('install-unknown', new Date(m.clock.t + 1000).toISOString());
    assert.strictEqual(await m.b.policy.refresh(), true);
    assert.strictEqual(await m.b.me(legacy.deviceKey), 200, 'the no-installId key stays');
    assert.deepStrictEqual(m.b.pairing.list().map((d) => d.deviceName), ['old phone']);
  } finally { await m.close(); }
});

test('p63 AM-8 #3 a key minted after the mark (a code pairing that clears it, in flight) is kept', async () => {
  const m = await mount();
  try {
    m.hub.rows.push({ id: 'hubrow-4', deviceId: 'install-4', status: 'active' });
    m.hub.marks.set('install-4', new Date(m.clock.t).toISOString());
    m.clock.t += 1000;
    const k = await m.b.pairByGrant('hubrow-4', 'install-4');
    assert.strictEqual(await m.b.policy.refresh(), true);
    assert.strictEqual(await m.b.me(k.deviceKey), 200);
  } finally { await m.close(); }
});

test('p63 AM-8 #4 the hub marks read fails: the plan refresh still succeeds and no key is revoked', async () => {
  const m = await mount();
  try {
    const [, kb] = await m.phone('hubrow-5', 'install-5');
    m.hub.marks.set('install-5', new Date(m.clock.t + 1000).toISOString());
    m.hub.state.revokedStatus = 500;
    assert.strictEqual(await m.b.policy.refresh(), true);
    assert.strictEqual(await m.b.me(kb.deviceKey), 200);
  } finally { await m.close(); }
});
