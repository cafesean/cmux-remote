'use strict';
// p63 AM-3: POST /api/pair/grant. The phone trades a hub-signed pair grant (compact JWS, ES256, hub JWKS) for a
// device key, with no code. A locally generated ES256 key stands in for the hub; a bare http server serves its JWKS.
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { createPairing } = require('../lib/pairing');
// Required per test, so at base each case fails on its own (no lib/pair-grant.js yet).
const createPairGrant = (o) => require('../lib/pair-grant').createPairGrant(o);
const { call } = require('./helpers/server-boot');

const TOKEN = 'srv-token-for-tests';
const TUNNEL = 'tun-0001';
const OWNER = 'owner-sub-A';
const KID = 'grant-key-1';
const quiet = { error() {}, warn() {}, log() {} };
const b64u = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');

function signGrant(key, claims, header = { alg: 'ES256', kid: KID, typ: 'JWT' }) {
  const input = b64u(header) + '.' + b64u(claims);
  const sig = crypto.sign('sha256', Buffer.from(input), { key, dsaEncoding: 'ieee-p1363' });
  return input + '.' + sig.toString('base64url');
}

async function mount() {
  const hubKey = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = { ...hubKey.publicKey.export({ format: 'jwk' }), kid: KID, alg: 'ES256', use: 'sig' };
  const hub = http.createServer((req, res) => {
    hub.hits = (hub.hits || 0) + 1;
    if (req.url !== '/api/v1/apps/hyprmux/pair-grant/jwks') { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ keys: [jwk] }));
  });
  await new Promise((r) => hub.listen(0, '127.0.0.1', r));
  hub.unref();     // a mount that throws (base: no lib/pair-grant.js) must not keep the test process alive
  const hubBase = `http://127.0.0.1:${hub.address().port}`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p63-am3-'));
  fs.writeFileSync(path.join(dir, 'last-tunnel.json'), JSON.stringify({ id: TUNNEL, hostname: 'mac.example.test' }));
  const clock = { t: 1_700_000_000_000 };
  const owner = { ownerSub: OWNER, ownerEpoch: 3 };
  const grant = createPairGrant({ stateDir: dir, hubBase, owner: () => owner, now: () => clock.t, log: quiet });
  const pairing = createPairing({ file: path.join(dir, 'devices.json'), serverToken: TOKEN, publicUrl: 'https://mux.example.test',
    now: () => clock.t, log: quiet, grant });
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname.startsWith('/api/pair/')) return pairing.handle(req, res, u);
    res.writeHead(404); res.end();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const iat = Math.floor(clock.t / 1000);
  const claims = (over = {}) => ({ iss: new URL(hubBase).origin, aud: 'hmx-tunnel:' + TUNNEL, sub: OWNER, hdi: 'hubdev-1',
    jti: crypto.randomUUID(), iat, exp: iat + 120, ...over });
  const post = (body) => call(`http://127.0.0.1:${server.address().port}`, 'POST', '/api/pair/grant', { body });
  return { hub, hubKey, dir, clock, owner, pairing, claims, post,
    sign: (c, h) => signGrant(hubKey.privateKey, c, h),
    close: () => Promise.all([new Promise((r) => server.close(r)), new Promise((r) => hub.close(r))]) };
}

