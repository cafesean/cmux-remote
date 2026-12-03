'use strict';
// P48-S01 (HMX-200): a phone whose Mac moved asks a candidate host to PROVE it holds this device's key before the
// key goes there. POST /api/pair/prove { deviceId, nonce, host } -> { mac, serverId }, mac =
// HMAC-SHA256(key = keyHash as stored: sha256 hex of the device key, as ASCII bytes, msg = nonce + "\n" + host). Every refusal is one identical 404.
// The claim reply carries serverId; GET /api/pair/me (device key) -> { deviceId, serverId }.
// All values here are examples (mac.example.test, 203.0.113.x).
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { createPairing } = require('../lib/pairing');
const { LIMITS } = require('../config/limits');
const { bootServer, call } = require('./helpers/server-boot');

const TOKEN = 'srv-token-for-tests';
const HOST = 'mac.example.test';
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'p48-'));

// http.request, not fetch: the tests set Host and forwarding headers freely.
function raw(base, method, p, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(base);
    const h = Object.assign({}, headers);
    const data = body === undefined ? null : (typeof body === 'string' ? body : JSON.stringify(body));
    if (data !== null) h['content-type'] = 'application/json';
    const r = http.request({ host: u.hostname, port: u.port, method, path: p, headers: h }, (res) => {
      let text = ''; res.setEncoding('utf8');
      res.on('data', (d) => { text += d; });
      res.on('end', () => { let json = null; try { json = JSON.parse(text); } catch (_) {} resolve({ status: res.statusCode, json, text, headers: res.headers }); });
    });
    r.on('error', reject); r.end(data === null ? undefined : data);
  });
}

async function mount() {
  const dir = tmp();
  const clock = { t: 1_700_000_000_000 };
  const pairing = createPairing({ file: path.join(dir, 'devices.json'), serverToken: TOKEN, publicUrl: 'https://mux.example.test',
    now: () => clock.t, log: { error() {}, info() {} } });
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname.startsWith('/api/pair/')) return pairing.handle(req, res, u);
    res.writeHead(404); res.end();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { pairing, clock, dir, base: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) };
}

async function pairOne(base) {
  const s = await raw(base, 'POST', '/api/pair/start', { headers: { authorization: `Bearer ${TOKEN}` } });
  const c = await raw(base, 'POST', '/api/pair/claim', { body: { code: s.json.code, deviceName: 'phone' } });
  assert.strictEqual(c.status, 200);
  return c.json;
}

// What the app does: a fresh nonce, the host it dialled, and its own check of the proof.
const newNonce = () => crypto.randomBytes(32).toString('base64url');
// Phone side, from the RAW device key only: keyHash = lowercase hex sha256 of the key's UTF-8 string; the HMAC key
// is those 64 ASCII bytes (not the 32 digest bytes).
const phoneKeyHash = (deviceKey) => crypto.createHash('sha256').update(Buffer.from(deviceKey, 'utf8')).digest('hex');
const expectProof = (deviceKey, nonce, host) => crypto.createHmac('sha256', Buffer.from(phoneKeyHash(deviceKey), 'ascii'))
  .update(Buffer.from(`${nonce}\n${host}`, 'utf8')).digest('base64url');
const prove = (base, body, headers) => raw(base, 'POST', '/api/pair/prove', { headers: Object.assign({ host: HOST }, headers), body });

test('phone-side key derivation matches the stored keyHash byte for byte', async () => {
  const m = await mount();
  try {
    const c = await pairOne(m.base);
    const stored = JSON.parse(fs.readFileSync(path.join(m.dir, 'devices.json'), 'utf8')).devices.find((d) => d.id === c.id);
    assert.match(stored.keyHash, /^[0-9a-f]{64}$/, 'keyHash is lowercase hex');
    assert.strictEqual(phoneKeyHash(c.deviceKey), stored.keyHash);
    const nonce = newNonce();
    const r = await prove(m.base, { deviceId: c.id, nonce, host: HOST });
    // The 32 raw digest bytes would be a different key: the app must use the hex text.
    const wrong = crypto.createHmac('sha256', crypto.createHash('sha256').update(c.deviceKey).digest()).update(`${nonce}\n${HOST}`).digest('base64url');
    assert.strictEqual(r.json.mac, expectProof(c.deviceKey, nonce, HOST));
    assert.notStrictEqual(r.json.mac, wrong);
  } finally { await m.close(); }
});

