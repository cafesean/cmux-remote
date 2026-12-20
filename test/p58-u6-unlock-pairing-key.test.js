'use strict';
// p58 U6 (specs §§ 5, 13.5; implementation U5): the Bridge unlock PUBLIC key reaches the app at pairing. The claim
// reply and GET /api/pair/me (device key only, so an already-paired device pins over its device channel without
// re-pairing) carry unlockKey: { v: 1, keyId, publicKey, alg }, read from the one public record the Bridge core writes
// (unlock-key.pub.json, the same source as /screen/info's keyId). The app hands that object as is to native
// unlockPinFromPairing (cmux-remote-app modules/remote-screen/index.ts UnlockPinRecord { v: 1; keyId: string;
// publicKey: string }; RemoteScreenUnlockFlow.swift pinFromPairing). Every key here is made by the test.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createPairing } = require('../lib/pairing');
const { PUB_FILE } = require('../lib/unlock');
const { pairingRecord, UNLOCK_ALG } = require('../lib/unlock-pairing');

const TOKEN = 'srv-token-for-tests';
const quiet = { info() {}, error() {} };

// The app's literal record type (cmux-remote-app a4957cc modules/remote-screen/index.ts:320).
const APP_RECORD_KEYS = ['v', 'keyId', 'publicKey'];

// A JS replay of the app's native parse (RemoteScreenUnlockFlow.swift pinFromPairing + RemoteScreenUnlock.swift
// RSUnlockPin(publicKeyB64url:) and keyId): v == 1, keyId and publicKey strings, -_ -> +/, pad, 32 bytes, keyId =
// first 8 bytes of SHA-256(raw) lowercase hex.
function appPin(record) {
  if (!record || record.v !== 1 || typeof record.keyId !== 'string' || typeof record.publicKey !== 'string') return { pinned: false, reason: 'bad_record' };
  let s = record.publicKey.replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4 !== 0) s += '=';
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(s)) return { pinned: false, reason: 'bad_key' };
  const raw = Buffer.from(s, 'base64');
  if (raw.length !== 32) return { pinned: false, reason: 'bad_key' };
  const kid = crypto.createHash('sha256').update(raw).digest().subarray(0, 8).toString('hex');
  if (kid !== record.keyId) return { pinned: false, reason: 'key_id_mismatch' };
  return { pinned: true, keyId: kid, raw };
}

// What BridgeCore UnlockKeyStore.writePublicRecord writes (sortedKeys): { keyId, publicKey (standard base64), v: 1 }.
function writeCoreRecord(dir) {
  const { publicKey } = crypto.generateKeyPairSync('x25519');
  const raw = Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url');
  const rec = { keyId: crypto.createHash('sha256').update(raw).digest().subarray(0, 8).toString('hex'), publicKey: raw.toString('base64'), v: 1 };
  fs.writeFileSync(path.join(dir, PUB_FILE), JSON.stringify(rec));
  return { raw, rec };
}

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

async function mount(opts) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p58u6pk-'));
  const pairing = createPairing({ file: path.join(dir, 'devices.json'), serverToken: TOKEN, publicUrl: 'https://mux.example.test',
    log: quiet, ...opts });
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
  assert.strictEqual(s.status, 200, JSON.stringify(s.json));
  const c = await raw(base, 'POST', '/api/pair/claim', { body: { code: s.json.code, deviceName: 'phone' } });
  assert.strictEqual(c.status, 200, JSON.stringify(c.json));
  const me = await raw(base, 'GET', '/api/pair/me', { headers: { authorization: `Bearer ${c.json.deviceKey}` } });
  assert.strictEqual(me.status, 200, JSON.stringify(me.json));
  return { claim: c.json, me: me.json, deviceKey: c.json.deviceKey };
}

const stateDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'p58u6pk-state-'));

test('claim and /me carry unlockKey { v, keyId, publicKey, alg } from the core public record; the app pins it as is', async () => {
  const dir = stateDir();
  const { raw: pubRaw, rec } = writeCoreRecord(dir);
  const m = await mount({ unlockKey: () => pairingRecord(dir) });
  try {
    const { claim, me } = await pairAndMe(m.base);
    const want = { v: 1, keyId: rec.keyId, publicKey: rec.publicKey, alg: UNLOCK_ALG };
    assert.deepStrictEqual(claim.unlockKey, want);
    assert.deepStrictEqual(me.unlockKey, want);
    // The literal object the app parses: every key of the app's UnlockPinRecord is there with its type.
    for (const k of APP_RECORD_KEYS) assert.ok(k in me.unlockKey, k);
    for (const r of [claim.unlockKey, me.unlockKey]) {
      const p = appPin(r);
      assert.strictEqual(p.pinned, true, JSON.stringify(p));
      assert.strictEqual(p.keyId, rec.keyId);
      assert.ok(p.raw.equals(pubRaw));
    }
    // The keyId the app pins is the one /screen/info carries (lib/unlock-run.js unlockCapability reads the same record).
    const cap = require('../lib/unlock-run').unlockCapability({ stateDir: dir, darwinRelease: '25.0.0', helperPresent: true, axTrusted: true });
    assert.strictEqual(cap.keyId, me.unlockKey.keyId);
    assert.ok(!('publicKey' in cap), '/screen/info never carries the public key');
  } finally { await m.close(); }
});

