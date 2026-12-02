'use strict';
// HMX21-03 (L3: Bridge state never wipes). Review bridge-js.md BJ-01, BJ-03 (+ BJ-04, BJ-05):
// a state file that exists but cannot be read is UNKNOWN, never "empty". No write may replace it.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createPairing } = require('../lib/pairing');
const cfg = require('../config/limits');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'hmx21-03-'));
const quiet = () => { const errors = []; return { errors, log: { error: (s) => errors.push(String(s)), warn() {}, log() {} } }; };
const GOOD = { devices: [
  { id: 'aaa111', deviceName: 'phone A', keyHash: 'h1', createdAt: 1, lastSeenAt: 1 },
  { id: 'bbb222', deviceName: 'phone B', keyHash: 'h2', createdAt: 1, lastSeenAt: 1 },
] };

// BJ-01: devices.json truncated at start; the owner pairs one phone again. Before the fix claim() saved
// [newDevice] over the file and every other paired device was gone for good.
test('BJ-01: a corrupt devices.json is kept, copied aside once, and a claim is refused until it reads', () => {
  const dir = tmp();
  const file = path.join(dir, 'devices.json');
  const truncated = JSON.stringify(GOOD).slice(0, 40);
  fs.writeFileSync(file, truncated);
  const clock = { t: 1_700_000_000_000 };
  const q = quiet();
  const p = createPairing({ file, idFile: path.join(dir, 'server-id'), serverToken: 'T', publicUrl: 'https://mac.example', now: () => clock.t, log: q.log });
  const { code } = p.start('token');
  assert.deepStrictEqual(p.claim(code, 'new phone'), { error: 'storage_failed' });
  assert.strictEqual(fs.readFileSync(file, 'utf8'), truncated, 'the unreadable file is never overwritten');
  assert.strictEqual(p.revoke('aaa111'), 'storage_failed', 'revoke is refused too');
  assert.strictEqual(fs.readFileSync(file, 'utf8'), truncated);
  const copies = fs.readdirSync(dir).filter((f) => f.startsWith('devices.json' + cfg.get('pairing', 'unreadableSuffix')));
  assert.strictEqual(copies.length, 1, 'copied aside exactly once');
  assert.strictEqual(q.errors.filter((e) => /refusing pairing writes/.test(e)).length, 1, 'logged once');
  // The file is repaired: the next claim (same code, still live) reads it and keeps both old devices.
  fs.writeFileSync(file, JSON.stringify(GOOD));
  const r = p.claim(code, 'new phone');
  assert.ok(r.deviceKey, JSON.stringify(r));
  const saved = JSON.parse(fs.readFileSync(file, 'utf8')).devices.map((d) => d.id);
  assert.ok(saved.includes('aaa111') && saved.includes('bbb222') && saved.length === 3, saved.join(','));
});

test('BJ-01: an unreadable devices.json (not ENOENT) is not "no devices"; a missing one is', () => {
  const dir = tmp();
  const file = path.join(dir, 'devices.json');
  fs.writeFileSync(file, JSON.stringify(GOOD));
  fs.chmodSync(file, 0o000);   // EACCES on read; a rename over it would still succeed
  const q = quiet();
  const p = createPairing({ file, idFile: path.join(dir, 'server-id'), serverToken: 'T', publicUrl: 'https://mac.example', log: q.log });
  assert.deepStrictEqual(p.claim(p.start('token').code, 'x'), { error: 'storage_failed' });
  fs.chmodSync(file, 0o600);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')), GOOD, 'file untouched');
  const fresh = createPairing({ file: path.join(tmp(), 'devices.json'), serverToken: 'T', publicUrl: 'https://mac.example', log: quiet().log });
  assert.ok(fresh.claim(fresh.start('token').code, 'x').deviceKey, 'first run still pairs');
});

// BJ-03: one failed read of server-id at start. Before the fix a new id was written and the app saw another Mac.
test('BJ-03: an unreadable server-id is never replaced; only an absent one mints', () => {
  const dir = tmp();
  const idFile = path.join(dir, 'server-id');
  fs.mkdirSync(idFile);   // EISDIR: exists but cannot be read
  const q = quiet();
  const p = createPairing({ file: path.join(dir, 'devices.json'), idFile, log: q.log });
  assert.throws(() => p.serverId, (e) => e.code === 'SERVER_ID_UNREADABLE');
  assert.ok(fs.statSync(idFile).isDirectory(), 'nothing written over it');
  const half = path.join(dir, 'half-id');
  fs.writeFileSync(half, 'abc123');
  const p2 = createPairing({ file: path.join(dir, 'devices.json'), idFile: half, log: q.log });
  assert.throws(() => p2.serverId, (e) => e.code === 'SERVER_ID_UNREADABLE');
  assert.strictEqual(fs.readFileSync(half, 'utf8'), 'abc123', 'a half-written id is kept');
  // Once readable, the same pairing object answers the kept id (a failure is not cached).
  fs.writeFileSync(half, 'a'.repeat(24) + '\n');
  assert.strictEqual(p2.serverId, 'a'.repeat(24));
  const fresh = createPairing({ file: path.join(tmp(), 'devices.json'), log: quiet().log });
  assert.match(fresh.serverId, /^[0-9a-f]{24}$/, 'absent file mints');
});