test('Host invariant: provision ingress never rewrites Host, so the Bridge binds the Host it received; a mismatch is 404', async () => {
  // hypermux-provision src/cloudflare.ts:27 buildIngress -> { hostname, service } with no originRequest.httpHostHeader:
  // cloudflared forwards the public hostname as Host. If that ever changes, this binding must be re-thought.
  const m = await mount();
  try {
    const c = await pairOne(m.base);
    const nonce = newNonce();
    const tunnel = { 'cf-connecting-ip': '203.0.113.9', 'x-forwarded-for': '203.0.113.9' };
    const relayed = await prove(m.base, { deviceId: c.id, nonce, host: HOST }, Object.assign({ host: 'other.example.test' }, tunnel));
    assert.deepStrictEqual([relayed.status, relayed.json], [404, { error: 'not_found' }], 'phone dialled HOST, Bridge received another Host');
    const origin = await prove(m.base, { deviceId: c.id, nonce, host: HOST }, Object.assign({ host: '127.0.0.1:8080' }, tunnel));
    assert.deepStrictEqual([origin.status, origin.json], [404, { error: 'not_found' }], 'a Host rewritten to the origin never matches');
    const ok = await prove(m.base, { deviceId: c.id, nonce, host: HOST }, tunnel);
    assert.strictEqual(ok.json.mac, expectProof(c.deviceKey, nonce, HOST));
  } finally { await m.close(); }
});

test('own limiter bucket: exhausting /prove (per source and global) never blocks a valid claim', async () => {
  const m = await mount();
  try {
    const { proveGlobalMax: g, proveSourceMax: s } = LIMITS.pairing;
    // All misses, all from loopback-tunnel sources, until both the per-source and the global caps fire.
    for (let n = 0, src = 0; n < g; src++) {
      for (let i = 0; i < s && n < g; i++, n++) {
        const r = await prove(m.base, { deviceId: 'abcdef012345', nonce: newNonce(), host: HOST }, { 'cf-connecting-ip': `203.0.113.${src}` });
        assert.strictEqual(r.status, 404);
      }
    }
    assert.strictEqual((await prove(m.base, { deviceId: 'abcdef012345', nonce: newNonce(), host: HOST })).status, 429, 'prove exhausted');
    const c = await pairOne(m.base);   // asserts claim 200 inside
    assert.ok(c.deviceKey && c.serverId);
  } finally { await m.close(); }
});

test('claim reply carries serverId next to deviceKey and id', async () => {
  const m = await mount();
  try {
    const c = await pairOne(m.base);
    assert.deepStrictEqual(Object.keys(c).sort(), ['deviceKey', 'followToken', 'id', 'serverId']);   // P48-S09 adds followToken
    assert.match(c.serverId, /^[0-9a-f]{24}$/);
    assert.strictEqual(c.serverId, m.pairing.serverId);
  } finally { await m.close(); }
});

test('prove with the right device answers { mac, serverId } and the app-side HMAC verifies', async () => {
  const m = await mount();
  try {
    const c = await pairOne(m.base);
    const nonce = newNonce();
    // The literal object the app sends; the device key is NOT in it.
    const body = { deviceId: c.id, nonce, host: HOST };
    const r = await prove(m.base, body);
    assert.strictEqual(r.status, 200, r.text);
    assert.deepStrictEqual(Object.keys(r.json).sort(), ['mac', 'serverId']);
    assert.strictEqual(r.json.serverId, c.serverId);
    assert.strictEqual(r.json.mac, expectProof(c.deviceKey, nonce, HOST));
    assert.ok(!JSON.stringify(body).includes(c.deviceKey));
    // A 16-byte nonce is the floor; Host is compared lowercased, port stripped.
    const n16 = crypto.randomBytes(16).toString('base64url');
    const r2 = await prove(m.base, { deviceId: c.id, nonce: n16, host: 'MAC.example.test' }, { host: 'mac.EXAMPLE.test:443' });
    assert.strictEqual(r2.status, 200, r2.text);
    assert.strictEqual(r2.json.mac, expectProof(c.deviceKey, n16, HOST));
    // A proof made for one host does not verify for another (a relay to another Mac fails).
    assert.notStrictEqual(r.json.mac, expectProof(c.deviceKey, nonce, 'other.example.test'));
  } finally { await m.close(); }
});

