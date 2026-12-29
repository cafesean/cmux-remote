'use strict';
// NY-HLTH (2026-12-23): "Remote access is not reachable" while phones reached the Mac, and Show Steps repeated
// the line. Cause: the daemon probed GET https://<host>/healthz with PUBLIC_URL read at its start; the core's ensure
// changed the host 2 s later and restarted only the server agent, so the check kept probing the deleted host (530).
// Fix: the local signal (cloudflared ha_connections on its loopback metrics port) first, PUBLIC_URL re-read from the
// .env for the healthz fallback, and numbered steps on every 'steps' check.
// Example values only: no real host, no network call.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { tunnelCheck, haConnectionsOf, readTunnelConnections, envValueOf, STEPS, pushCheck, permissionsCheck } = require('../lib/health');

const HOST = 'mac-1.example.test';
const METRICS = [
  '# HELP cloudflared_tunnel_ha_connections Number of active ha connections',
  '# TYPE cloudflared_tunnel_ha_connections gauge',
  'cloudflared_tunnel_ha_connections 4',
  'cloudflared_tunnel_total_requests 120',
].join('\n');
const textRes = (status, text) => ({ status, text: async () => text, body: null });

test('haConnectionsOf: reads the gauge, labelled or not; missing or junk = null', () => {
  assert.equal(haConnectionsOf(METRICS), 4);
  assert.equal(haConnectionsOf('cloudflared_tunnel_ha_connections 0\n'), 0);
  assert.equal(haConnectionsOf('cloudflared_tunnel_ha_connections{x="y"} 2'), 2);
  assert.equal(haConnectionsOf('cloudflared_tunnel_ha_connections_extra 3'), null);
  assert.equal(haConnectionsOf('cloudflared_tunnel_ha_connections NaN'), null);
  assert.equal(haConnectionsOf(''), null);
  assert.equal(haConnectionsOf(null), null);
});

test('tunnel: local ha_connections > 0 = ok and no healthz probe (the stale-host / fake-ip case)', async () => {
  let probes = 0;
  const c = await tunnelCheck({ tunnelHost: HOST, tunnelConnections: async () => 4, fetch: async () => { probes++; return { status: 530 }; } });
  assert.deepEqual([c.state, c.reason, c.fix], ['ok', 'Remote access is reachable', null]);
  assert.equal(probes, 0);
  assert.equal(c.steps, undefined);
});

test('tunnel: ha_connections 0 = broken even when healthz would answer 200', async () => {
  const c = await tunnelCheck({ tunnelHost: HOST, tunnelConnections: async () => 0, fetch: async () => ({ status: 200 }) });
  assert.deepEqual([c.state, c.reason, c.fix], ['broken', 'Remote access is not reachable', 'steps']);
});

test('tunnel: unknown local signal (null or throws) falls back to healthz', async () => {
  for (const tunnelConnections of [async () => null, async () => { throw new Error('x'); }]) {
    const ok = await tunnelCheck({ tunnelHost: HOST, tunnelConnections, fetch: async () => ({ status: 200 }) });
    assert.equal(ok.state, 'ok');
    const bad = await tunnelCheck({ tunnelHost: HOST, tunnelConnections, fetch: async () => ({ status: 530 }) });
    assert.equal(bad.state, 'broken');
  }
});

test('tunnel: Phone access off (no host) = not used, the local signal is not read', async () => {
  let reads = 0;
  const c = await tunnelCheck({ tunnelHost: async () => null, tunnelConnections: async () => { reads++; return 0; } });
  assert.deepEqual([c.state, c.reason], ['ok', 'not used']);
  assert.equal(reads, 0);
});

