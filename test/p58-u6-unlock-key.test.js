'use strict';
// p58-U6g: unlock key lifecycle. R1 the helper creates the key at Bridge start (`--unlock-key <pubPath>`), R2 Node owns
// the public-record path and passes it, R3 the public key is standard base64 in the file and on the wire.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const U = require('../lib/unlock');
const R = require('../lib/unlock-run');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'u6g-'));
const keyIdOf = (raw) => crypto.createHash('sha256').update(raw).digest().subarray(0, 8).toString('hex');
// A 32-byte "public key" whose standard base64 has both + and / (example bytes, not a real key).
function rawWithPlusSlash() {
  for (let i = 0; i < 10000; i++) {
    const raw = crypto.createHash('sha256').update(`u6g-example-${i}`).digest();
    const b = raw.toString('base64');
    if (b.includes('+') && b.includes('/')) return raw;
  }
  throw new Error('no sample');
}
// Fake helper = the Swift `--unlock-key` pass over a fake Keychain: empty -> create; 'unknown' -> nothing created.
function fakeHelper(keychain, calls) {
  return (bin, args, opts, cb) => {
    calls.push({ bin, args, opts });
    const p = args[1];
    if (args[0] !== '--unlock-key' || !path.isAbsolute(p)) return cb(Object.assign(new Error('x'), { code: 2 }), '{"outcome":"bad_args"}\n');
    if (keychain.state === 'unknown') return cb(Object.assign(new Error('x'), { code: 5 }), '{"outcome":"unknown"}\n');
    if (!keychain.raw) keychain.raw = rawWithPlusSlash();   // definite not-found -> create
    fs.mkdirSync(path.dirname(p), { recursive: true, mode: 0o700 });
    fs.writeFileSync(p, JSON.stringify({ keyId: keyIdOf(keychain.raw), publicKey: keychain.raw.toString('base64'), v: 1 }));
    cb(null, `{"keyId":"${keyIdOf(keychain.raw)}","outcome":"ready"}\n`);
  };
}
const capOf = (dir) => R.unlockCapability({ limits: { supportedMacOS: [15, 26] }, stateDir: dir, darwinRelease: '25.0.0', helperPresent: true, axTrusted: true });

test('fresh start: empty fake Keychain -> key created -> pub file at the passed path -> capability ready', async () => {
  const root = tmp();
  const pubPath = path.join(root, 'state', U.PUB_FILE);   // parent does not exist yet (clean install)
  assert.strictEqual(capOf(path.dirname(pubPath)).reason, 'helper_unavailable');
  const kc = {}, calls = [], logs = [];
  const out = await U.ensureUnlockKey({ pubPath, lookup: () => ({ bin: '/example/hm-screen-stream' }), execFile: fakeHelper(kc, calls), log: (m) => logs.push(m) });
  assert.strictEqual(out, 'ready');
  assert.deepStrictEqual(calls[0].args, ['--unlock-key', pubPath]);   // R2: Node passes the path
  assert.strictEqual(fs.statSync(path.dirname(pubPath)).mode & 0o777, 0o700);
  const cap = capOf(path.dirname(pubPath));
  assert.strictEqual(cap.ready, true);
  assert.strictEqual(cap.keyId, keyIdOf(kc.raw));
  const rec = U.readPublicRecord(path.dirname(pubPath));
  assert.ok(rec.publicKey.includes('+') && rec.publicKey.includes('/'));
  assert.deepStrictEqual(Buffer.from(rec.publicKey, 'base64'), kc.raw);
  assert.ok(!logs.join('\n').includes(rec.publicKey));
  // second Bridge start: same key, same keyId
  assert.strictEqual(await U.ensureUnlockKey({ pubPath, lookup: () => ({ bin: '/b' }), execFile: fakeHelper(kc, calls), log: () => {} }), 'ready');
  assert.strictEqual(capOf(path.dirname(pubPath)).keyId, cap.keyId);
});

test('unknown Keychain answer: nothing created, no pub file, capability stays helper_unavailable', async () => {
  const root = tmp();
  const pubPath = path.join(root, U.PUB_FILE);
  const kc = { state: 'unknown' };
  const out = await U.ensureUnlockKey({ pubPath, lookup: () => ({ bin: '/b' }), execFile: fakeHelper(kc, []), log: () => {} });
  assert.strictEqual(out, 'unknown');
  assert.strictEqual(kc.raw, undefined);
  assert.strictEqual(fs.existsSync(pubPath), false);
  assert.strictEqual(capOf(root).reason, 'helper_unavailable');
});

