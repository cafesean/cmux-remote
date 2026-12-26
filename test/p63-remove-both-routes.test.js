'use strict';
// p63 0.6.62 remove-a-phone (x-release-captain-108; specs p63 § Stories AM-6, § Grant contract "Removed stays removed").
// One remove, both effects, from either route: the phone's key dies (/api/pair/me 401), the tombstone is written (a grant
// naming the device -> 401 device_removed) and the hub mark is set (hub DELETE /devices/{row}, owner token).
//   Route A, the Bridge menu: DELETE /api/pair/devices/:id with SERVER_TOKEN, :id = local id | hub row id | install id.
//   Route B, the HyprMux app: DELETE /api/pair/devices/:id with a device key naming ANOTHER device.
//   A phone removing itself (AM-5 sign-out) kills only its own key: no tombstone, no hub mark.
// A local ES256 key stands in for the hub; a bare http server is its JWKS + plans + devices API (real plan-policy + hub client).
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
const TUNNEL = 'tun-0001';
const OWNER = 'owner-sub-A';
const KID = 'grant-key-1';
const quiet = { error() {}, warn() {}, log() {} };
const b64u = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const ok = (res, data) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ success: true, data })); };

async function mount() {
  const hubKey = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = { ...hubKey.publicKey.export({ format: 'jwk' }), kid: KID, alg: 'ES256', use: 'sig' };
  const rows = [];          // the owner's hub device rows { id, deviceId, status }
  const hubDeletes = [];    // row ids the Bridge DELETEd (each sets the revoked mark at the real hub)
  const root = '/api/v1/apps/hyprmux';
  const hub = http.createServer((req, res) => {
    const p = req.url;
    if (p === root + '/pair-grant/jwks') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ keys: [jwk] })); }
    if (p === root + '/plans') return ok(res, { enforced: false });
    if (p === root + '/entitlement') return ok(res, { enforced: false, entitlement: null });
    if (req.headers.authorization !== 'Bearer owner-token') { res.writeHead(401); return res.end(); }
    if (req.method === 'GET' && p === root + '/devices') return ok(res, { devices: rows });
    const m = /^\/api\/v1\/apps\/hyprmux\/devices\/([^/]+)$/.exec(p);
    if (req.method === 'DELETE' && m) {
      const i = rows.findIndex((r) => r.id === decodeURIComponent(m[1]));
      if (i < 0) { res.writeHead(404, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ success: false, error: { code: 'NOT_FOUND' } })); }
      hubDeletes.push(rows[i].id);
      rows.splice(i, 1);
      return ok(res, { deleted: true });
    }
    res.writeHead(404); return res.end();
  });
  await new Promise((r) => hub.listen(0, '127.0.0.1', r));
  hub.unref();
  const hubBase = `http://127.0.0.1:${hub.address().port}`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p63-rm-'));
  fs.writeFileSync(path.join(dir, 'last-tunnel.json'), JSON.stringify({ id: TUNNEL, hostname: 'mac.example.test' }));
  fs.writeFileSync(path.join(dir, 'owner.json'), JSON.stringify({ ownerSub: OWNER, ownerEpoch: 3 }));
  fs.writeFileSync(path.join(dir, 'hub-access-token'), JSON.stringify({ ownerSub: OWNER, ownerEpoch: 3, accessToken: 'owner-token' }));
  const clock = { t: 1_700_000_000_000 };
  const owner = { ownerSub: OWNER, ownerEpoch: 3 };
  const policy = createPolicy({ stateDir: dir, log: quiet, hub: createHubClient({ base: hubBase }) });
  const grant = createPairGrant({ stateDir: dir, hubBase, owner: () => owner, now: () => clock.t, log: quiet });
  const pairing = createPairing({ file: path.join(dir, 'devices.json'), serverToken: TOKEN, publicUrl: 'https://mux.example.test',
    now: () => clock.t, log: quiet, grant, policy });
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname.startsWith('/api/pair/')) return pairing.handle(req, res, u);
    res.writeHead(404); res.end();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const iat = Math.floor(clock.t / 1000);
  const sign = (over) => {
    const input = b64u({ alg: 'ES256', kid: KID, typ: 'JWT' }) + '.' + b64u({ iss: new URL(hubBase).origin, aud: 'hmx-tunnel:' + TUNNEL, sub: OWNER,
      jti: crypto.randomUUID(), iat, exp: iat + 120, ...over });
    return input + '.' + crypto.sign('sha256', Buffer.from(input), { key: hubKey.privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url');
  };
  // A phone signs in: its hub row exists, then it pairs this Mac by grant (row id + install id).
  const phone = async (hdi, did) => {
    rows.push({ id: hdi, deviceId: did, status: 'active' });
    const r = await call(base, 'POST', '/api/pair/grant', { body: { grant: sign({ hdi, did }), hubDeviceId: hdi, label: 'phone ' + did } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.json));
    return r.json;
  };
  const regrant = (hdi, did) => call(base, 'POST', '/api/pair/grant', { body: { grant: sign({ hdi, did }), hubDeviceId: hdi, label: 'again' } });
  const del = (id, bearer) => call(base, 'DELETE', `/api/pair/devices/${encodeURIComponent(id)}`, { headers: { authorization: `Bearer ${bearer}` } });
  const me = (key) => call(base, 'GET', '/api/pair/me', { headers: { authorization: `Bearer ${key}` } });
  const list = () => call(base, 'GET', '/api/pair/devices', { headers: { authorization: `Bearer ${TOKEN}` } });
  return { phone, regrant, del, me, list, hubDeletes, rows,
    close: () => Promise.all([new Promise((r) => server.close(r)), new Promise((r) => hub.close(r))]) };
}

// Both effects for one removed phone: key dead, grant refused (tombstone), hub row deleted (mark).
async function assertRemoved(m, key, hdi, did, why) {
  assert.strictEqual((await m.me(key)).status, 401, why + ': the old key -> /api/pair/me 401');
  const back = await m.regrant(hdi + '-new', did);
  assert.deepStrictEqual([back.status, back.json && back.json.reason], [401, 'device_removed'], why + ': tombstone ' + JSON.stringify(back.json));
  assert.ok(m.hubDeletes.includes(hdi), why + ': hub mark (DELETE /devices/' + hdi + ')');
}

test('p63 RM #1 menu route: the Mac removes by hub row id (hubDeviceId) -> key 401, tombstone, hub mark', async () => {
  const m = await mount();
  try {
    const p = await m.phone('hubrow-1', 'install-1');
    const r = await m.del('hubrow-1', TOKEN);
    assert.strictEqual(r.status, 200, JSON.stringify(r.json));
    assert.deepStrictEqual([r.json.revoked, r.json.hub], [1, 'marked']);
    await assertRemoved(m, p.deviceKey, 'hubrow-1', 'install-1', 'by hubDeviceId');
  } finally { await m.close(); }
});

test('p63 RM #2 menu route: the Mac removes by install id (hub row deviceId) -> key 401, tombstone, hub mark', async () => {
  const m = await mount();
  try {
    const p = await m.phone('hubrow-2', 'install-2');
    const other = await m.phone('hubrow-3', 'install-3');
    const r = await m.del('install-2', TOKEN);
    assert.strictEqual(r.status, 200, JSON.stringify(r.json));
    await assertRemoved(m, p.deviceKey, 'hubrow-2', 'install-2', 'by installId');
    assert.strictEqual((await m.me(other.deviceKey)).status, 200, 'another phone is untouched');
  } finally { await m.close(); }
});

test('p63 RM #3 menu route: the Mac removes by local id -> the hub mark is written too (one remove, both effects)', async () => {
  const m = await mount();
  try {
    const p = await m.phone('hubrow-4', 'install-4');
    assert.strictEqual((await m.del(p.id, TOKEN)).status, 200);
    await assertRemoved(m, p.deviceKey, 'hubrow-4', 'install-4', 'by local id');
  } finally { await m.close(); }
});

test('p63 RM #4 app route: a device key removing ANOTHER device -> key 401, tombstone, hub mark', async () => {
  const m = await mount();
  try {
    const a = await m.phone('hubrow-5', 'install-5');
    const b = await m.phone('hubrow-6', 'install-6');
    const r = await m.del(b.id, a.deviceKey);
    assert.strictEqual(r.status, 200, JSON.stringify(r.json));
    await assertRemoved(m, b.deviceKey, 'hubrow-6', 'install-6', 'app removes another');
    assert.strictEqual((await m.me(a.deviceKey)).status, 200, 'the remover keeps its key');
  } finally { await m.close(); }
});

test('p63 RM #5 app route: a phone removing itself (sign-out) kills only its key: no tombstone, no hub mark', async () => {
  const m = await mount();
  try {
    const a = await m.phone('hubrow-7', 'install-7');
    const r = await m.del(a.id, a.deviceKey);
    assert.strictEqual(r.status, 200, JSON.stringify(r.json));
    assert.strictEqual((await m.me(a.deviceKey)).status, 401);
    assert.deepStrictEqual(m.hubDeletes, [], 'no hub mark');
    assert.strictEqual((await m.regrant('hubrow-7', 'install-7')).status, 200, 'no tombstone: a later grant works');
  } finally { await m.close(); }
});

test('p63 RM #6 GET /api/pair/devices lists installId and hubDeviceId, so the menu maps a hub row to its key; unknown id -> 404', async () => {
  const m = await mount();
  try {
    const p = await m.phone('hubrow-8', 'install-8');
    const d = (await m.list()).json.devices.find((x) => x.id === p.id);
    assert.deepStrictEqual([d.hubDeviceId, d.installId], ['hubrow-8', 'install-8']);
    assert.strictEqual((await m.del('no-such-id', TOKEN)).status, 404);
    assert.strictEqual((await m.me(p.deviceKey)).status, 200);
  } finally { await m.close(); }
});
