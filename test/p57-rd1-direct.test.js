'use strict';
// p57 RD1: a paired device's record (GET /api/pair/me, the claim reply) carries
// direct: [{ kind: 'tailscale', host }] (R4: no port; the door is on demand and its port comes only in the lan-ticket
// mint reply) whenever the direct path is on and `tailscale status --json` says logged in. Off / not installed /
// logged out / timeout = no `direct` key.
// Fake tailscale exec only; every host and address here is an example (example.test, 100.64.0.0/10 docs range use).
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createPairing } = require('../lib/pairing');
const { createTailscaleReach, hostsFromStatus, defaultExec, cgnat, LIMITS } = require('../lib/tailscale-reach');

const TOKEN = 'srv-token-for-tests';
const quiet = { info() {}, error() {} };

const loggedIn = {
  BackendState: 'Running',
  CurrentTailnet: { MagicDNSEnabled: true },
  Self: { DNSName: 'mac-one.tailnet-example.ts.net.', TailscaleIPs: ['100.101.102.103', 'fd7a:115c:a1e0::1'] },
};
const loggedOut = { BackendState: 'NeedsLogin', Self: { DNSName: '', TailscaleIPs: [] } };
const ok = (status) => () => Promise.resolve({ stdout: JSON.stringify(status) });

function raw(base, method, p, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(base);
    const h = Object.assign({}, headers);
    const data = body === undefined ? null : JSON.stringify(body);
    if (data !== null) h['content-type'] = 'application/json';
    const r = http.request({ host: u.hostname, port: u.port, method, path: p, headers: h }, (res) => {
      let text = ''; res.setEncoding('utf8');
      res.on('data', (d) => { text += d; });
      res.on('end', () => { let json = null; try { json = JSON.parse(text); } catch (_) {} resolve({ status: res.statusCode, json }); });
    });
    r.on('error', reject); r.end(data === null ? undefined : data);
  });
}

async function mount(reach) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p57rd1-'));
  const pairing = createPairing({ file: path.join(dir, 'devices.json'), serverToken: TOKEN, publicUrl: 'https://mux.example.test',
    log: quiet, direct: () => reach.entries() });
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname.startsWith('/api/pair/')) return pairing.handle(req, res, u);
    res.writeHead(404); res.end();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { base: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) };
}

async function pairAndMe(base) {
  const s = await raw(base, 'POST', '/api/pair/start', { headers: { authorization: `Bearer ${TOKEN}` } });
  const c = await raw(base, 'POST', '/api/pair/claim', { body: { code: s.json.code, deviceName: 'phone' } });
  assert.strictEqual(c.status, 200);
  const me = await raw(base, 'GET', '/api/pair/me', { headers: { authorization: `Bearer ${c.json.deviceKey}` } });
  assert.strictEqual(me.status, 200);
  return { claim: c.json, me: me.json };
}

test('logged in + direct path on -> claim and /me carry the tailscale entries, no port (MagicDNS name first, then 100.x)', async () => {
  const reach = createTailscaleReach({ exec: ok(loggedIn), enabled: () => true, log: quiet });
  await reach.refresh();
  const m = await mount(reach);
  try {
    const { claim, me } = await pairAndMe(m.base);
    const want = [{ kind: 'tailscale', host: 'mac-one.tailnet-example.ts.net' },
      { kind: 'tailscale', host: '100.101.102.103' }];
    assert.deepStrictEqual(claim.direct, want);
    assert.deepStrictEqual(me.direct, want);
  } finally { await m.close(); }
});

for (const [name, exec] of [
  ['not installed', () => Promise.resolve(null)],
  ['logged out', ok(loggedOut)],
  ['timeout', () => Promise.reject(Object.assign(new Error('timed out'), { killed: true, signal: 'SIGKILL' }))],
  ['exec failed', () => Promise.reject(new Error('failed to connect to local tailscaled'))],
  ['bad output', () => Promise.resolve({ stdout: 'not json' })],
]) {
  test(`${name} -> no direct key in claim or /me`, async () => {
    const reach = createTailscaleReach({ exec, enabled: () => true, log: quiet });
    await reach.refresh();
    const m = await mount(reach);
    try {
      const { claim, me } = await pairAndMe(m.base);
      assert.ok(!('direct' in claim), JSON.stringify(claim));
      assert.ok(!('direct' in me), JSON.stringify(me));
    } finally { await m.close(); }
  });
}

test('direct path off (no state dir or no SERVER_TOKEN) -> no entry and tailscale is never run', async () => {
  let runs = 0;
  const reach = createTailscaleReach({ exec: () => { runs++; return ok(loggedIn)(); }, enabled: () => false, log: quiet });
  await reach.prime();
  assert.deepStrictEqual(reach.entries(), []);
  assert.strictEqual(runs, 0);
  const m = await mount(reach);
  try {
    const { me } = await pairAndMe(m.base);
    assert.ok(!('direct' in me));
    assert.strictEqual(runs, 0);
  } finally { await m.close(); }
});