test('the HPKE suite named in alg is the X25519 / HKDF-SHA256 / ChaCha20-Poly1305 suite the helper opens', () => {
  assert.strictEqual(UNLOCK_ALG, 'HPKE-X25519-SHA256-ChaCha20Poly1305');
  const swift = fs.readFileSync(path.join(__dirname, '..', 'native/hyprmux-bridge/Sources/ScreenStreamCore/UnlockOpen.swift'), 'utf8');
  assert.match(swift, /HPKE\.Ciphersuite\(kem: \.Curve25519_HKDF_SHA256, kdf: \.HKDF_SHA256, aead: \.chaChaPoly\)/);
});

test('only public fields leave: extra fields in the record file (a private key included) never reach the reply', async () => {
  const dir = stateDir();
  const { rec } = writeCoreRecord(dir);
  fs.writeFileSync(path.join(dir, PUB_FILE), JSON.stringify({ ...rec, privateKey: 'AAAA-must-never-leave', note: 'x' }));
  const m = await mount({ unlockKey: () => pairingRecord(dir) });
  try {
    const { claim, me } = await pairAndMe(m.base);
    for (const r of [claim, me]) {
      assert.deepStrictEqual(Object.keys(r.unlockKey).sort(), ['alg', 'keyId', 'publicKey', 'v']);
      assert.ok(!JSON.stringify(r).includes('must-never-leave'));
    }
  } finally { await m.close(); }
});

for (const [name, setup] of [
  ['no public record yet (core has not written it)', () => {}],
  ['unreadable JSON', (d) => fs.writeFileSync(path.join(d, PUB_FILE), '{not json')],
  ['wrong key length', (d) => fs.writeFileSync(path.join(d, PUB_FILE), JSON.stringify({ v: 1, keyId: '0011223344556677', publicKey: Buffer.alloc(16).toString('base64') }))],
  ['base64url key (not offered, R3)', (d) => fs.writeFileSync(path.join(d, PUB_FILE), JSON.stringify({ v: 1, keyId: '0011223344556677', publicKey: Buffer.alloc(32, 0xfb).toString('base64url') }))],
  ['unknown version', (d) => { const { rec } = writeCoreRecord(d); fs.writeFileSync(path.join(d, PUB_FILE), JSON.stringify({ ...rec, v: 2 })); }],
]) {
  test(`${name} -> no unlockKey in claim or /me, pairing still answers 200`, async () => {
    const dir = stateDir();
    setup(dir);
    const m = await mount({ unlockKey: () => pairingRecord(dir) });
    try {
      const { claim, me } = await pairAndMe(m.base);
      assert.ok(!('unlockKey' in claim), JSON.stringify(claim));
      assert.ok(!('unlockKey' in me), JSON.stringify(me));
    } finally { await m.close(); }
  });
}

test('a throwing or malformed provider leaves the key out; no provider = the reply as before', async () => {
  for (const unlockKey of [() => { throw new Error('boom'); }, () => ({ v: 1, keyId: 'k' }), () => ({ v: 2, keyId: 'k', publicKey: 'p', alg: 'a' }), undefined]) {
    const m = await mount(unlockKey ? { unlockKey } : {});
    try {
      const { claim, me } = await pairAndMe(m.base);
      assert.ok(!('unlockKey' in claim) && !('unlockKey' in me));
    } finally { await m.close(); }
  }
});

test('/me gives the key to a device key only: no credential, a bad key or SERVER_TOKEN -> 401, no key', async () => {
  const dir = stateDir();
  writeCoreRecord(dir);
  const m = await mount({ unlockKey: () => pairingRecord(dir) });
  try {
    await pairAndMe(m.base);
    for (const headers of [{}, { authorization: 'Bearer not-a-device-key' }, { authorization: `Bearer ${TOKEN}` }]) {
      const r = await raw(m.base, 'GET', '/api/pair/me', { headers });
      assert.strictEqual(r.status, 401);
      assert.ok(!r.json || !('unlockKey' in r.json));
    }
  } finally { await m.close(); }
});

test('a revoked device key no longer reads the key from /me', async () => {
  const dir = stateDir();
  writeCoreRecord(dir);
  const m = await mount({ unlockKey: () => pairingRecord(dir) });
  try {
    const { claim, deviceKey } = await pairAndMe(m.base);
    const d = await raw(m.base, 'DELETE', `/api/pair/devices/${claim.id}`, { headers: { authorization: `Bearer ${TOKEN}` } });
    assert.ok(d.status >= 200 && d.status < 300, String(d.status));
    const r = await raw(m.base, 'GET', '/api/pair/me', { headers: { authorization: `Bearer ${deviceKey}` } });
    assert.strictEqual(r.status, 401);
    assert.ok(!r.json || !('unlockKey' in r.json));
  } finally { await m.close(); }
});

