'use strict';
// p63 removed stays removed (specs p63 § Grant contract): a phone removed on the Mac is never added back by a grant.
// The Mac removes it with DELETE /api/pair/devices/:id and SERVER_TOKEN (native Account.swift DeviceRemoval ->
// HTTP.swift revokeDevice). The hub hard-deletes the device row, so the app's next POST /devices makes a NEW row id
// with the same install id (grant claim did). A grant naming the removed row id or install id -> 401 device_removed;
// only a code claim for that device clears it. A local ES256 key stands in for the hub; a bare http server is its JWKS
// and, for the code-claim case, its plans/devices API (real lib/plan-policy.js, plans not enforced).
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { createPairing } = require('../lib/pairing');
const { createPairGrant } = require('../lib/pair-grant');
const { createPolicy } = require('../lib/plan-policy');
const { call } = require('./helpers/server-boot');

const TOKEN = 'srv-token-for-tests';
const TUNNEL = 'tun-0001';
const OWNER = 'owner-sub-A';
const KID = 'grant-key-1';
const INSTALL = 'install-id-1';
const quiet = { error() {}, warn() {}, log() {} };
const b64u = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');

async function mount({ withPolicy = false, hubRows = [] } = {}) {
  const hubKey = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = { ...hubKey.publicKey.export({ format: 'jwk' }), kid: KID, alg: 'ES256', use: 'sig' };
  const hub = http.createServer((req, res) => {
    if (req.url !== '/api/v1/apps/hyprmux/pair-grant/jwks') { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ keys: [jwk] }));
  });
  await new Promise((r) => hub.listen(0, '127.0.0.1', r));
  hub.unref();
  const hubBase = `http://127.0.0.1:${hub.address().port}`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p63-rsr-'));
  fs.writeFileSync(path.join(dir, 'last-tunnel.json'), JSON.stringify({ id: TUNNEL, hostname: 'mac.example.test' }));
  fs.writeFileSync(path.join(dir, 'owner.json'), JSON.stringify({ ownerSub: OWNER, ownerEpoch: 3 }));
  fs.writeFileSync(path.join(dir, 'hub-access-token'), JSON.stringify({ ownerSub: OWNER, ownerEpoch: 3, accessToken: 'owner-token' }));
  const clock = { t: 1_700_000_000_000 };
  const owner = { ownerSub: OWNER, ownerEpoch: 3 };
  const policy = withPolicy ? createPolicy({ stateDir: dir, log: quiet, hub: {
    plans: async () => ({ enforced: false }),
    entitlement: async () => ({ enforced: false, plan: 'free', limits: null }),
    devices: async () => hubRows,
  } }) : undefined;
  const grant = createPairGrant({ stateDir: dir, hubBase, owner: () => owner, now: () => clock.t, log: quiet });
  const make = () => createPairing({ file: path.join(dir, 'devices.json'), serverToken: TOKEN, publicUrl: 'https://mux.example.test',
    now: () => clock.t, log: quiet, grant, policy });
  const m = { pairing: make() };
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname.startsWith('/api/pair/')) return m.pairing.handle(req, res, u);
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
  // The phone: a fresh grant (new jti) for this row id + install id, posted to the Bridge.
  const grantClaim = (hdi, did) => call(base, 'POST', '/api/pair/grant', { body: { grant: sign(did ? { hdi, did } : { hdi }), hubDeviceId: hdi, label: 'Sean iPhone' } });
  const del = (id, bearer) => call(base, 'DELETE', `/api/pair/devices/${encodeURIComponent(id)}`, { headers: { authorization: `Bearer ${bearer}` } });
  const stored = () => JSON.parse(fs.readFileSync(path.join(dir, 'devices.json'), 'utf8')).devices;
  return Object.assign(m, { dir, base, grantClaim, del, stored, restart: () => { m.pairing = make(); },
    close: () => Promise.all([new Promise((r) => server.close(r)), new Promise((r) => hub.close(r))]) });
}

test('p63 RSR #1: a phone the Mac removed cannot come back by grant (new hub row id, same install id), across a restart; a phone that removes itself can', async () => {
  const m = await mount();
  try {
    const first = await m.grantClaim('hubrow-1', INSTALL);
    assert.strictEqual(first.status, 200, JSON.stringify(first.json));
    assert.strictEqual(m.stored()[0].installId, INSTALL, 'the grant did is kept on the device record');
    const del = await m.del(first.json.id, TOKEN);
    assert.strictEqual(del.status, 200);
    assert.strictEqual(m.pairing.list().length, 0);
    // The hub hard-deleted hubrow-1; the app's next POST /devices made hubrow-2 for the same install.
    const back = await m.grantClaim('hubrow-2', INSTALL);
    assert.deepStrictEqual([back.status, back.json && back.json.reason], [401, 'device_removed'], JSON.stringify(back.json));
    const sameRow = await m.grantClaim('hubrow-1');
    assert.deepStrictEqual([sameRow.status, sameRow.json && sameRow.json.reason], [401, 'device_removed'], 'a grant without did naming the removed row');
    m.restart();
    const afterRestart = await m.grantClaim('hubrow-2', INSTALL);
    assert.deepStrictEqual([afterRestart.status, afterRestart.json.reason], [401, 'device_removed'], 'the tombstone is on disk');
    assert.strictEqual(m.pairing.list().length, 0, 'no refusal minted a key');
    // AM-5: a phone that removes itself (its own device key, e.g. sign-out) leaves no tombstone.
    const other = await m.grantClaim('hubrow-9', 'install-id-9');
    assert.strictEqual(other.status, 200);
    assert.strictEqual((await m.del(other.json.id, other.json.deviceKey)).status, 200);
    assert.strictEqual((await m.grantClaim('hubrow-9', 'install-id-9')).status, 200, 'self-removal does not block a later grant');
  } finally { await m.close(); }
});

test('p63 RSR #2: a code claim for the removed device clears its tombstone, and grants work again', async () => {
  const m = await mount({ withPolicy: true, hubRows: [{ id: 'hubrow-3', status: 'active', publicKey: null, deviceId: INSTALL }] });
  try {
    const first = await m.grantClaim('hubrow-1', INSTALL);
    assert.strictEqual(first.status, 200, JSON.stringify(first.json));
    assert.strictEqual((await m.del(first.json.id, TOKEN)).status, 200);
    const refused = await m.grantClaim('hubrow-2', INSTALL);
    assert.deepStrictEqual([refused.status, refused.json && refused.json.reason], [401, 'device_removed']);
    // The person pairs it again with a code; the app names its hub row (hubrow-3), whose deviceId is the install id.
    const start = await call(m.base, 'POST', '/api/pair/start', { headers: { authorization: `Bearer ${TOKEN}` } });
    assert.strictEqual(start.status, 200, JSON.stringify(start.json));
    const claimed = await call(m.base, 'POST', '/api/pair/claim', { body: { code: start.json.code, deviceName: 'Sean iPhone', hubDeviceId: 'hubrow-3' } });
    assert.strictEqual(claimed.status, 200, JSON.stringify(claimed.json));
    assert.strictEqual(m.stored().find((d) => d.hubDeviceId === 'hubrow-3').installId, INSTALL, 'code claim records the install id from the hub row');
    const again = await m.grantClaim('hubrow-4', INSTALL);
    assert.strictEqual(again.status, 200, 'the code pairing cleared the tombstone: ' + JSON.stringify(again.json));
  } finally { await m.close(); }
});
