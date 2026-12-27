'use strict';
// p63 AM-9 (story_list.json AM-9): the Mac menu "Devices on your plan" lists the union of hub rows and this Mac's keys.
// A phone paired by CODE only has no hub row; the menu finds it in GET /api/pair/devices (SERVER_TOKEN) and removes it
// with DELETE /api/pair/devices/:id, the same core route as a hub row's key. Criterion 1: it is listed with the fields
// the Swift menu reads (id, deviceName, createdAt ms, installId, no hubDeviceId) and the remove kills its key (401).
// Criterion 2: its key on another Mac of the account dies on that Mac's next plan refresh (hub mark by install id, AM-8).
// Two real cores (pairing + plan-policy + hub client) against one in-memory hub; no hub device row exists at any point.
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createPairing } = require('../lib/pairing');
const { createPolicy, createHubClient } = require('../lib/plan-policy');
const { call } = require('./helpers/server-boot');

const TOKEN = 'srv-token-for-tests';
const OWNER = 'owner-sub-A';
const quiet = { error() {}, warn() {}, log() {} };
const ok = (res, data) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ success: true, data })); };

async function mountHub(clock) {
  const marks = new Map();    // app install id -> revokedAt ISO
  const root = '/api/v1/apps/hyprmux';
  const hub = http.createServer((req, res) => {
    const p = req.url;
    if (p === root + '/plans') return ok(res, { enforced: false });
    if (p === root + '/entitlement') return ok(res, { enforced: false, entitlement: null });
    if (req.headers.authorization !== 'Bearer owner-token') { res.writeHead(401); return res.end(); }
    if (req.method === 'GET' && p === root + '/devices') return ok(res, { devices: [] });       // code-paired: no hub row
    if (req.method === 'GET' && p === root + '/devices/revoked') return ok(res, [...marks].map(([deviceId, revokedAt]) => ({ deviceId, revokedAt })));
    const m = /^\/api\/v1\/apps\/hyprmux\/devices\/([^/]+)\/revoke$/.exec(p);
    if (req.method === 'POST' && m) { marks.set(decodeURIComponent(m[1]), new Date(clock.t).toISOString()); return ok(res, { revoked: true }); }
    res.writeHead(404); return res.end();
  });
  await new Promise((r) => hub.listen(0, '127.0.0.1', r));
  return { hubBase: `http://127.0.0.1:${hub.address().port}`, marks, close: () => new Promise((r) => hub.close(r)) };
}

async function mountMac(hub, clock) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p63-am9-'));
  fs.writeFileSync(path.join(dir, 'owner.json'), JSON.stringify({ ownerSub: OWNER, ownerEpoch: 3 }));
  fs.writeFileSync(path.join(dir, 'hub-access-token'), JSON.stringify({ ownerSub: OWNER, ownerEpoch: 3, accessToken: 'owner-token' }));
  const policy = createPolicy({ stateDir: dir, log: quiet, hub: createHubClient({ base: hub.hubBase }) });
  const pairing = createPairing({ file: path.join(dir, 'devices.json'), serverToken: TOKEN, publicUrl: 'https://mux.example.test',
    now: () => clock.t, log: quiet, policy });
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname.startsWith('/api/pair/')) return pairing.handle(req, res, u);
    res.writeHead(404); res.end();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const auth = { headers: { authorization: `Bearer ${TOKEN}` } };
  return {
    policy,
    codePhone: (name, installId) => { const s = pairing.start(); return pairing.claim(s.code, name, { installId }); },
    menuList: async () => (await call(base, 'GET', '/api/pair/devices', auth)).json.devices,
    del: (id) => call(base, 'DELETE', `/api/pair/devices/${encodeURIComponent(id)}`, auth),
    me: async (key) => (await call(base, 'GET', '/api/pair/me', { headers: { authorization: `Bearer ${key}` } })).status,
    close: () => new Promise((r) => server.close(r)),
  };
}

test('p63 AM-9 a code-only phone is in the menu list data, its remove kills its key here (401) and on the other Mac at its next refresh', async () => {
  const clock = { t: 1_700_000_000_000 };
  const hub = await mountHub(clock);
  const a = await mountMac(hub, clock);
  const b = await mountMac(hub, clock);
  try {
    const ka = a.codePhone("Sean's iPhone", 'install-code-1');
    const kb = b.codePhone("Sean's iPhone", 'install-code-1');
    const other = b.codePhone('iPad', 'install-code-2');
    clock.t += 1000;

    // Criterion 1: listed with what the Swift menu reads (LoopbackServer.localDevices -> DeviceList.merge).
    const row = (await a.menuList()).find((d) => d.id === ka.id);
    assert.ok(row, 'the code-only phone is in the menu list data');
    assert.deepStrictEqual([row.deviceName, typeof row.createdAt, row.installId, 'hubDeviceId' in row],
      ["Sean's iPhone", 'number', 'install-code-1', false], JSON.stringify(row));

    const r = await a.del(row.id);
    assert.deepStrictEqual([r.status, r.json.revoked, r.json.hub], [200, 1, 'marked'], JSON.stringify(r.json));
    assert.strictEqual(await a.me(ka.deviceKey), 401, 'its key on this Mac is dead');
    assert.ok(!(await a.menuList()).some((d) => d.id === ka.id), 'gone from the menu list');
    assert.ok(hub.marks.has('install-code-1'), 'hub mark set by install id');

    // Criterion 2: the other Mac's key for the same install dies on its next plan refresh; another phone stays.
    assert.strictEqual(await b.me(kb.deviceKey), 200, 'Mac B key alive before its refresh');
    assert.strictEqual(await b.policy.refresh(), true);
    assert.strictEqual(await b.me(kb.deviceKey), 401, 'Mac B key 401 after one refresh');
    assert.strictEqual(await b.me(other.deviceKey), 200, 'another phone on Mac B untouched');
  } finally { await Promise.all([a.close(), b.close(), hub.close()]); }
});
