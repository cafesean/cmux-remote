'use strict';
// p41 A13 — CF Access service-token headers on every server->bridge call: helper, server bridge(),
// unix sockets, and no secret in logs. Fixture values are fake.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fsp = require('fs/promises');
const path = require('path');
const http = require('http');
const cf = require('../lib/cf-access');
const sessions = require('../radar/mod-sessions');
const { bootServer } = require('./helpers/server-boot');

const FAKE_ID = 'fake-id-0123456789.access';
const FAKE_SECRET = 'fake-secret-abcdef0123456789';
const ENV = { CMUX_MINI_CF_ACCESS_ID: FAKE_ID, CMUX_MINI_CF_ACCESS_SECRET: FAKE_SECRET };
const MINI = { accessIdEnv: 'CMUX_MINI_CF_ACCESS_ID', accessSecretEnv: 'CMUX_MINI_CF_ACCESS_SECRET' };

test('helper: raw, env names, name wins, bad name rejected, missing env -> null', () => {
  assert.deepEqual(cf.resolveAccess({ accessId: 'i', accessSecret: 's' }, {}), { id: 'i', secret: 's' });
  assert.deepEqual(cf.resolveAccess(MINI, ENV), { id: FAKE_ID, secret: FAKE_SECRET });
  assert.deepEqual(cf.resolveAccess({ accessId: 'raw', accessSecret: 'raw', ...MINI }, ENV), { id: FAKE_ID, secret: FAKE_SECRET });
  assert.equal(cf.resolveAccess({ ...MINI, accessIdEnv: 'bad name', accessId: 'raw', accessSecret: 'raw' }, ENV), null);
  assert.equal(cf.resolveAccess({ ...MINI, accessIdEnv: 'CMUX_NOPE' }, ENV), null);
  assert.equal(cf.resolveAccess({}, {}), null);
  assert.deepEqual(cf.headersFor(null), {});
  assert.deepEqual(cf.headersFor({ id: 'a', secret: 'b' }), { 'CF-Access-Client-Id': 'a', 'CF-Access-Client-Secret': 'b' });
  assert.deepEqual(cf.accessHeadersFor({ baseUrl: 'unix:/tmp/x.sock', accessId: 'i', accessSecret: 's' }, {}), {});
  assert.deepEqual(cf.accessHeadersFor({ baseUrl: 'http://x', socketPath: '/tmp/x', accessId: 'i', accessSecret: 's' }, {}), {});
  assert.equal(cf.statusLabel({ ...MINI, accessIdEnv: 'CMUX_NOPE' }, ENV), ' [CF Access: missing CMUX_NOPE]');
  assert.equal(cf.statusLabel(MINI, ENV), ' [CF Access]');
});

test('radar normalizeBridges keeps the access fields; collector headers carry them', () => {
  const [b] = sessions.normalizeBridges({ bridges: [{ id: 'm', baseUrl: 'https://m.example.com', ...MINI }] }, 'c', []);
  assert.deepEqual(sessions.cfAccessHeaders(b, ENV), { 'CF-Access-Client-Id': FAKE_ID, 'CF-Access-Client-Secret': FAKE_SECRET });
});

function listenBridge(listenArg) {
  const seen = [];
  const srv = http.createServer((req, res) => {
    seen.push(req.headers);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ workspaces: [] }));
  });
  return new Promise((r) => srv.listen(listenArg, () => r({ srv, seen })));
}

test('server bridge(): TCP machine sends CF headers, missing env sends none; no secret in logs', async () => {
  const { call } = require('./helpers/server-boot');
  const fb = await listenBridge({ port: 0, host: '127.0.0.1' });
  const port = fb.srv.address().port;
  const machines = [
    { id: 'tcp', label: 'T', baseUrl: `http://127.0.0.1:${port}`, secret: 's1', ...MINI },
    { id: 'miss', label: 'M', baseUrl: `http://127.0.0.1:${port}`, secret: 's1', ...MINI, accessIdEnv: 'CMUX_MISSING_VAR' },
  ];
  const s = await bootServer({ env: { ...ENV, CMUX_MACHINES: JSON.stringify(machines) } });
  let logs = '';
  try {
    for (const id of ['tcp', 'miss']) await call(s.base, 'GET', `/api/cmux/tree?machine=${id}`);
    assert.equal(fb.seen[0]['cf-access-client-id'], FAKE_ID);
    assert.equal(fb.seen[0]['cf-access-client-secret'], FAKE_SECRET);
    assert.equal(fb.seen[1]['cf-access-client-id'], undefined, 'missing env -> no headers');
    assert.equal(fb.seen[1]['cf-access-client-secret'], undefined);
  } finally {
    logs = s.stdout() + s.stderr();
    await s.stop(); fb.srv.close();
  }
  assert.match(logs, /\[CF Access\]/);
  assert.match(logs, /\[CF Access: missing CMUX_MISSING_VAR\]/);
  for (const v of [FAKE_ID, FAKE_SECRET]) assert.ok(!logs.includes(v), 'secret value in logs');
});

test('server bridge(): unix socket machine sends no CF headers even with raw values', async () => {
  const dir = await fsp.realpath(await fsp.mkdtemp(path.join('/tmp', 'a13-')));
  await fsp.chmod(dir, 0o700);
  const sock = path.join(dir, 'b.sock');
  const ub = await listenBridge(sock);
  const machines = [{ id: 'uds', label: 'U', baseUrl: `unix:${sock}`, secret: 's2', accessId: 'raw-id', accessSecret: 'raw-zzz' }];
  const s = await bootServer({ socket: path.join(dir, 's.sock'), env: { CMUX_MACHINES: JSON.stringify(machines) } });
  try {
    const { call: ucall } = require('./helpers/unix-call');
    await ucall(s.socketPath, 'GET', '/api/cmux/tree?machine=uds');
    assert.ok(ub.seen.length >= 1, 'socket bridge was called');
    for (const h of ub.seen) { assert.equal(h['cf-access-client-id'], undefined); assert.equal(h['cf-access-client-secret'], undefined); }
  } finally { await s.stop(); ub.srv.close(); await fsp.rm(dir, { recursive: true, force: true }); }
});

