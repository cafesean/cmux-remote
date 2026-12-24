'use strict';
// p58 U7 Bridge side (specs § 6 revoke and clear paths, § 13.10, § 13.18-G/H): unlock_revoke (device revokes its own
// enrolment on this Mac), Mac switch -> off_by_owner clears pending state, device revoke/unpair in lib/pairing.js
// drops that device's enrolment, and the `unlock-key: created|loaded` start log. Assertions keep the three Bridge
// things apart: enrolment record (unlock-enrolments.json), keypair public record (unlock-key.pub.json; the Keychain half
// is Swift, UnlockKeyStoreTests), pending state (challenges, verified setups, in-flight op). Example values only.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createUnlock, ensureUnlockKey, PUB_FILE } = require('../lib/unlock');
const U = require('../lib/unlock-run');
const { LIMITS } = require('../config/limits');

const FIX = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'p58-u5-app-sealed.json'), 'utf8'));
const CASE = FIX.cases.find((c) => c.op === 'setup_verify');
const US = 'com.apple.keylayout.US';
const DEV = CASE.deviceId, MAC = CASE.machineId;

function rig(over = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p58u7-'));
  let t = 1_000_000, seq = 0;
  const logs = [], cancels = [];
  const state = { control: true, switch: over.switch || 'on', helper: over.helper || (() => ({ result: 'verified', verified: true, layout: US })) };
  const unlock = createUnlock({ now: () => t, randomBytes: (n) => Buffer.alloc(n, ++seq), keyId: () => CASE.keyId });
  const run = U.createUnlockRun({
    stateDir: dir, unlock, now: () => t, log: (m) => logs.push(m), setT: setTimeout, clearT: clearTimeout,
    helper: { open: async (f) => state.helper(f), cancel: async (id) => { cancels.push(id); } },
    lockProbe: async () => ({ locked: true }),
    enrolment: (d, m) => U.readEnrolment(dir, d, m),
    setupAccount: async () => U.setupAccountFrom({ consoleUser: 'example-user', processUser: 'example-user' }),
    macSwitch: () => state.switch,
    readiness: async () => ({ ready: true }),
    keyId: () => CASE.keyId,
  });
  const conn = (o = {}) => ({ deviceId: DEV, sessionId: 's1', machineId: MAC, control: () => state.control, credOk: () => true, ...o });
  let n = 0;
  async function verify(c = conn()) {
    const ch = await run.begin({ t: 'unlock_begin', op: 'setup_verify', reqId: 'r' + (++n) }, c);
    if (ch.result) return ch;
    return run.setup({ t: 'setup_verify', reqId: 'r' + n, opId: 'op' + n, setupTxId: 'tx' + n, credentialVersion: ch.credentialVersion,
      challengeId: ch.challengeId, envelope: CASE.envelope }, c);
  }
  const enrol = (deviceId, machineId) => U.writeEnrolment(dir, { deviceId, machineId, accountId: 'example-user', layout: US,
    credentialVersion: 1, keyId: CASE.keyId, atMs: t });
  const items = () => { try { return JSON.parse(fs.readFileSync(path.join(dir, U.ENROL_FILE), 'utf8')).items; } catch { return null; } };
  return { run, state, logs, cancels, conn, verify, enrol, items, dir };
}

test('unlock_revoke: removes only this device + this Mac enrolment; pending setups and in-flight op cleared; keypair and attempts untouched', async () => {
  const r = rig();
  fs.writeFileSync(path.join(r.dir, PUB_FILE), JSON.stringify({ v: 1, keyId: CASE.keyId, publicKey: 'x' }));
  r.enrol(DEV, MAC); r.enrol(DEV, 'example-mac-9'); r.enrol('example-ipad-9', MAC);
  assert.equal((await r.verify()).result, 'verified');
  assert.ok(r.run.pendingSetup('tx1', r.conn()), 'a verified setup waits for commit');
  const triesBefore = r.run.attempts(MAC).tries;
  const out = r.run.revokeOwn({ t: 'unlock_revoke', reqId: 'rv1', machineId: 'body-is-ignored' }, r.conn());
  assert.deepEqual(out, { t: 'unlock_result', reqId: 'rv1', result: 'revoked', removed: 1, setups: 1, cancelled: 0 });
  // enrolment record: only (DEV, MAC) went
  assert.deepEqual(r.items().map((x) => x.deviceId + '|' + x.machineId).sort(), [DEV + '|example-mac-9', 'example-ipad-9|' + MAC]);
  assert.equal(U.readEnrolment(r.dir, DEV, MAC), null);
  // pending state: the verified setup can no longer be committed
  assert.equal(r.run.pendingSetup('tx1', r.conn()), null);
  assert.equal((await r.run.commit({ t: 'setup_commit', reqId: 'c1', setupTxId: 'tx1', credentialVersion: CASE.credentialVersion }, r.conn())).result, 'setup_unknown');
  // keypair public record and the attempt counter are not revoke's business
  assert.ok(fs.existsSync(path.join(r.dir, PUB_FILE)), 'keypair public record kept');
  assert.equal(r.run.attempts(MAC).tries, triesBefore, 'revoke never resets the rate window');
  assert.ok(r.logs.includes('unlock.revoke removed=1 setups=1 cancelled=0'));
  // idempotent
  assert.equal(r.run.revokeOwn({ reqId: 'rv2' }, r.conn()).removed, 0);
  assert.equal(r.run.revokeOwn({ reqId: 'rv2' }, r.conn()).result, 'revoked');
});