test('AM-3 #1: a valid grant mints a device key shaped like a code claim, bound to hubDeviceId, one key per device id', async () => {
  const m = await mount();
  try {
    const r = await m.post({ grant: m.sign(m.claims()), hubDeviceId: 'hubdev-1', label: 'Sean iPhone' });
    assert.strictEqual(r.status, 200, JSON.stringify(r.json));
    assert.match(r.json.deviceKey, /^[A-Za-z0-9_-]{43}$/);
    assert.ok(r.json.id && 'serverId' in r.json && 'followToken' in r.json, 'same reply keys as /api/pair/claim');
    const devs = m.pairing.list();
    assert.strictEqual(devs.length, 1);
    assert.deepStrictEqual({ ...devs[0], createdAt: 0, lastSeenAt: 0 }, { id: r.json.id, deviceName: 'Sean iPhone', createdAt: 0, lastSeenAt: 0,
      local: false, canInvite: false, invitedBy: 'grant', hubDeviceId: 'hubdev-1', ownerSub: OWNER, ownerEpoch: 3 });
    assert.ok(m.pairing.verifyKey(r.json.deviceKey), 'the minted key is a credential');
    const again = await m.post({ grant: m.sign(m.claims()), hubDeviceId: 'hubdev-1', label: 'Sean iPhone' });
    assert.strictEqual(again.status, 200);
    assert.strictEqual(m.pairing.list().length, 1, 'a second grant for the same hubDeviceId replaces the older key');
    assert.strictEqual(m.pairing.verifyKey(r.json.deviceKey), null, 'the older key no longer works');
    assert.strictEqual(m.hub.hits, 1, 'JWKS fetched once and cached');
  } finally { await m.close(); }
});

test('AM-3 #2: each refusal answers 401 with its reason', async () => {
  const m = await mount();
  try {
    const other = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const forged = (() => { const g = m.sign(m.claims()).split('.'); const s = crypto.sign('sha256', Buffer.from(g[0] + '.' + g[1]), { key: other.privateKey, dsaEncoding: 'ieee-p1363' }); return g[0] + '.' + g[1] + '.' + s.toString('base64url'); })();
    const cases = [
      ['bad_signature', { grant: forged, hubDeviceId: 'hubdev-1' }],
      ['bad_signature', { grant: m.sign(m.claims({ iss: 'https://evil.example.test' })), hubDeviceId: 'hubdev-1' }],
      ['bad_signature', { grant: m.sign(m.claims(), { alg: 'none', kid: KID }), hubDeviceId: 'hubdev-1' }],
      ['bad_signature', { grant: 'not.a.jws', hubDeviceId: 'hubdev-1' }],
      ['wrong_audience', { grant: m.sign(m.claims({ aud: 'hmx-tunnel:tun-other' })), hubDeviceId: 'hubdev-1' }],
      ['wrong_owner', { grant: m.sign(m.claims({ sub: 'owner-sub-B' })), hubDeviceId: 'hubdev-1' }],
      ['device_mismatch', { grant: m.sign(m.claims({ hdi: 'hubdev-2' })), hubDeviceId: 'hubdev-1' }],
      ['expired', { grant: m.sign(m.claims({ exp: Math.floor(m.clock.t / 1000) - 3600 })), hubDeviceId: 'hubdev-1' }],
    ];
    for (const [reason, body] of cases) {
      const r = await m.post({ label: 'phone', ...body });
      assert.deepStrictEqual([r.status, r.json && r.json.reason], [401, reason], reason + ' ' + JSON.stringify(r.json));
    }
    const once = m.sign(m.claims());
    assert.strictEqual((await m.post({ grant: once, hubDeviceId: 'hubdev-1', label: 'phone' })).status, 200);
    const reused = await m.post({ grant: once, hubDeviceId: 'hubdev-1', label: 'phone' });
    assert.deepStrictEqual([reused.status, reused.json.reason], [401, 'reused']);
    assert.strictEqual(m.pairing.list().length, 1, 'no refusal minted a key');
    // jti single use survives a Bridge restart (local store, not memory)
    const g2 = createPairGrant({ stateDir: m.dir, hubBase: new URL(m.claims().iss).origin, owner: () => m.owner, now: () => m.clock.t, log: quiet });
    const v = await g2.verify({ grant: once, hubDeviceId: 'hubdev-1' });
    assert.strictEqual(v.reason, 'reused');
  } finally { await m.close(); }
});

test('AM-3 #3: a signed-out Bridge answers 409 signed_out and mints nothing', async () => {
  const m = await mount();
  try {
    m.owner.ownerSub = null;
    const r = await m.post({ grant: m.sign(m.claims()), hubDeviceId: 'hubdev-1', label: 'phone' });
    assert.deepStrictEqual([r.status, r.json && r.json.reason], [409, 'signed_out']);
    assert.strictEqual(m.pairing.list().length, 0);
  } finally { await m.close(); }
});
