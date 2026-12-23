'use strict';
// k252 (2026-12-01): on the Mac mini every tunnel reconnect logged "UDP Connectivity: QUIC connection failed …
// suggested_protocol=http2" and the tunnel dropped/re-registered 17 times in 30 min, so app requests died between
// flaps. With http2 the same tunnel held 4 connections and 0 drops. The bundled cloudflared must start on http2.
// NY-HLTH: the metrics flag (a loopback port the runtime picks) sits between http2 and run.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const src = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'bridge-app', 'hyprmux-runtime.js'), 'utf8');

test('bundled cloudflared runs the tunnel on http2, never QUIC', () => {
  const m = src.match(/supervise\(cloudflared, (\[[^\]]*\])/);
  assert.ok(m, 'cloudflared supervise call found');
  const args = JSON.parse(m[1].replace(/'/g, '"').replace(/\.\.\.metricsArgs, /, ''));
  assert.deepStrictEqual(args, ['tunnel', '--no-autoupdate', '--protocol', 'http2', 'run']);
  assert.match(m[1], /'http2', \.\.\.metricsArgs, 'run'/);
});

test('NY-HLTH: cloudflared metrics on a loopback port only, written to tunnel-metrics.json', () => {
  assert.match(src, /const metricsArgs = metricsPort \? \['--metrics', `127\.0\.0\.1:\$\{metricsPort\}`\] : \[\];/);
  assert.match(src, /srv\.listen\(0, '127\.0\.0\.1'/);
  assert.match(src, /writePrivateJson\(metricsFile, \{ port: metricsPort, pid: process\.pid \}\)/);
  assert.match(src, /fs\.writeFileSync\(tmp, JSON\.stringify\(obj\), \{ mode: 0o600 \}\)/);
});
