'use strict';
// p58 U10 (specs U10, § 13.18-L; implementation § U10 "Shown in GET /api/health"): the `unlock` row of lib/health.js
// reaches GET /api/health through the REAL chain: bridge.js child (GET /cmux/health) -> server.js child relay. RD view
// is off in the child, so nothing runs osascript or touches this Mac's screen; the row then answers "off" (unlock
// types through RD control). Example values only.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { bootBridge } = require('./helpers/bridge-child');
const { bootServer } = require('./helpers/server-boot');
const { call } = require('./helpers/unix-call');

const SECRET = 'example-bridge-secret-u10';
const TOKEN = 'example-server-token-u10';

test('U10 GET /api/health carries the unlock row (after permissions, never skipped, no path) from the real bridge', async () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'p58u10-')));
  const b = await bootBridge({ cwd: dir, env: { BRIDGE_SECRET: SECRET, SCREEN_VIEW: 'off', SCREEN_CONTROL: 'off' } });
  let server = null;
  try {
    const up = await call(b.base, 'GET', '/cmux/health', { headers: { 'x-bridge-secret': SECRET } });
    assert.equal(up.status, 200);
    server = await bootServer({ env: { SERVER_TOKEN: TOKEN,
      CMUX_MACHINES: JSON.stringify([{ id: 'a', label: 'A', baseUrl: b.base, secret: SECRET }]) } });
    const res = await call(server.base, 'GET', '/api/health?machine=a', { token: TOKEN });
    assert.equal(res.status, 200);
    const ids = res.json.checks.map((c) => c.id);
    assert.equal(ids.indexOf('unlock'), ids.indexOf('permissions') + 1, ids.join(','));
    const u = res.json.checks.find((c) => c.id === 'unlock');
    assert.deepEqual([u.state, u.value, u.skipped], ['ok', 'off', false]);
    assert.match(u.reason, /Remote Desktop control is off/);
    assert.ok(!JSON.stringify(u).includes(dir), 'no path in the row');
  } finally {
    if (server) await server.stop();
    await b.stop();
  }
});
