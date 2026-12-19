'use strict';
// p57 H4: tunnel check (GET https://<host>/healthz with a fake fetch) and push check (newest Expo batch).
// Example values only: no real host, no real token, no network call.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createHealth, tunnelCheck, pushCheck, tunnelHostOf } = require('../lib/health');
const expoPush = require('../lib/expo-push');

const HOST = 'mac-1.example.test';
const TOKEN = 'ExponentPushToken[exampleTOKEN123]';   // fake, test-only
const fakeFetch = (status, seen) => async (url, init) => { if (seen) seen.push({ url, init }); return { status, body: null }; };
const noLeak = (c) => {
  const s = JSON.stringify(c);
  assert.ok(!s.includes(HOST), `host leaked: ${s}`);
  assert.ok(!s.includes('exampleTOKEN123'), `token leaked: ${s}`);
};

test('tunnel: 200 = ok, GET https://<host>/healthz', async () => {
  const seen = [];
  const c = await tunnelCheck({ tunnelHost: () => HOST, fetch: fakeFetch(200, seen), tunnelTimeoutMs: 1000 });
  assert.deepEqual([c.state, c.fix], ['ok', null]);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, `https://${HOST}/healthz`);
  assert.equal(seen[0].init.method, 'GET');
  noLeak(c);
});

test('tunnel: 530 (no connector, 1033) = broken, generic reason, fix auto with a restart, steps without', async () => {
  const a = await tunnelCheck({ tunnelHost: HOST, fetch: fakeFetch(530), tunnelRestart: async () => true });
  assert.deepEqual([a.state, a.reason, a.fix], ['broken', 'Remote access is not reachable', 'auto']);
  noLeak(a);
  const s = await tunnelCheck({ tunnelHost: HOST, fetch: fakeFetch(530) });
  assert.deepEqual([s.state, s.fix], ['broken', 'steps']);
});

test('tunnel: a fetch that never answers = broken at the timeout (own timer, not only the signal)', async () => {
  const t0 = Date.now();
  const c = await tunnelCheck({ tunnelHost: HOST, fetch: () => new Promise(() => {}), tunnelTimeoutMs: 50 });
  assert.equal(c.state, 'broken');
  assert.equal(c.reason, 'Remote access is not reachable');
  assert.ok(Date.now() - t0 < 2000);
  noLeak(c);
  const thrown = await tunnelCheck({ tunnelHost: HOST, fetch: async () => { throw new Error(`getaddrinfo ENOTFOUND ${HOST}`); } });
  assert.equal(thrown.state, 'broken');
  noLeak(thrown);
});

test('tunnel: no host configured = ok "not used", no fetch', async () => {
  let calls = 0;
  const f = async () => { calls++; return { status: 200 }; };
  for (const tunnelHost of [undefined, null, () => null, async () => null]) {
    const c = await tunnelCheck({ tunnelHost, fetch: f });
    assert.deepEqual([c.state, c.reason, c.fix], ['ok', 'not used', null]);
  }
  assert.equal(calls, 0);
});

test('tunnelHostOf: https host only; loopback, http and junk = no tunnel', () => {
  assert.equal(tunnelHostOf(`https://${HOST}`), HOST);
  assert.equal(tunnelHostOf(`https://${HOST}/x`), HOST);
  for (const v of ['', undefined, 'http://mac-1.example.test', 'https://127.0.0.1:8080', 'https://localhost', 'https://[::1]', 'not a url']) {
    assert.equal(tunnelHostOf(v), null, String(v));
  }
});

test('fix("tunnel"): restarts once, then waits out the cooldown; no restart dep = no automatic fix', async () => {
  let t = 1000; let restarts = 0;
  const h = createHealth({ now: () => t, tunnelRestart: async () => { restarts++; return true; }, tunnelFixCooldownMs: 600000 });
  assert.deepEqual(await h.fix('tunnel'), { ok: true, reason: 'remote access restarted' });
  t += 1000;
  assert.equal((await h.fix('tunnel')).ok, false);
  t += 600000;
  assert.equal((await h.fix('tunnel')).ok, true);
  assert.equal(restarts, 2);
  assert.equal((await createHealth({}).fix('tunnel')).ok, false);
  assert.equal((await h.fix('cmux')).ok, false);
});

