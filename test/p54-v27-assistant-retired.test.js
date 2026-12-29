'use strict';
// p54 V-27: the Assistant host is retired. Its read key (a devices.json row with kind 'assistant') never
// authenticates again: not before or after a restart, not from a restored old devices.json, not after a failed
// migration write, not while devices.json is unreadable. The old routes answer 404. Example values only.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createPairing } = require('../lib/pairing');
const cfg = require('../config/limits');
const { bootServer, call, REPO } = require('./helpers/server-boot');

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const DEVICE_KEY = 'dk_example_device';
const OLD_KEY = 'hmxa_example_retired';
const OLD_FILE = { devices: [
  { id: 'dev111', deviceName: 'Example phone', keyHash: sha(DEVICE_KEY), createdAt: 1, lastSeenAt: 1, local: false, canInvite: false },
  { id: 'asst22', deviceName: 'Assistant', kind: 'assistant', scope: 'read', keyHash: sha(OLD_KEY), epoch: 3, expiresAt: 9e15, createdAt: 1, lastSeenAt: 1 },
  { id: 'odd333', deviceName: 'Odd', kind: 'robot', keyHash: sha('dk_example_odd'), createdAt: 1, lastSeenAt: 1 },
] };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'p54-v27-'));
const quiet = () => { const errors = []; return { errors, log: { error: (s) => errors.push(String(s)), warn() {}, log() {} } }; };
const rows = (file) => JSON.parse(fs.readFileSync(file, 'utf8')).devices.map((d) => d.id);
const mk = (dir, over = {}) => createPairing({ file: path.join(dir, 'devices.json'), idFile: path.join(dir, 'server-id'), serverToken: 'T', now: over.now || (() => 1_700_000_000_000), log: (over.q || quiet()).log, ...(over.write ? { write: over.write } : {}) });

test('a retired Assistant key and an unknown kind are refused; the device key works; the file drops them at load', () => {
  const dir = tmp();
  const file = path.join(dir, 'devices.json');
  fs.writeFileSync(file, JSON.stringify(OLD_FILE));
  const p = mk(dir);
  assert.strictEqual(p.verifyKey(OLD_KEY), null);
  assert.strictEqual(p.verifyKey('dk_example_odd'), null);
  assert.strictEqual(p.verifyKey(DEVICE_KEY).id, 'dev111');
  assert.deepStrictEqual(rows(file), ['dev111']);
  assert.deepStrictEqual(p.list().map((d) => d.id), ['dev111']);
  // restart: still refused, nothing more to migrate
  const p2 = mk(dir);
  assert.strictEqual(p2.verifyKey(OLD_KEY), null);
  assert.strictEqual(p2.verifyKey(DEVICE_KEY).id, 'dev111');
});

test('a restored old devices.json is migrated again (idempotent)', () => {
  const dir = tmp();
  const file = path.join(dir, 'devices.json');
  fs.writeFileSync(file, JSON.stringify(OLD_FILE));
  mk(dir);
  fs.writeFileSync(file, JSON.stringify(OLD_FILE));   // an old backup put back
  const p = mk(dir);
  assert.strictEqual(p.verifyKey(OLD_KEY), null);
  assert.deepStrictEqual(rows(file), ['dev111']);
  mk(dir);
  assert.deepStrictEqual(rows(file), ['dev111']);
});

test('a failed migration write keeps the removal in memory, devices keep working, and the write is retried', () => {
  const dir = tmp();
  const file = path.join(dir, 'devices.json');
  fs.writeFileSync(file, JSON.stringify(OLD_FILE));
  let fail = true;
  const clock = { t: 1_700_000_000_000 };
  const q = quiet();
  const p = mk(dir, { q, now: () => clock.t, write: (f, s) => { if (fail) throw new Error('disk full (example)'); fs.writeFileSync(f, s); } });
  assert.ok(q.errors.some((e) => /retired credential rows/.test(e)));
  assert.strictEqual(p.verifyKey(OLD_KEY), null);
  clock.t += cfg.get('pairing', 'devicesRetryMs');
  const dev = p.verifyKey(DEVICE_KEY);
  assert.strictEqual(dev.id, 'dev111');
  assert.strictEqual(dev.lastSeenAt, clock.t, 'lastSeen still moves in memory');
  assert.deepStrictEqual(rows(file), ['dev111', 'asst22', 'odd333'], 'nothing written while the disk fails');
  fail = false;
  clock.t += cfg.get('pairing', 'devicesRetryMs');
  assert.strictEqual(p.verifyKey(DEVICE_KEY).id, 'dev111');
  assert.deepStrictEqual(rows(file), ['dev111']);
  assert.strictEqual(p.verifyKey(OLD_KEY), null);
});

test('an unreadable devices.json at start denies every key and writes nothing; a good re-read restores devices, never the retired key', () => {
  const dir = tmp();
  const file = path.join(dir, 'devices.json');
  const broken = JSON.stringify(OLD_FILE).slice(0, 50);
  fs.writeFileSync(file, broken);
  const clock = { t: 1_700_000_000_000 };
  const p = mk(dir, { now: () => clock.t });
  assert.strictEqual(p.verifyKey(DEVICE_KEY), null);
  assert.strictEqual(p.verifyKey(OLD_KEY), null);
  assert.strictEqual(fs.readFileSync(file, 'utf8'), broken, 'never written while unreadable');
  fs.writeFileSync(file, JSON.stringify(OLD_FILE));
  clock.t += cfg.get('pairing', 'devicesRetryMs');
  const dev = p.verifyKey(DEVICE_KEY);
  assert.strictEqual(dev.id, 'dev111');
  assert.strictEqual(dev.deviceName, 'Example phone');
  assert.strictEqual(p.verifyKey(OLD_KEY), null);
  assert.deepStrictEqual(rows(file), ['dev111']);
});

test('the old Assistant routes answer 404; an Assistant key is not a credential', async () => {
  const srv = await bootServer({ env: { SERVER_TOKEN: 'tok_example' } });
  try {
    for (const [m, u] of [['GET', '/api/assistant'], ['POST', '/api/assistant/start'], ['POST', '/api/assistant/stop'], ['POST', '/api/assistant/host'], ['POST', '/api/assistant/ready']]) {
      const r = await call(srv.base, m, u, { token: 'tok_example', body: m === 'POST' ? {} : undefined });
      assert.strictEqual(r.status, 404, `${m} ${u}`);
    }
    const r = await call(srv.base, 'GET', '/api/sessions', { token: OLD_KEY });
    assert.strictEqual(r.status, 401);
  } finally {
    await srv.stop();
  }
});

test('no shipped file names a retired Assistant piece', () => {
  const deny = /cmuxAssistant|\/cmux\/assistant|\/api\/assistant|assistApiPort|mintAssistant|verifyAssistant|renewAssistant|retireAssistant|assistantAlive|assistantEpoch|hmx-assist|lib\/assistant/;
  assert.ok(!fs.existsSync(path.join(REPO, 'lib', 'assistant.js')));
  assert.ok(!fs.existsSync(path.join(REPO, 'assistant')));
  const hits = [];
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (['node_modules', '.git', 'test', 'native', 'dist'].includes(e.name)) continue;
      const f = path.join(d, e.name);
      if (e.isDirectory()) walk(f);
      else if (/\.(js|mjs|cjs|sh|json)$/.test(e.name) && deny.test(fs.readFileSync(f, 'utf8'))) hits.push(path.relative(REPO, f));
    }
  };
  walk(REPO);
  assert.deepStrictEqual(hits, []);
});
