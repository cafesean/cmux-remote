'use strict';
// k252 (2026-12-01): on the Mac mini every tunnel reconnect logged "UDP Connectivity: QUIC connection failed …
// suggested_protocol=http2" and the tunnel dropped/re-registered 17 times in 30 min, so app requests died between
// flaps. With http2 the same tunnel held 4 connections and 0 drops. The bundled cloudflared must start on http2.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

test('bundled cloudflared runs the tunnel on http2, never QUIC', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'bridge-app', 'hyprmux-runtime.js'), 'utf8');
  const m = src.match(/supervise\(cloudflared, (\[[^\]]*\])/);
  assert.ok(m, 'cloudflared supervise call found');
  const args = JSON.parse(m[1].replace(/'/g, '"'));
  assert.deepStrictEqual(args, ['tunnel', '--no-autoupdate', '--protocol', 'http2', 'run']);
});