test('unlock_revoke: allowed without control and with the switch off; refused for a dead credential (mismatch)', async () => {
  const r = rig({ switch: 'off_by_owner' });
  r.state.control = false;
  r.enrol(DEV, MAC);
  assert.equal(r.run.revokeOwn({ reqId: 'a' }, r.conn()).result, 'revoked');
  assert.equal(U.readEnrolment(r.dir, DEV, MAC), null);
  r.enrol(DEV, MAC);
  assert.equal(r.run.revokeOwn({ reqId: 'b' }, r.conn({ credOk: () => false })).result, 'mismatch');
  assert.equal(r.run.revokeOwn({ reqId: 'c' }, r.conn({ deviceId: null })).result, 'mismatch');
  assert.ok(U.readEnrolment(r.dir, DEV, MAC), 'a refused revoke removes nothing');
});

test('unlock_revoke cancels that device\'s in-flight op only', async () => {
  let release;
  const r = rig({ helper: () => new Promise((res) => { release = res; }) });
  r.enrol(DEV, MAC);
  const ch = await r.run.begin({ t: 'unlock_begin', op: 'unlock', reqId: 'u1' }, r.conn());
  assert.ok(ch.challengeId, JSON.stringify(ch));
  const p = r.run.run({ type: 'unlock', reqId: 'u1', opId: 'opU', credentialVersion: 1, challengeId: ch.challengeId, envelope: CASE.envelope }, r.conn());
  await new Promise((res) => setImmediate(res)); await new Promise((res) => setImmediate(res));
  assert.equal(r.run.busy(MAC), true);
  assert.equal(r.run.forgetDevice('example-ipad-9', MAC).cancelled, 0, 'another device: nothing cancelled');
  assert.deepEqual(r.cancels, []);
  const out = r.run.revokeOwn({ reqId: 'rv' }, r.conn());
  assert.equal(out.cancelled, 1);
  assert.deepEqual(r.cancels, ['opU']);
  release({ result: 'cancelled', verified: false });
  assert.equal((await p).result, 'cancelled');
});

test('Mac switch moved to off_by_owner clears pending setups, challenges and cancels the in-flight op; enrolments stay', async () => {
  let release;
  const r = rig({ switch: 'unset' });
  r.run.switchChanged();
  assert.equal((await r.verify()).result, 'verified');
  r.state.switch = 'on';
  r.enrol(DEV, MAC);
  r.state.helper = () => new Promise((res) => { release = res; });
  const ch = await r.run.begin({ t: 'unlock_begin', op: 'unlock', reqId: 'u1' }, r.conn());
  const pending = await r.run.begin({ t: 'unlock_begin', op: 'unlock', reqId: 'u2' }, r.conn());
  const p = r.run.run({ type: 'unlock', reqId: 'u1', opId: 'opU', credentialVersion: 1, challengeId: ch.challengeId, envelope: CASE.envelope }, r.conn());
  await new Promise((res) => setImmediate(res)); await new Promise((res) => setImmediate(res));
  assert.deepEqual(r.run.pendingCounts(), { setups: 1, running: 1 });
  r.state.switch = 'off_by_owner';
  const cleared = r.run.switchChanged();
  assert.deepEqual(cleared, { setups: 1, cancelled: 1 });
  assert.deepEqual(r.cancels, ['opU']);
  assert.equal(r.run.pendingSetup('tx1', r.conn()), null, 'verified setup gone');
  assert.equal(r.run.switchChanged(), null, 'staying off clears nothing new');
  release({ result: 'cancelled', verified: false });
  assert.equal((await p).result, 'cancelled');
  // the other challenge was dropped: even with the switch back on it is invalid
  r.state.switch = 'on';
  assert.equal((await r.run.run({ type: 'unlock', reqId: 'u2', opId: 'opV', credentialVersion: 1, challengeId: pending.challengeId, envelope: CASE.envelope }, r.conn())).result, 'challenge_invalid');
  assert.ok(U.readEnrolment(r.dir, DEV, MAC), 'owner switch-off keeps enrolments (owner choice, not a revoke)');
  assert.ok(r.logs.some((l) => l === 'unlock.switch off_by_owner cleared setups=1 cancelled=1'));
});