test('works through tunnel forwarding headers', async () => {
  const m = await mount();
  try {
    const c = await pairOne(m.base);
    const nonce = newNonce();
    const r = await prove(m.base, { deviceId: c.id, nonce, host: HOST },
      { 'x-forwarded-for': '203.0.113.7', 'cf-connecting-ip': '203.0.113.7', 'x-forwarded-proto': 'https' });
    assert.strictEqual(r.status, 200, r.text);
    assert.strictEqual(r.json.mac, expectProof(c.deviceKey, nonce, HOST));
  } finally { await m.close(); }
});

test('wrong deviceId, revoked device, host mismatch, malformed nonce, bad body: one identical 404', async () => {
  const m = await mount();
  try {
    const c = await pairOne(m.base);
    const other = await pairOne(m.base);
    m.pairing.revoke(other.id);
    const nonce = newNonce();
    const cases = {
      unknownId: [{ deviceId: 'abcdef012345', nonce, host: HOST }],
      revoked: [{ deviceId: other.id, nonce, host: HOST }],
      hostMismatch: [{ deviceId: c.id, nonce, host: 'other.example.test' }],
      headerMismatch: [{ deviceId: c.id, nonce, host: HOST }, { host: 'other.example.test' }],
      shortNonce: [{ deviceId: c.id, nonce: crypto.randomBytes(15).toString('base64url'), host: HOST }],
      longNonce: [{ deviceId: c.id, nonce: crypto.randomBytes(65).toString('base64url'), host: HOST }],
      notBase64url: [{ deviceId: c.id, nonce: crypto.randomBytes(32).toString('base64'), host: HOST }],
      paddedNonce: [{ deviceId: c.id, nonce: nonce + '=', host: HOST }],
      extraKey: [{ deviceId: c.id, nonce, host: HOST, deviceKey: c.deviceKey }],
      missingHost: [{ deviceId: c.id, nonce }],
      numberId: [{ deviceId: 12345, nonce, host: HOST }],
      notJson: ['not json'],
    };
    const seen = new Set();
    for (const [name, [body, headers]] of Object.entries(cases)) {
      m.clock.t += LIMITS.pairing.proveWindowMs;      // keep the limiter out of this case
      const r = await prove(m.base, body, headers);
      assert.strictEqual(r.status, 404, `${name}: ${r.text}`);
      seen.add(r.text);
    }
    assert.deepStrictEqual([...seen], [JSON.stringify({ error: 'not_found' })], 'every refusal has the same body');
  } finally { await m.close(); }
});

test('rate limit: per source, then a new source, then the window; tunnel source is cf-connecting-ip only behind loopback', async () => {
  const m = await mount();
  try {
    const c = await pairOne(m.base);
    const body = () => ({ deviceId: c.id, nonce: newNonce(), host: HOST });
    const max = LIMITS.pairing.proveSourceMax;
    for (let i = 0; i < max; i++) assert.strictEqual((await prove(m.base, body())).status, 200, `request ${i + 1}`);
    const over = await prove(m.base, body());
    assert.strictEqual(over.status, 429);
    assert.deepStrictEqual(over.json, { error: 'rate_limited' });
    // A different tunnel caller (loopback peer + cf-connecting-ip) has its own budget.
    assert.strictEqual((await prove(m.base, body(), { 'cf-connecting-ip': '203.0.113.8' })).status, 200);
    // Refusals count too: misses never buy extra tries.
    m.clock.t += LIMITS.pairing.proveWindowMs;
    for (let i = 0; i < max; i++) assert.strictEqual((await prove(m.base, { deviceId: 'abcdef012345', nonce: newNonce(), host: HOST })).status, 404);
    assert.strictEqual((await prove(m.base, body())).status, 429);
    m.clock.t += LIMITS.pairing.proveWindowMs;
    assert.strictEqual((await prove(m.base, body())).status, 200, 'window over');
  } finally { await m.close(); }
});

test('rate limit: a caller rotating sources hits the global cap', async () => {
  const m = await mount();
  try {
    const c = await pairOne(m.base);
    const { proveGlobalMax: g, proveSourceMax: s } = LIMITS.pairing;
    let n = 0;
    for (let src = 0; n < g; src++) {
      for (let i = 0; i < s && n < g; i++, n++) {
        const r = await prove(m.base, { deviceId: c.id, nonce: newNonce(), host: HOST }, { 'cf-connecting-ip': `203.0.113.${src}` });
        assert.strictEqual(r.status, 200, `request ${n + 1}`);
      }
    }
    assert.strictEqual((await prove(m.base, { deviceId: c.id, nonce: newNonce(), host: HOST }, { 'cf-connecting-ip': '198.51.100.1' })).status, 429);
  } finally { await m.close(); }
});