test('the plan-policed claim (hub mode) carries unlockKey too', async () => {
  const dir = stateDir();
  const { rec } = writeCoreRecord(dir);
  const policy = { authorize: async () => null, decide: () => ({ mode: 'A' }), claimAllowed: () => true, owner: () => ({}), recheck() {} };
  const m = await mount({ unlockKey: () => pairingRecord(dir), policy });
  try {
    const { claim, me } = await pairAndMe(m.base);
    assert.strictEqual(claim.unlockKey && claim.unlockKey.keyId, rec.keyId);
    assert.strictEqual(me.unlockKey && me.unlockKey.keyId, rec.keyId);
  } finally { await m.close(); }
});

test('server.js wires the pairing key to the one public record path /screen/info reads (no second key source)', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  assert.match(src, /unlockKey: \(\) => require\('\.\/lib\/unlock-pairing'\)\.pairingRecord\(unlockStateDirOf\(\)\)/);
  assert.match(src, /function unlockStateDirOf\(\) \{[^\n]*statePath\('unlock-key\.pub\.json'/);
});

// ---- p58 U6 F1: one machine id. The app pins, seals and looks up the unlock key under the id the Bridge opens the
// seal with: lib/screen-ws.js unlockConn machineId = m.id (the registry id). A device paired through the tunnel never
// sees /api/pair/hello (loopback-only, 403), so the claim reply and /me carry it as `machineId`, next to unlockKey.

test('claim and /me carry machineId = the localMachine registry id, next to unlockKey (literal replies)', async () => {
  const dir = stateDir();
  const { rec } = writeCoreRecord(dir);
  const m = await mount({ unlockKey: () => pairingRecord(dir), localMachine: () => 'mac-0a1b2c3d' });
  try {
    const { claim, me } = await pairAndMe(m.base);
    const key = { v: 1, keyId: rec.keyId, publicKey: rec.publicKey, alg: UNLOCK_ALG };
    assert.deepStrictEqual(me, { deviceId: claim.id, serverId: me.serverId, followToken: me.followToken, unlockKey: key, machineId: 'mac-0a1b2c3d' });
    assert.deepStrictEqual(claim, { deviceKey: claim.deviceKey, id: claim.id, serverId: me.serverId, followToken: me.followToken, unlockKey: key, machineId: 'mac-0a1b2c3d' });
    assert.strictEqual(typeof me.serverId, 'string');
    // The same id hello reports as localMachine (loopback only), so local and tunnel pairing agree.
    const h = await raw(m.base, 'GET', '/api/pair/hello');
    assert.strictEqual(h.status, 200);
    assert.strictEqual(h.json.localMachine, me.machineId);
  } finally { await m.close(); }
});

test('machineId is there without an unlock record (the app still learns the id), and a plain id works too', async () => {
  const m = await mount({ localMachine: 'default' });
  try {
    const { claim, me } = await pairAndMe(m.base);
    assert.strictEqual(claim.machineId, 'default');
    assert.strictEqual(me.machineId, 'default');
    assert.ok(!('unlockKey' in me));
  } finally { await m.close(); }
});

test('no local machine, an empty id or a throwing provider -> no machineId; pairing still answers 200', async () => {
  for (const localMachine of [undefined, null, '', () => null, () => { throw new Error('boom'); }]) {
    const m = await mount(localMachine === undefined ? {} : { localMachine });
    try {
      const { claim, me } = await pairAndMe(m.base);
      assert.ok(!('machineId' in claim) && !('machineId' in me), JSON.stringify({ claim, me }));
    } finally { await m.close(); }
  }
});

test('the plan-policed claim (hub mode) carries machineId too; /me without a device key does not', async () => {
  const policy = { authorize: async () => null, decide: () => ({ mode: 'A' }), claimAllowed: () => true, owner: () => ({}), recheck() {} };
  const m = await mount({ localMachine: () => 'mac-0a1b2c3d', policy });
  try {
    const { claim, me } = await pairAndMe(m.base);
    assert.strictEqual(claim.machineId, 'mac-0a1b2c3d');
    assert.strictEqual(me.machineId, 'mac-0a1b2c3d');
    for (const headers of [{}, { authorization: `Bearer ${TOKEN}` }]) {
      const r = await raw(m.base, 'GET', '/api/pair/me', { headers });
      assert.strictEqual(r.status, 401);
      assert.ok(!r.json || !('machineId' in r.json));
    }
  } finally { await m.close(); }
});

test('server.js: pairing machineId and screen-ws unlock read the same registry id (m.id of the local machine)', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  assert.match(src, /localMachine: \(\) => \{ const m = MACHINES\.find\(\(x\) => x\.socketPath \|\| loopbackHttp\(x\.baseUrl\)\); return m \? m\.id : null; \}/);
  const ws = fs.readFileSync(path.join(__dirname, '..', 'lib', 'screen-ws.js'), 'utf8');
  assert.match(ws, /return \{ deviceId, sessionId: s\.connId, machineId: m\.id, credOk/);
  const pr = fs.readFileSync(path.join(__dirname, '..', 'lib', 'pairing.js'), 'utf8');
  assert.match(pr, /const machinePart = \(\) => \{ let lm = null; try \{ lm = lmNow\(\); \}/);
});