test('switch-off seen lazily by the gate (missed watch event) still clears pending setups before commit', async () => {
  const r = rig({ switch: 'unset' });
  assert.equal((await r.verify()).result, 'verified');
  r.state.switch = 'off_by_owner';   // no switchChanged() call
  const out = await r.run.commit({ t: 'setup_commit', reqId: 'c', setupTxId: 'tx1', credentialVersion: 1 }, r.conn());
  assert.equal(out.result, 'unlock_off_on_mac');
  assert.equal(r.run.pendingCounts().setups, 0);
  assert.equal(r.items(), null, 'nothing enrolled');
});

test('removeEnrolments / countEnrolments on the state file', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p58u7e-'));
  assert.equal(U.removeEnrolments(dir, { deviceId: DEV }), 0, 'no file: nothing');
  assert.equal(U.countEnrolments(dir), 0);
  for (const m of [MAC, 'example-mac-9']) U.writeEnrolment(dir, { deviceId: DEV, machineId: m, accountId: 'a', layout: US, credentialVersion: 1 });
  U.writeEnrolment(dir, { deviceId: 'example-ipad-9', machineId: MAC, accountId: 'a', layout: US, credentialVersion: 1 });
  assert.equal(U.countEnrolments(dir), 3);
  assert.equal(U.removeEnrolments(dir, { deviceId: DEV }), 2, 'machineId null = every Mac (device unpaired)');
  assert.equal(U.countEnrolments(dir), 1);
  assert.equal(U.removeEnrolments(dir, {}), 0, 'no device id: refuses to match everything');
  assert.equal(U.countEnrolments(dir), 1);
});

test('lib/pairing.js revoke (DELETE device) calls onRevoke once with the device id; unknown ids do not; a throwing hook never fails the revoke', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p58u7p-'));
  const seen = [];
  const devices = [{ id: 'example-dev-1', deviceName: 'example iPad', keyHash: 'h1', createdAt: 1, lastSeenAt: 1 }];
  fs.writeFileSync(path.join(dir, 'devices.json'), JSON.stringify({ devices }));
  const P = require('../lib/pairing').createPairing({ file: path.join(dir, 'devices.json'), idFile: path.join(dir, 'server-id'),
    followFile: path.join(dir, 'follow.json'), serverToken: 'example-token', log: { error() {}, warn() {}, log() {} }, onRevoke: (id) => seen.push(id) });
  assert.equal(P.revoke('nope'), false);
  assert.deepEqual(seen, [], 'unknown id: no cleanup');
  assert.equal(P.revoke('example-dev-1'), true);
  assert.deepEqual(seen, ['example-dev-1']);
  assert.equal(P.revoke('example-dev-1'), false, 'second revoke: gone already');
  assert.deepEqual(seen, ['example-dev-1']);
  // a throwing hook never fails the revoke
  fs.writeFileSync(path.join(dir, 'd2.json'), JSON.stringify({ devices }));
  const P2 = require('../lib/pairing').createPairing({ file: path.join(dir, 'd2.json'), idFile: path.join(dir, 'server-id'),
    followFile: path.join(dir, 'follow.json'), serverToken: 'example-token', log: { error() {}, warn() {}, log() {} }, onRevoke: () => { throw new Error('boom'); } });
  assert.equal(P2.revoke('example-dev-1'), true);
});

test('server.js wires pairing onRevoke to the unlock run (forgetDevice, every Mac) and watches the switch file', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  assert.match(src, /onRevoke: \(id\) => onDeviceRevokedUnlock\(id\)/);
  assert.match(src, /unlockRun\.forgetDevice\(id, null\)/);
  assert.match(src, /fs\.watch\(unlockStateDir,[^\n]*SWITCH_FILE[^\n]*switchChanged/);
  const ws = fs.readFileSync(path.join(__dirname, '..', 'lib', 'screen-ws.js'), 'utf8');
  assert.match(ws, /case 'unlock_revoke': return onUnlock\(msg\)/);
  assert.match(ws, /msg\.t === 'unlock_revoke'[^\n]*revokeOwn\(msg, c\)/);
});

test('start log says created vs loaded (VM proof can tell them apart); old helper without `key` still logs ready', async () => {
  for (const [line, want] of [['{"key":"created","keyId":"0123456789abcdef","outcome":"ready"}', 'unlock-key: created'],
    ['{"key":"loaded","keyId":"0123456789abcdef","outcome":"ready"}', 'unlock-key: loaded'],
    ['{"keyId":"0123456789abcdef","outcome":"ready"}', 'unlock-key: ready'],
    ['{"key":"created","outcome":"unknown"}', 'unlock-key: unknown']]) {
    const logs = [];
    const out = await ensureUnlockKey({ pubPath: '/x/' + PUB_FILE, mkdir: () => {}, lookup: () => ({ bin: '/b' }),
      execFile: (b, a, o, cb) => cb(line.includes('unknown') ? Object.assign(new Error('x'), { code: 5 }) : null, line + '\n'), log: (m) => logs.push(m) });
    assert.equal(out, line.includes('unknown') ? 'unknown' : 'ready');
    assert.deepEqual(logs, [want]);
  }
  assert.equal(LIMITS.unlock.keyEnsureMs > 0, true);
});