test('helper missing, relative path, mkdir failure, timeout, garbage stdout: fail closed, never rejects', async () => {
  const calls = [];
  const never = (...a) => { calls.push(a); };
  assert.strictEqual(await U.ensureUnlockKey({ pubPath: '/x/' + U.PUB_FILE, mkdir: () => {}, lookup: () => ({ error: 'helper_missing' }), execFile: never, log: () => {} }), 'helper_missing');
  assert.strictEqual(await U.ensureUnlockKey({ pubPath: 'state/' + U.PUB_FILE, mkdir: () => {}, lookup: () => ({ bin: '/b' }), execFile: never, log: () => {} }), 'failed');
  assert.strictEqual(await U.ensureUnlockKey({ pubPath: '/x/' + U.PUB_FILE, mkdir: () => { throw Object.assign(new Error('d'), { code: 'EACCES' }); }, lookup: () => ({ bin: '/b' }), execFile: never, log: () => {} }), 'failed');
  assert.strictEqual(calls.length, 0);
  const killed = (b, a, o, cb) => cb(Object.assign(new Error('t'), { killed: true, signal: 'SIGKILL' }), '');
  assert.strictEqual(await U.ensureUnlockKey({ pubPath: '/x/' + U.PUB_FILE, mkdir: () => {}, lookup: () => ({ bin: '/b' }), execFile: killed, log: () => {}, timeoutMs: 1 }), 'timeout');
  const garbage = (b, a, o, cb) => cb(null, 'not json');
  assert.strictEqual(await U.ensureUnlockKey({ pubPath: '/x/' + U.PUB_FILE, mkdir: () => {}, lookup: () => ({ bin: '/b' }), execFile: garbage, log: () => {} }), 'failed');
  const lying = (b, a, o, cb) => cb(Object.assign(new Error('x'), { code: 4 }), '{"outcome":"ready"}');
  assert.strictEqual(await U.ensureUnlockKey({ pubPath: '/x/' + U.PUB_FILE, mkdir: () => {}, lookup: () => ({ bin: '/b' }), execFile: lying, log: () => {} }), 'failed');
  let opts = null;
  await U.ensureUnlockKey({ pubPath: '/x/' + U.PUB_FILE, mkdir: () => {}, lookup: () => ({ bin: '/b' }), execFile: (b, a, o, cb) => { opts = o; cb(null, '{"outcome":"ready"}'); }, log: () => {} });
  assert.strictEqual(opts.timeout, require('../config/limits').LIMITS.unlock.keyEnsureMs);
});

test('R3: readPublicRecord takes standard base64 (+ and /) of 32 bytes only; base64url and wrong length are not offered', () => {
  const dir = tmp();
  const raw = rawWithPlusSlash();
  const write = (publicKey) => fs.writeFileSync(path.join(dir, U.PUB_FILE), JSON.stringify({ v: 1, keyId: keyIdOf(raw), publicKey }));
  write(raw.toString('base64'));
  assert.strictEqual(U.readPublicRecord(dir).publicKey, raw.toString('base64'));
  write(raw.toString('base64url'));   // the old Swift form (bug 3)
  assert.strictEqual(U.readPublicRecord(dir), null);
  write(raw.subarray(0, 31).toString('base64'));
  assert.strictEqual(U.readPublicRecord(dir), null);
  write(raw.toString('base64') + '!');
  assert.strictEqual(U.readPublicRecord(dir), null);
});

test('R2: bridge.js and server.js read and write the one Node-owned path', () => {
  const b = fs.readFileSync(path.join(__dirname, '..', 'bridge.js'), 'utf8');
  assert.match(b, /ensureUnlockKey\(\{ pubPath: UNLOCK_PUB_PATH/);
  assert.match(b, /const UNLOCK_STATE_DIR = path\.dirname\(UNLOCK_PUB_PATH\)/);
  const s = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  assert.match(s, /statePath\('unlock-key\.pub\.json', path\.join\(require\('os'\)\.homedir\(\), '\.config', 'cmux-remote', 'unlock-key\.pub\.json'\)\)/);
  assert.strictEqual(U.PUB_FILE, 'unlock-key.pub.json');
  const sw = fs.readFileSync(path.join(__dirname, '..', 'native/hyprmux-bridge/Sources/BridgeCore/UnlockKeyStore.swift'), 'utf8');
  assert.ok(!/publicFileName|base64url/.test(sw), 'no Swift-side folder/file-name guess, no base64url');
});

test('real helper binary (when built): relative path refused with bad_args, Keychain untouched', { skip: !fs.existsSync(path.join(__dirname, '..', 'native/hyprmux-bridge/.build/debug/hm-screen-stream')) }, () => {
  const bin = path.join(__dirname, '..', 'native/hyprmux-bridge/.build/debug/hm-screen-stream');
  let code = 0, out = '';
  try { out = execFileSync(bin, ['--unlock-key', 'relative/' + U.PUB_FILE], { encoding: 'utf8', timeout: 10000 }); } catch (e) { code = e.status; out = String(e.stdout); }
  assert.strictEqual(code, 2);
  assert.strictEqual(JSON.parse(out.trim()).outcome, 'bad_args');
});