test('GET /api/pair/me needs a device key and returns exactly { deviceId, serverId, followToken }', async () => {
  const m = await mount();
  try {
    const c = await pairOne(m.base);
    const ok = await raw(m.base, 'GET', '/api/pair/me', { headers: { authorization: `Bearer ${c.deviceKey}` } });
    assert.strictEqual(ok.status, 200, ok.text);
    assert.deepStrictEqual(ok.json, { deviceId: c.id, serverId: c.serverId, followToken: c.followToken });
    const fwd = await raw(m.base, 'GET', '/api/pair/me', { headers: { 'x-app-token': c.deviceKey, host: HOST, 'x-forwarded-for': '203.0.113.7', 'cf-connecting-ip': '203.0.113.7' } });
    assert.deepStrictEqual(fwd.json, { deviceId: c.id, serverId: c.serverId, followToken: c.followToken }, 'through tunnel headers');
    assert.strictEqual((await raw(m.base, 'GET', '/api/pair/me')).status, 401, 'no credential');
    assert.strictEqual((await raw(m.base, 'GET', '/api/pair/me', { headers: { authorization: `Bearer ${TOKEN}` } })).status, 401, 'SERVER_TOKEN names no device');
    assert.strictEqual((await raw(m.base, 'GET', '/api/pair/me', { headers: { authorization: `Bearer ${c.deviceKey}x` } })).status, 401, 'wrong key');
    m.pairing.revoke(c.id);
    assert.strictEqual((await raw(m.base, 'GET', '/api/pair/me', { headers: { authorization: `Bearer ${c.deviceKey}` } })).status, 401, 'revoked key');
  } finally { await m.close(); }
});

test('GET /api/pair/me answers 503 server_id_unavailable when the server-id file is unreadable', async () => {
  const m = await mount();
  try {
    const c = await pairOne(m.base);    // claim before the id is read: serverId is read lazily
    const fresh = createPairing({ file: path.join(m.dir, 'devices.json'), idFile: m.dir, serverToken: TOKEN, log: { error() {} } });   // a directory: EISDIR
    const server = http.createServer((req, res) => fresh.handle(req, res, new URL(req.url, 'http://x')));
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    try {
      const r = await raw(`http://127.0.0.1:${server.address().port}`, 'GET', '/api/pair/me', { headers: { authorization: `Bearer ${c.deviceKey}` } });
      assert.strictEqual(r.status, 503);
      assert.deepStrictEqual(r.json, { error: 'server_id_unavailable' });
    } finally { await new Promise((r) => server.close(r)); }
  } finally { await m.close(); }
});

test('real server.js: prove and /me are reachable before the SERVER_TOKEN gate', async () => {
  const dir = tmp();
  const s = await bootServer({ env: { SERVER_TOKEN: TOKEN, DEVICES_FILE: path.join(dir, 'devices.json'), PUBLIC_URL: 'https://mux.example.test' } });
  try {
    const st = await call(s.base, 'POST', '/api/pair/start', { token: TOKEN });
    const c = (await call(s.base, 'POST', '/api/pair/claim', { body: { code: st.json.code, deviceName: 'phone' } })).json;
    assert.deepStrictEqual(Object.keys(c).sort(), ['deviceKey', 'followToken', 'id', 'serverId']);   // P48-S09 adds followToken
    const nonce = newNonce();
    const host = new URL(s.base).hostname;     // fetch sends Host 127.0.0.1:<port>; port is stripped
    const r = await call(s.base, 'POST', '/api/pair/prove', { body: { deviceId: c.id, nonce, host } });
    assert.strictEqual(r.status, 200, r.text);
    assert.deepStrictEqual(r.json, { mac: expectProof(c.deviceKey, nonce, host), serverId: c.serverId });
    const bad = await call(s.base, 'POST', '/api/pair/prove', { body: { deviceId: 'abcdef012345', nonce, host } });
    assert.deepStrictEqual([bad.status, bad.json], [404, { error: 'not_found' }]);
    const me = await call(s.base, 'GET', '/api/pair/me', { token: c.deviceKey });
    assert.deepStrictEqual([me.status, me.json], [200, { deviceId: c.id, serverId: c.serverId, followToken: c.followToken }]);
    assert.strictEqual((await call(s.base, 'GET', '/api/pair/me')).status, 401);
  } finally { await s.stop(); }
});
