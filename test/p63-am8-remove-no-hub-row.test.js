'use strict';
// p63 AM-8 gap (captain 098445ff, x-release-captain-109): a phone paired by CODE has an installId but no hub device row,
// so the 0.6.62 hub mark (DELETE /devices/{row}) had nothing to delete and the other Macs never saw a revoke mark.
// Now a remove of such a phone calls hub POST /api/v1/apps/{slug}/devices/{installId}/revoke (owner bearer, best effort,
// logged), which sets the mark every Mac of the account reads (GET /devices/revoked).
// Entry point: the Bridge menu route DELETE /api/pair/devices/:id (SERVER_TOKEN), real plan-policy + real hub client.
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
const send = (res, status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };

async function mount({ revokeStatus = 200 } = {}) {
  const calls = [];        // every owner-token hub call: 'METHOD path auth'
  const root = '/api/v1/apps/hyprmux';
  const hub = http.createServer((req, res) => {
    const p = req.url;
    if (p === root + '/plans') return send(res, 200, { success: true, data: { enforced: false } });
    if (p === root + '/entitlement') return send(res, 200, { success: true, data: { enforced: false, entitlement: null } });
    calls.push(req.method + ' ' + p + ' ' + req.headers.authorization);
    if (req.headers.authorization !== 'Bearer owner-token') return send(res, 401, { success: false });
    if (req.method === 'GET' && p === root + '/devices') return send(res, 200, { success: true, data: { devices: [] } });   // no hub row
    if (req.method === 'POST' && /\/devices\/[^/]+\/revoke$/.test(p)) {
      return revokeStatus === 200 ? send(res, 200, { success: true, data: { revoked: true } }) : send(res, revokeStatus, { success: false, error: { code: 'INTERNAL' } });
    }
    return send(res, 404, { success: false, error: { code: 'NOT_FOUND' } });
  });
  await new Promise((r) => hub.listen(0, '127.0.0.1', r));
  hub.unref();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p63-am8-norow-'));
  fs.writeFileSync(path.join(dir, 'owner.json'), JSON.stringify({ ownerSub: OWNER, ownerEpoch: 3 }));
  fs.writeFileSync(path.join(dir, 'hub-access-token'), JSON.stringify({ ownerSub: OWNER, ownerEpoch: 3, accessToken: 'owner-token' }));
  const policy = createPolicy({ stateDir: dir, log: quiet, hub: createHubClient({ base: `http://127.0.0.1:${hub.address().port}` }) });
  const pairing = createPairing({ file: path.join(dir, 'devices.json'), serverToken: TOKEN, publicUrl: 'https://mux.example.test', log: quiet, policy });
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname.startsWith('/api/pair/')) return pairing.handle(req, res, u);
    res.writeHead(404); res.end();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  // A phone paired by code: the claim names its installId, and it has no hub device row.
  const codePhone = (extra) => { const s = pairing.start(); return pairing.claim(s.code, 'phone', extra); };
  const del = (id) => call(base, 'DELETE', `/api/pair/devices/${encodeURIComponent(id)}`, { headers: { authorization: `Bearer ${TOKEN}` } });
  const me = (key) => call(base, 'GET', '/api/pair/me', { headers: { authorization: `Bearer ${key}` } });
  return { codePhone, del, me, calls, close: () => Promise.all([new Promise((r) => server.close(r)), new Promise((r) => hub.close(r))]) };
}

test('p63 AM-8 NR #1 remove of a code-paired phone (installId, no hub row) -> hub POST /devices/{installId}/revoke with the owner bearer', async () => {
  const m = await mount();
  try {
    const p = m.codePhone({ installId: 'install-nr-1' });
    const r = await m.del(p.id);
    assert.strictEqual(r.status, 200, JSON.stringify(r.json));
    assert.deepStrictEqual([r.json.revoked, r.json.hub], [1, 'marked']);
    assert.ok(m.calls.includes('POST /api/v1/apps/hyprmux/devices/install-nr-1/revoke Bearer owner-token'), JSON.stringify(m.calls));
    assert.strictEqual((await m.me(p.deviceKey)).status, 401, 'the key dies on this Mac');
  } finally { await m.close(); }
});

test('p63 AM-8 NR #2 hub revoke fails -> logged best effort: hub "failed", the local remove still holds', async () => {
  const m = await mount({ revokeStatus: 500 });
  try {
    const p = m.codePhone({ installId: 'install-nr-2' });
    const r = await m.del('install-nr-2');
    assert.strictEqual(r.status, 200, JSON.stringify(r.json));
    assert.strictEqual(r.json.hub, 'failed');
    assert.strictEqual((await m.me(p.deviceKey)).status, 401);
  } finally { await m.close(); }
});

test('p63 AM-8 NR #3 a key with no installId and no hub row -> no revoke call (nothing names the install)', async () => {
  const m = await mount();
  try {
    const p = m.codePhone({});
    const r = await m.del(p.id);
    assert.strictEqual(r.status, 200, JSON.stringify(r.json));
    assert.ok(!m.calls.some((c) => /\/devices\/[^/]+\/revoke /.test(c)), JSON.stringify(m.calls));
  } finally { await m.close(); }
});