test('exec is bounded by LIMITS, single-flight, and cached for tailscaleCacheMs', async () => {
  const clock = { t: 1_000_000 };
  const seen = [];
  let release;
  const reach = createTailscaleReach({ now: () => clock.t, enabled: () => true, log: quiet,
    exec: (o) => { seen.push(o); return new Promise((r) => { release = () => r({ stdout: JSON.stringify(loggedIn) }); }); } });
  assert.deepStrictEqual(reach.entries(), []);      // first read starts the refresh, answers the empty cache
  reach.entries(); reach.refresh();                  // in flight: no second exec
  assert.strictEqual(seen.length, 1);
  assert.strictEqual(seen[0].timeoutMs, LIMITS.tailscaleExecTimeoutMs);
  assert.ok(Number.isInteger(seen[0].maxBytes) && seen[0].maxBytes > 0);
  release(); await reach.refresh();
  assert.strictEqual(reach.entries().length, 2);
  clock.t += LIMITS.tailscaleCacheMs - 1; reach.entries();
  assert.strictEqual(seen.length, 1);                // still fresh
  clock.t += 1; reach.entries();
  assert.strictEqual(seen.length, 2);                // stale -> one refresh
});

test('a failed read retries after tailscaleErrorRetryMs, not tailscaleCacheMs; a good read is cached again', async () => {
  const clock = { t: 2_000_000 };
  let runs = 0;
  let fail = true;
  const reach = createTailscaleReach({ now: () => clock.t, enabled: () => true, log: quiet,
    exec: () => { runs++; if (fail) { const e = new Error('t'); e.killed = true; return Promise.reject(e); } return ok(loggedIn)(); } });
  await reach.prime();
  assert.strictEqual(runs, 1);
  assert.ok(LIMITS.tailscaleErrorRetryMs < LIMITS.tailscaleCacheMs);
  clock.t += LIMITS.tailscaleErrorRetryMs - 1; reach.entries();
  assert.strictEqual(runs, 1);                       // inside the error retry window
  fail = false;
  clock.t += 1; reach.entries(); await reach.refresh();
  assert.strictEqual(runs, 2);                       // retried after the short window
  assert.strictEqual(reach.entries().length, 2);
  clock.t += LIMITS.tailscaleErrorRetryMs; reach.entries();
  assert.strictEqual(runs, 2);                       // good read: back on tailscaleCacheMs
});

test('R4: entries need no door port; prime() warms the cache so the first claim already lists them', async () => {
  let runs = 0;
  const reach = createTailscaleReach({ exec: () => { runs++; return ok(loggedIn)(); }, enabled: () => true, log: quiet });
  await reach.prime();
  assert.strictEqual(runs, 1);
  const e = reach.entries();
  assert.deepStrictEqual(e.map((x) => Object.keys(x).sort()), [['host', 'kind'], ['host', 'kind']]);
});

test('a Mac that logs out drops its entries on the next refresh', async () => {
  let status = loggedIn;
  const reach = createTailscaleReach({ exec: () => ok(status)(), enabled: () => true, log: quiet });
  await reach.refresh();
  assert.strictEqual(reach.entries().length, 2);
  status = loggedOut;
  await reach.refresh();
  assert.deepStrictEqual(reach.entries(), []);
});

test('hostsFromStatus: MagicDNS off -> address only; bad names and non-CGNAT addresses skipped', () => {
  assert.deepStrictEqual(hostsFromStatus({ ...loggedIn, CurrentTailnet: { MagicDNSEnabled: false } }), ['100.101.102.103']);
  assert.deepStrictEqual(hostsFromStatus({ BackendState: 'Running', Self: { DNSName: 'bad name..', TailscaleIPs: ['192.0.2.7', '100.128.0.1'] } }), []);
  assert.deepStrictEqual(hostsFromStatus({ BackendState: 'Stopped', Self: loggedIn.Self }), []);
  assert.deepStrictEqual(hostsFromStatus(null), []);
  assert.ok(cgnat('100.64.0.1') && cgnat('100.127.255.254'));
  assert.ok(!cgnat('100.63.255.255') && !cgnat('100.128.0.0') && !cgnat('10.0.0.1'));
});

test('defaultExec: no tailscale binary on this Mac -> null (not installed), nothing spawned', async () => {
  const r = await defaultExec({ timeoutMs: 100, maxBytes: 1024, bins: ['/nonexistent/example/tailscale'], exists: () => false });
  assert.strictEqual(r, null);
});

test('defaultExec: a CLI slower than the timeout is killed and rejects', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p57rd1-bin-'));
  const bin = path.join(dir, 'tailscale');
  fs.writeFileSync(bin, '#!/bin/sh\nsleep 5\n'); fs.chmodSync(bin, 0o755);
  const t0 = Date.now();
  await assert.rejects(defaultExec({ timeoutMs: 150, maxBytes: 1024, bins: [bin] }));
  assert.ok(Date.now() - t0 < 2000);
});

test('defaultExec: a fake CLI printing logged-in JSON resolves its stdout', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p57rd1-bin-'));
  const bin = path.join(dir, 'tailscale');
  fs.writeFileSync(bin, `#!/bin/sh\n[ "$1 $2" = "status --json" ] || exit 2\ncat <<'J'\n${JSON.stringify(loggedIn)}\nJ\n`); fs.chmodSync(bin, 0o755);
  const r = await defaultExec({ timeoutMs: 2000, maxBytes: 1 << 20, bins: [bin] });
  assert.deepStrictEqual(hostsFromStatus(JSON.parse(r.stdout)), ['mac-one.tailnet-example.ts.net', '100.101.102.103']);
});
