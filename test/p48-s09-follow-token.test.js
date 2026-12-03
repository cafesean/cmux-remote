'use strict';
// P48-S09 (HMX-200): the per-Mac follow token. 32 random bytes base64url in `follow-token` next to devices.json (0600),
// minted once (absent file only), returned on claim and GET /api/pair/me, rotated on every device revoke. An unreadable
// file is unknown: never re-minted or overwritten except by an explicit rotation. Example values only.
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createPairing } = require('../lib/pairing');

const TOKEN = 'srv-token-for-tests';
const quiet = { error() {}, info() {} };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'p48s09-'));

async function mount(dir, extra = {}) {
  const pairing = createPairing({ file: path.join(dir, 'devices.json'), serverToken: TOKEN, publicUrl: 'https://mux.example.test', log: quiet, ...extra });
  const server = http.createServer((req, res) => pairing.handle(req, res, new URL(req.url, 'http://x')));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  // http.request, not fetch: fetch adds sec-fetch-* headers the web-page guard refuses.
  const call = (method, p, { key, body } = {}) => new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const headers = { ...(key ? { authorization: `Bearer ${key}` } : {}), ...(data ? { 'content-type': 'application/json' } : {}) };
    const r = http.request({ host: '127.0.0.1', port: server.address().port, method, path: p, headers }, (res) => {
      let t = ''; res.setEncoding('utf8'); res.on('data', (d) => { t += d; });
      res.on('end', () => { let json = null; try { json = JSON.parse(t); } catch (_) {} resolve({ status: res.statusCode, json }); });
    });
    r.on('error', reject); r.end(data || undefined);
  });
  const pair = async () => {
    const s = await call('POST', '/api/pair/start', { key: TOKEN });
    const c = await call('POST', '/api/pair/claim', { body: { code: s.json.code, deviceName: 'phone' } });
    assert.strictEqual(c.status, 200);
    return c.json;
  };
  return { pairing, call, pair, close: () => new Promise((r) => server.close(r)) };
}

test('minted once (0600, 32 bytes base64url), survives a restart, same token on claim and /me', async () => {
  const dir = tmp();
  const a = await mount(dir);
  let first;
  try {
    const c = await a.pair();
    first = c.followToken;
    assert.match(first, /^[A-Za-z0-9_-]{43}$/);
    assert.strictEqual(Buffer.from(first, 'base64url').length, 32);
    const f = path.join(dir, 'follow-token');
    assert.strictEqual(fs.readFileSync(f, 'utf8').trim(), first);
    assert.strictEqual(fs.statSync(f).mode & 0o777, 0o600);
    const me = await a.call('GET', '/api/pair/me', { key: c.deviceKey });
    assert.strictEqual(me.json.followToken, first);
  } finally { await a.close(); }
  const b = await mount(dir);                 // restart
  try { assert.strictEqual((await b.pair()).followToken, first); } finally { await b.close(); }
});

test('an unreadable or garbled follow-token file is never re-minted or overwritten; devices get null', async () => {
  const dir = tmp();
  const f = path.join(dir, 'follow-token');
  fs.writeFileSync(f, 'not a token!\n', { mode: 0o600 });
  const a = await mount(dir);
  try {
    const c = await a.pair();
    assert.strictEqual(c.followToken, null);
    assert.strictEqual((await a.call('GET', '/api/pair/me', { key: c.deviceKey })).json.followToken, null);
    assert.strictEqual(fs.readFileSync(f, 'utf8'), 'not a token!\n', 'kept as is');
  } finally { await a.close(); }
  const dir2 = tmp();
  fs.mkdirSync(path.join(dir2, 'follow-token'));   // EISDIR: unreadable
  const b = await mount(dir2);
  try {
    assert.strictEqual((await b.pair()).followToken, null);
    assert.ok(fs.statSync(path.join(dir2, 'follow-token')).isDirectory(), 'not replaced');
  } finally { await b.close(); }
});

test('every device revoke rotates the token (write-then-rename, 0600); remaining devices read the new one on /me', async () => {
  const dir = tmp();
  const a = await mount(dir);
  try {
    const keep = await a.pair();
    const gone = await a.pair();
    const before = keep.followToken;
    const del = await a.call('DELETE', `/api/pair/devices/${encodeURIComponent(gone.id)}`, { key: TOKEN });
    assert.strictEqual(del.status, 200);
    const after = (await a.call('GET', '/api/pair/me', { key: keep.deviceKey })).json.followToken;
    assert.match(after, /^[A-Za-z0-9_-]{43}$/);
    assert.notStrictEqual(after, before);
    assert.strictEqual(fs.statSync(path.join(dir, 'follow-token')).mode & 0o777, 0o600);
    assert.deepStrictEqual(fs.readdirSync(dir).filter((n) => n.includes('.tmp') || n.includes('.mint')), [], 'no temp left');
    // a 404 revoke (no such device) rotates nothing
    assert.strictEqual((await a.call('DELETE', '/api/pair/devices/nope', { key: TOKEN })).status, 404);
    assert.strictEqual((await a.call('GET', '/api/pair/me', { key: keep.deviceKey })).json.followToken, after);
  } finally { await a.close(); }
});

test('a rotation by another process (the Swift Bridge) is served at once: read per request, never cached', async () => {
  const dir = tmp();
  const a = await mount(dir);
  try {
    const c = await a.pair();
    const next = 'B'.repeat(43);
    fs.writeFileSync(path.join(dir, 'follow-token'), `${next}\n`, { mode: 0o600 });
    assert.strictEqual((await a.call('GET', '/api/pair/me', { key: c.deviceKey })).json.followToken, next);
  } finally { await a.close(); }
});