test('readTunnelConnections: reads { port, pid } and GET http://127.0.0.1:<port>/metrics', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nyhlth-'));
  const file = path.join(dir, 'tunnel-metrics.json');
  fs.writeFileSync(file, JSON.stringify({ port: 20999, pid: process.pid }));
  const seen = [];
  const n = await readTunnelConnections({ file, fetch: async (url, init) => { seen.push({ url, init }); return textRes(200, METRICS); } });
  assert.equal(n, 4);
  assert.equal(seen[0].url, 'http://127.0.0.1:20999/metrics');
  assert.equal(seen[0].init.method, 'GET');
  // unknown, never a number: no file, bad port, dead agent, non-200, no metric, a fetch that never answers
  assert.equal(await readTunnelConnections({ file: path.join(dir, 'none.json'), fetch: async () => textRes(200, METRICS) }), null);
  fs.writeFileSync(file, JSON.stringify({ port: 'x' }));
  assert.equal(await readTunnelConnections({ file, fetch: async () => textRes(200, METRICS) }), null);
  fs.writeFileSync(file, JSON.stringify({ port: 20999, pid: 999999 }));
  const dead = () => { const e = new Error('ESRCH'); e.code = 'ESRCH'; throw e; };
  assert.equal(await readTunnelConnections({ file, kill: dead, fetch: async () => textRes(200, METRICS) }), null);
  const eperm = () => { const e = new Error('EPERM'); e.code = 'EPERM'; throw e; };
  assert.equal(await readTunnelConnections({ file, kill: eperm, fetch: async () => textRes(200, METRICS) }), 4);
  fs.writeFileSync(file, JSON.stringify({ port: 20999 }));
  assert.equal(await readTunnelConnections({ file, fetch: async () => textRes(503, METRICS) }), null);
  assert.equal(await readTunnelConnections({ file, fetch: async () => textRes(200, 'other 1') }), null);
  const t0 = Date.now();
  assert.equal(await readTunnelConnections({ file, timeoutMs: 50, fetch: () => new Promise(() => {}) }), null);
  assert.ok(Date.now() - t0 < 2000);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('envValueOf: PUBLIC_URL from .env text (quotes, spaces, missing)', () => {
  const env = ['PORT=1', '# PUBLIC_URL=https://old.example.test', 'PUBLIC_URL="https://' + HOST + '"', 'X=y'].join('\n');
  assert.equal(envValueOf(env, 'PUBLIC_URL'), 'https://' + HOST);
  assert.equal(envValueOf("PUBLIC_URL = 'https://a.example.test' ", 'PUBLIC_URL'), 'https://a.example.test');
  assert.equal(envValueOf('PORT=1', 'PUBLIC_URL'), null);
  assert.equal(envValueOf(null, 'PUBLIC_URL'), null);
});

test('Bridge window fallback (SetupProblems.swift stepsFallback) holds the same lines as STEPS', () => {
  const sw = fs.readFileSync(path.join(__dirname, '..', 'native', 'hyprmux-bridge', 'Sources', 'BridgeCore', 'SetupProblems.swift'), 'utf8');
  const blk = sw.slice(sw.indexOf('stepsFallback'), sw.indexOf('public static func steps('));
  for (const [id, list] of Object.entries(STEPS)) {
    assert.ok(blk.includes(`"${id}": [`), id);
    for (const s of list) assert.ok(blk.includes(JSON.stringify(s)), `${id}: ${s}`);
  }
});

test('bridge.js reads PUBLIC_URL from the .env on each run and passes the local signal', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'bridge.js'), 'utf8');
  assert.match(src, /envValueOf\(await fs\.promises\.readFile\(path\.join\(process\.cwd\(\), '\.env'\), 'utf8'\), 'PUBLIC_URL'\)/);
  assert.match(src, /tunnelConnections: \(\) => require\('\.\/lib\/health'\)\.readTunnelConnections\(/);
  assert.match(src, /'tunnel-metrics\.json'/);
});

test('Show Steps: every steps check carries numbered-ready actions, never its own reason line', async () => {
  const t = await tunnelCheck({ tunnelHost: HOST, tunnelConnections: async () => 0 });
  assert.equal(t.fix, 'steps');
  assert.deepEqual(t.steps, STEPS.tunnel);
  assert.ok(!t.steps.includes(t.reason));
  assert.ok(t.steps.some((s) => s.includes('Connect a Device…')));
  assert.ok(t.steps.some((s) => /do not sign out/i.test(s)));
  const p = pushCheck({ pushLast: () => ({ ok: 0, failed: 1, credential: 1 }) });
  assert.equal(p.fix, 'steps');
  assert.deepEqual(p.steps, STEPS.push);
  const perm = await permissionsCheck({ darwinRelease: '25.5.0', permissions: async () => ({ view: true, locked: false, screenRecording: false }) });   // macOS 26 (27: p58 U13 test)
  assert.equal(perm.fix, 'steps');
  assert.deepEqual(perm.steps, STEPS.permissions);
  // 'auto' and ok checks carry no steps (no Show Steps button there)
  const auto = await tunnelCheck({ tunnelHost: HOST, tunnelConnections: async () => 0, tunnelRestart: async () => true });
  assert.equal(auto.steps, undefined);
  for (const [id, list] of Object.entries(STEPS)) {
    assert.ok(list.length >= 3, id);
    for (const s of list) assert.ok(!/https?:|\.example|\/Users\//.test(s), `${id}: ${s}`);
  }
});
