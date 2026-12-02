'use strict';
// k250: every Bridge named its own Mac 'default', so an app merging the lists of several Bridges by
// machine id lost the second Mac and its sessions. The CMUX_MACHINE_URL machine now carries a stable
// per-Mac id (`mac-` + the first 8 of the pairing server id, kept next to devices.json); 'default'
// stays an alias of it; explicit CMUX_MACHINES / CMUX_CONFIG ids are untouched.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { bootServer } = require('./helpers/server-boot');

const SECRET = 'example-bridge-secret';
const ID_RE = /^mac-[0-9a-f]{8}$/;

// A fake bridge on loopback TCP: answers tree and sessions, records what it was asked.
async function fakeBridge(machineId = 'example-host') {
  const log = [];
  const srv = http.createServer((req, res) => {
    log.push(req.url);
    res.writeHead(200, { 'content-type': 'application/json' });
    if (req.url.startsWith('/cmux/sessions')) return res.end(JSON.stringify({ machineId, sessions: [] }));
    res.end(JSON.stringify({ workspaces: [] }));
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return { log, base: `http://127.0.0.1:${srv.address().port}`, close: () => { srv.closeAllConnections(); return new Promise((r) => srv.close(() => r())); } };
}
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'k250-'));
const get = async (base, pq) => { const r = await fetch(base + pq); return { status: r.status, json: await r.json().catch(() => null) }; };

test('k250: the local machine has a per-Mac id from the server id, the same across two starts', async (t) => {
  const b = await fakeBridge();
  t.after(() => b.close());
  const dir = tmp();
  const env = { CMUX_MACHINE_URL: b.base, CMUX_MACHINE_SECRET: SECRET, CMUX_MACHINE_LABEL: 'Example Mac', DEVICES_FILE: path.join(dir, 'devices.json'), PUSH_ENABLED: '0', PAIR_LOCAL: 'off' };
  const ids = [];
  for (let i = 0; i < 2; i++) {
    const s = await bootServer({ env });
    try {
      const m = await get(s.base, '/api/cmux/machines');
      assert.equal(m.status, 200);
      assert.equal(m.json.machines.length, 1);
      const id = m.json.machines[0].id;
      assert.match(id, ID_RE);
      ids.push(id);
      assert.ok(s.stdout().includes(`machine "${id}" (Example Mac)`), s.stdout());
      const sl = await get(s.base, '/api/sessions');
      assert.equal(sl.status, 200);
      assert.equal(sl.json.machines[0].id, id, 'the sessions list reports the same id');
      const boot = await get(s.base, '/api/cmux/bootstrap');
      assert.equal(boot.json.machine, id);
      assert.deepEqual(boot.json.machines.map((x) => x.id), [id]);
      const hello = await fetch(`${s.base}/api/pair/hello`).then((r) => r.json());
      assert.equal(hello.localMachine, id, 'hello names the same id');
    } finally { await s.stop(); }
  }
  assert.equal(ids[0], ids[1], 'stable across restarts with the same state dir');
  const sid = fs.readFileSync(path.join(dir, 'server-id'), 'utf8').trim();
  assert.equal(ids[0], `mac-${sid.slice(0, 8)}`);

  // another state dir (another Mac) gets another id
  const s3 = await bootServer({ env: { ...env, DEVICES_FILE: path.join(tmp(), 'devices.json') } });
  try {
    const m = await get(s3.base, '/api/cmux/machines');
    assert.match(m.json.machines[0].id, ID_RE);
    assert.notEqual(m.json.machines[0].id, ids[0]);
  } finally { await s3.stop(); }
});

test("k250: a request naming machine=default still reaches the local machine", async (t) => {
  const b = await fakeBridge();
  t.after(() => b.close());
  const s = await bootServer({ env: { CMUX_MACHINE_URL: b.base, CMUX_MACHINE_SECRET: SECRET, CMUX_MACHINE_LABEL: 'Example Mac', DEVICES_FILE: path.join(tmp(), 'devices.json'), PUSH_ENABLED: '0' } });
  t.after(() => s.stop());
  const id = (await get(s.base, '/api/cmux/machines')).json.machines[0].id;
  assert.match(id, ID_RE);
  const n = b.log.length;
  const tree = await get(s.base, '/api/cmux/tree?machine=default');
  assert.equal(tree.status, 200, JSON.stringify(tree.json));
  assert.ok(b.log.slice(n).some((u) => u.startsWith('/cmux/tree')), 'relayed to the local bridge');
  const boot = await get(s.base, '/api/cmux/bootstrap?machine=default');
  assert.equal(boot.json.machine, id, 'answers with the canonical id');
  const sl = await get(s.base, '/api/sessions?machine=default');
  assert.equal(sl.status, 200);
  assert.equal(sl.json.machines[0].id, id);
  const none = await get(s.base, '/api/sessions?machine=no-such-machine');
  assert.equal(none.status, 404, 'an unknown id is still unknown');
});

test('k250: explicit CMUX_CONFIG ids are untouched (and an explicit "default" row still overrides)', async (t) => {
  const b = await fakeBridge();
  t.after(() => b.close());
  const dir = tmp();
  const cfg = path.join(dir, 'machines.json');
  fs.writeFileSync(cfg, JSON.stringify({ machines: [{ id: 'studio', label: 'Studio', baseUrl: 'http://192.0.2.10:8799', secret: SECRET }] }));
  const s = await bootServer({ env: { CMUX_MACHINE_URL: b.base, CMUX_MACHINE_SECRET: SECRET, CMUX_CONFIG: cfg, DEVICES_FILE: path.join(dir, 'devices.json'), PUSH_ENABLED: '0' } });
  try {
    const ids = (await get(s.base, '/api/cmux/machines')).json.machines.map((m) => m.id);
    assert.equal(ids.length, 2);
    assert.match(ids[0], ID_RE, 'the env machine keeps its first slot');
    assert.equal(ids[1], 'studio');
  } finally { await s.stop(); }

  const cfg2 = path.join(dir, 'machines2.json');
  fs.writeFileSync(cfg2, JSON.stringify({ machines: [{ id: 'default', label: 'Mine', baseUrl: b.base, secret: SECRET }, { id: 'studio', label: 'Studio', baseUrl: 'http://192.0.2.10:8799', secret: SECRET }] }));
  const s2 = await bootServer({ env: { CMUX_MACHINE_URL: b.base, CMUX_MACHINE_SECRET: SECRET, CMUX_CONFIG: cfg2, DEVICES_FILE: path.join(dir, 'devices.json'), PUSH_ENABLED: '0' } });
  try {
    assert.deepEqual((await get(s2.base, '/api/cmux/machines')).json.machines, [{ id: 'default', label: 'Mine' }, { id: 'studio', label: 'Studio' }]);
  } finally { await s2.stop(); }

  const s3 = await bootServer({ env: { CMUX_CONFIG: cfg, DEVICES_FILE: path.join(dir, 'devices.json'), PUSH_ENABLED: '0' } });
  try {
    assert.deepEqual((await get(s3.base, '/api/cmux/machines')).json.machines, [{ id: 'studio', label: 'Studio' }]);
  } finally { await s3.stop(); }
});