// ---- push: lib/expo-push.js keeps the newest batch; lib/health.js pushCheck reads it ----
const expoAnswer = (tickets) => async () => ({ ok: true, status: 200, json: async () => ({ data: tickets }) });
const credTicket = { status: 'error', message: `Could not find APNs credentials for ${TOKEN} (example app)`, details: { error: 'InvalidCredentials' } };

test('push: a batch with InvalidCredentials = warn "Phone alerts are not set up for this app", fix steps; no token anywhere', async () => {
  const r = await expoPush.sendExpo([TOKEN, 'ExpoPushToken[other1]'], { title: 't' }, { fetchImpl: expoAnswer([credTicket, { status: 'ok' }]) });
  assert.equal(r[0].error, 'InvalidCredentials');
  assert.ok(r[0].message && !r[0].message.includes('exampleTOKEN123'), 'message is kept, token-free');
  const b = expoPush.lastBatch();
  assert.deepEqual([b.ok, b.failed, b.credential, b.error], [1, 1, 1, 'InvalidCredentials']);
  assert.match(b.message, /Could not find APNs credentials/);
  assert.ok(!JSON.stringify(b).includes('exampleTOKEN123'), 'batch summary has no token');
  const c = pushCheck({ pushLast: expoPush.lastBatch });
  assert.deepEqual([c.state, c.reason, c.fix], ['warn', 'Phone alerts are not set up for this app', 'steps']);
  noLeak(c);
  const m = await expoPush.sendExpo([TOKEN], { title: 't' }, { fetchImpl: expoAnswer([{ status: 'error', message: 'sender mismatch', details: { error: 'MismatchSenderId' } }]) });
  assert.equal(m[0].error, 'MismatchSenderId');
  assert.equal(pushCheck({ pushLast: expoPush.lastBatch }).state, 'warn');
});

test('push: all ok = ok; the NEWEST batch decides (an old credential error clears)', async () => {
  await expoPush.sendExpo([TOKEN], { title: 't' }, { fetchImpl: expoAnswer([credTicket]) });
  assert.equal(pushCheck({ pushLast: expoPush.lastBatch }).state, 'warn');
  await expoPush.sendExpo([TOKEN], { title: 't' }, { fetchImpl: expoAnswer([{ status: 'ok', id: 'x' }]) });
  const c = pushCheck({ pushLast: expoPush.lastBatch });
  assert.deepEqual([c.state, c.fix], ['ok', null]);
  noLeak(c);
});

test('push: nothing sent yet = ok; a non-credential failure (timeout) stays ok; no pushLast dep = no row', async () => {
  assert.equal(pushCheck({ pushLast: () => null }).state, 'ok');
  await expoPush.sendExpo([TOKEN], { title: 't' }, { fetchImpl: async () => { const e = new Error('x'); e.name = 'AbortError'; throw e; } });
  const c = pushCheck({ pushLast: expoPush.lastBatch });
  assert.equal(c.state, 'ok');
  assert.match(c.reason, /1 failed/);
  assert.equal(pushCheck({}), null);
  const h = createHealth({ checks: [pushCheck], pushLast: expoPush.lastBatch, now: () => 5 });
  const [row] = await h.run();
  assert.deepEqual([row.id, row.since], ['push', 5]);
});

test('alerts log: Expo per-ticket message is logged next to details.error, token-free', async () => {
  const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
  const { createAlerts } = require('../lib/alerts');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p57h4-'));
  const errors = [];
  const log = { log() {}, error: (s) => errors.push(String(s)) };
  const a = createAlerts({ machines: [], bridge: async () => ({}), file: path.join(dir, 'push.json'), log, isDevice: () => true,
    fetchImpl: expoAnswer([credTicket]) });
  assert.ok(typeof a.registerExpo === 'function', 'registerExpo exists');
  a.registerExpo({ token: TOKEN, installationId: 'inst-1' });
  try { await a.notify({ title: 't', body: 'b' }); } finally { a.stop(); }
  const line = errors.find((e) => e.includes('expo send failed')) || '';
  assert.match(line, /InvalidCredentials message="Could not find APNs credentials/);
  assert.ok(!line.includes('exampleTOKEN123'));
});
