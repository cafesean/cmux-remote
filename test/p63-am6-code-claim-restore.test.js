'use strict';
// p63 AM-6 (specs p63 § Stories AM-6 + § Grant contract "Removed stays removed"): a code claim may name the app's
// hubDeviceId + installId. They are stored on the device record (as a grant stores them), so a Mac-side remove
// tombstones the install id; a later code claim with them clears the tombstone and calls the hub
// POST /api/v1/apps/hyprmux/devices/{installId}/restore with the owner token (best effort, logged). Old apps that send
// neither keep working. A bare http server is the hub (JWKS, plans, devices, restore) behind the real hub client.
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
const INSTALL = 'install-id-6';
const b64u = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const envelope = (data) => JSON.stringify({ success: true, data });

async function mount({ restoreStatus = 200 } = {}) {
  const hubKey = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = { ...hubKey.publicKey.export({ format: 'jwk' }), kid: KID, alg: 'ES256', use: 'sig' };
  const restores = [];
  const lines = [];
  const log = { error: (m) => lines.push(m), warn: (m) => lines.push(m), log: (m) => lines.push(m) };
  const hub = http.createServer((req, res) => {
    const send = (s, body) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(body); };
    const root = '/api/v1/apps/hyprmux';
    if (req.url === root + '/pair-grant/jwks') return send(200, JSON.stringify({ keys: [jwk] }));
    if (req.url === root + '/plans') return send(200, envelope({ enforced: false }));
    if (req.url === root + '/entitlement') return send(200, envelope({ enforced: false, entitlement: null }));
    // The hub row carries no deviceId here: the install id comes from the app's claim body.
    if (req.url === root + '/devices') return send(200, envelope({ devices: [{ id: 'hubrow-3', status: 'active', publicKey: null }] }));
    const m = /^\/api\/v1\/apps\/hyprmux\/devices\/([^/]+)\/restore$/.exec(req.url);
    if (m && req.method === 'POST') { restores.push({ installId: decodeURIComponent(m[1]), auth: req.headers.authorization }); return send(restoreStatus, envelope({ restored: true })); }
    return send(404, '{}');
  });
  await new Promise((r) => hub.listen(0, '127.0.0.1', r));
  hub.unref();
  const hubBase = `http://127.0.0.1:${hub.address().port}`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p63-am6-'));
  fs.writeFileSync(path.join(dir, 'last-tunnel.json'), JSON.stringify({ id: TUNNEL, hostname: 'mac.example.test' }));
  fs.writeFileSync(path.join(dir, 'owner.json'), JSON.stringify({ ownerSub: OWNER, ownerEpoch: 3 }));
  fs.writeFileSync(path.join(dir, 'hub-access-token'), JSON.stringify({ ownerSub: OWNER, ownerEpoch: 3, accessToken: 'owner-token' }));
  const clock = { t: Date.now() };
  const policy = createPolicy({ stateDir: dir, log, hub: createHubClient({ base: hubBase }) });
  const grant = createPairGrant({ stateDir: dir, hubBase, owner: () => ({ ownerSub: OWNER, ownerEpoch: 3 }), now: () => clock.t, log });
  const pairing = createPairing({ file: path.join(dir, 'devices.json'), serverToken: TOKEN, publicUrl: 'https://mux.example.test',
    now: () => clock.t, log, grant, policy });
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
  const grantClaim = (hdi, did) => call(base, 'POST', '/api/pair/grant', { body: { grant: sign({ hdi, did }), hubDeviceId: hdi, label: 'Sean iPhone' } });
  const codeClaim = async (extra) => {
    const start = await call(base, 'POST', '/api/pair/start', { headers: { authorization: `Bearer ${TOKEN}` } });
    assert.strictEqual(start.status, 200, JSON.stringify(start.json));
    return call(base, 'POST', '/api/pair/claim', { body: { code: start.json.code, deviceName: 'Sean iPhone', ...extra } });
  };
  const del = (id) => call(base, 'DELETE', `/api/pair/devices/${encodeURIComponent(id)}`, { headers: { authorization: `Bearer ${TOKEN}` } });
  const stored = () => JSON.parse(fs.readFileSync(path.join(dir, 'devices.json'), 'utf8')).devices;
  // The restore call is fire-and-forget after the reply: wait for its log line.
  const settled = async (re) => { for (let i = 0; i < 100 && !lines.some((l) => re.test(l)); i++) await new Promise((r) => setTimeout(r, 10)); return lines.find((l) => re.test(l)); };
  return { restores, lines, grantClaim, codeClaim, del, stored, settled,
    close: () => Promise.all([new Promise((r) => server.close(r)), new Promise((r) => hub.close(r))]) };
}

