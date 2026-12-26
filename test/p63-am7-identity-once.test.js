'use strict';
// p63 AM-7 (specs p63 § Stories AM-7): a phone paired by code before 351 has a key with no installId / hubDeviceId,
// so the Mac menu (remove by install id) cannot find it. On its first 351 start the app sends them once:
// POST /api/pair/me/identity { installId, hubDeviceId? } with its own device key. The Bridge writes them on THAT key's
// record only, only where the record has none yet; the Mac's remove by installId then revokes the old key (401).
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createPairing } = require('../lib/pairing');
const { call } = require('./helpers/server-boot');

const TOKEN = 'srv-token-for-tests';
const INSTALL = 'install-id-7';

async function mount() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p63-am7-'));
  const log = { error: () => undefined, warn: () => undefined, log: () => undefined, info: () => undefined };
  const pairing = createPairing({ file: path.join(dir, 'devices.json'), serverToken: TOKEN, publicUrl: 'https://mux.example.test', log });
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname.startsWith('/api/pair/')) return pairing.handle(req, res, u);
    res.writeHead(404); res.end();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const srv = { authorization: `Bearer ${TOKEN}` };
  // A pre-351 app: the claim body names only the code and the device name.
  const oldClaim = async () => {
    const s = await call(base, 'POST', '/api/pair/start', { headers: srv });
    assert.strictEqual(s.status, 200, JSON.stringify(s.json));
    const c = await call(base, 'POST', '/api/pair/claim', { body: { code: s.json.code, deviceName: 'Sean iPhone' } });
    assert.strictEqual(c.status, 200, JSON.stringify(c.json));
    return c.json;
  };
  const identity = (key, body) => call(base, 'POST', '/api/pair/me/identity', { headers: key ? { authorization: `Bearer ${key}` } : {}, body });
  const me = (key) => call(base, 'GET', '/api/pair/me', { headers: { authorization: `Bearer ${key}` } });
  const del = (id) => call(base, 'DELETE', `/api/pair/devices/${encodeURIComponent(id)}`, { headers: srv });
  const stored = (id) => JSON.parse(fs.readFileSync(path.join(dir, 'devices.json'), 'utf8')).devices.find((d) => d.id === id);
  return { oldClaim, identity, me, del, stored, close: () => new Promise((r) => server.close(r)) };
}

test('AM-7 #1: a pre-351 code key gets installId + hubDeviceId from one start; the Mac remove by installId then kills it (401)', async () => {
  const m = await mount();
  try {
    const old = await m.oldClaim();
    assert.strictEqual(m.stored(old.id).installId, undefined, 'pre-351 record has no install id');
    const r = await m.identity(old.deviceKey, { installId: INSTALL, hubDeviceId: 'hubrow-7' });
    assert.strictEqual(r.status, 200, JSON.stringify(r.json));
    assert.deepStrictEqual(r.json, { ok: true, installId: INSTALL, hubDeviceId: 'hubrow-7' });
    const rec = m.stored(old.id);
    assert.strictEqual(rec.installId, INSTALL);
    assert.strictEqual(rec.hubDeviceId, 'hubrow-7');
    assert.ok(!rec.ownerSub, 'a name only: plan binding still needs /api/pair/bind proof');
    assert.strictEqual((await m.me(old.deviceKey)).status, 200);
    const d = await m.del(INSTALL);
    assert.strictEqual(d.status, 200, JSON.stringify(d.json));
    assert.strictEqual(d.json.revoked, 1);
    assert.strictEqual((await m.me(old.deviceKey)).status, 401, 'old key refused after the Mac-side remove');
  } finally { await m.close(); }
});

test('AM-7 #2: only when the record has none yet: same value 200 (idempotent), another value 409 already_set, record kept', async () => {
  const m = await mount();
  try {
    const old = await m.oldClaim();
    assert.strictEqual((await m.identity(old.deviceKey, { installId: INSTALL })).status, 200);
    const same = await m.identity(old.deviceKey, { installId: INSTALL });
    assert.strictEqual(same.status, 200, JSON.stringify(same.json));
    const other = await m.identity(old.deviceKey, { installId: 'install-other' });
    assert.strictEqual(other.status, 409, JSON.stringify(other.json));
    assert.deepStrictEqual(other.json, { error: 'already_set' });
    assert.strictEqual(m.stored(old.id).installId, INSTALL);
  } finally { await m.close(); }
});

test('AM-7 #3: never for another device: no key or SERVER_TOKEN 401; a key writes its own record only; a hubDeviceId another key holds is not taken', async () => {
  const m = await mount();
  try {
    assert.strictEqual((await m.identity(null, { installId: INSTALL })).status, 401);
    assert.strictEqual((await m.identity(TOKEN, { installId: INSTALL })).status, 401);
    const a = await m.oldClaim();
    const b = await m.oldClaim();
    assert.strictEqual((await m.identity(a.deviceKey, { installId: 'install-a', hubDeviceId: 'hubrow-a' })).status, 200);
    const rb = await m.identity(b.deviceKey, { installId: 'install-b', hubDeviceId: 'hubrow-a' });
    assert.strictEqual(rb.status, 200, JSON.stringify(rb.json));
    assert.deepStrictEqual(rb.json, { ok: true, installId: 'install-b', hubDeviceId: null });
    assert.strictEqual(m.stored(a.id).installId, 'install-a');
    assert.strictEqual(m.stored(a.id).hubDeviceId, 'hubrow-a');
    assert.strictEqual(m.stored(b.id).installId, 'install-b');
    assert.strictEqual(m.stored(b.id).hubDeviceId, undefined, 'one key per hubDeviceId');
  } finally { await m.close(); }
});

test('AM-7 #4: an install the Mac already removed (tombstone) loses this old key too: 401 device_removed', async () => {
  const m = await mount();
  try {
    const a = await m.oldClaim();
    const b = await m.oldClaim();
    assert.strictEqual((await m.identity(a.deviceKey, { installId: INSTALL })).status, 200);
    assert.strictEqual((await m.del(INSTALL)).status, 200);
    const r = await m.identity(b.deviceKey, { installId: INSTALL });
    assert.strictEqual(r.status, 401, JSON.stringify(r.json));
    assert.deepStrictEqual(r.json, { reason: 'device_removed' });
    assert.strictEqual((await m.me(b.deviceKey)).status, 401, 'the old key is revoked');
  } finally { await m.close(); }
});

test('AM-7 #5: a body without a string installId is 400 and changes nothing', async () => {
  const m = await mount();
  try {
    const old = await m.oldClaim();
    for (const body of [{}, { installId: '' }, { installId: 7 }, { installId: INSTALL, hubDeviceId: 7 }]) {
      assert.strictEqual((await m.identity(old.deviceKey, body)).status, 400, JSON.stringify(body));
    }
    assert.strictEqual(m.stored(old.id).installId, undefined);
  } finally { await m.close(); }
});