test('AM-6 #1: a code claim stores installId + hubDeviceId, so the Mac-side remove tombstones the install id', async () => {
  const m = await mount();
  try {
    const c = await m.codeClaim({ hubDeviceId: 'hubrow-3', installId: INSTALL });
    assert.strictEqual(c.status, 200, JSON.stringify(c.json));
    const rec = m.stored().find((d) => d.id === c.json.id);
    assert.deepStrictEqual([rec.hubDeviceId, rec.installId], ['hubrow-3', INSTALL], 'both stored on the device record');
    assert.strictEqual((await m.del(c.json.id)).status, 200);
    const back = await m.grantClaim('hubrow-4', INSTALL);   // new hub row id, same install id
    assert.deepStrictEqual([back.status, back.json && back.json.reason], [401, 'device_removed'], JSON.stringify(back.json));
  } finally { await m.close(); }
});

test('AM-6 #2: a code claim naming a removed install id clears the tombstone and calls the hub restore with the owner token', async () => {
  const m = await mount();
  try {
    const g = await m.grantClaim('hubrow-1', INSTALL);
    assert.strictEqual(g.status, 200, JSON.stringify(g.json));
    assert.strictEqual((await m.del(g.json.id)).status, 200);
    assert.strictEqual((await m.grantClaim('hubrow-2', INSTALL)).status, 401);
    const c = await m.codeClaim({ hubDeviceId: 'hubrow-3', installId: INSTALL });
    assert.strictEqual(c.status, 200, JSON.stringify(c.json));
    assert.ok(await m.settled(/restore install-id-6 ok/), 'restore outcome logged: ' + JSON.stringify(m.lines));
    assert.deepStrictEqual(m.restores, [{ installId: INSTALL, auth: 'Bearer owner-token' }]);
    const again = await m.grantClaim('hubrow-5', INSTALL);
    assert.strictEqual(again.status, 200, 'tombstone cleared: ' + JSON.stringify(again.json));
  } finally { await m.close(); }
});

test('AM-6 #2b: after a Mac-side remove the app has no hubDeviceId (hub 403); a claim naming only installId stores it, clears the tombstone and restores', async () => {
  const m = await mount();
  try {
    const g = await m.grantClaim('hubrow-1', INSTALL);
    assert.strictEqual(g.status, 200, JSON.stringify(g.json));
    assert.strictEqual((await m.del(g.json.id)).status, 200);
    const c = await m.codeClaim({ installId: INSTALL });
    assert.strictEqual(c.status, 200, JSON.stringify(c.json));
    assert.strictEqual(m.stored().find((d) => d.id === c.json.id).installId, INSTALL, 'install id stored without a hubDeviceId');
    assert.ok(await m.settled(/restore install-id-6 ok/), 'restore outcome logged: ' + JSON.stringify(m.lines));
    assert.deepStrictEqual(m.restores, [{ installId: INSTALL, auth: 'Bearer owner-token' }]);
    const again = await m.grantClaim('hubrow-5', INSTALL);
    assert.strictEqual(again.status, 200, 'tombstone cleared: ' + JSON.stringify(again.json));
  } finally { await m.close(); }
});

test('AM-6 #3: a failing hub restore is logged and never fails the code claim', async () => {
  const m = await mount({ restoreStatus: 500 });
  try {
    const c = await m.codeClaim({ hubDeviceId: 'hubrow-3', installId: INSTALL });
    assert.strictEqual(c.status, 200, JSON.stringify(c.json));
    assert.ok(await m.settled(/restore install-id-6 failed: hub_500/), 'failure logged: ' + JSON.stringify(m.lines));
  } finally { await m.close(); }
});

test('AM-6 #4: an old app (no hubDeviceId, no installId) still pairs by code, and no restore is called', async () => {
  const m = await mount();
  try {
    const c = await m.codeClaim({});
    assert.strictEqual(c.status, 200, JSON.stringify(c.json));
    const rec = m.stored().find((d) => d.id === c.json.id);
    assert.deepStrictEqual([rec.hubDeviceId, rec.installId], [undefined, undefined]);
    await new Promise((r) => setTimeout(r, 50));
    assert.deepStrictEqual(m.restores, []);
  } finally { await m.close(); }
});
