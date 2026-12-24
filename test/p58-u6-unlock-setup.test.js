'use strict';
// p58 U6d: setup_verify through lib/unlock-run.js with a fake helper (specs §§ 13.3 setup row, 13.7a, 13.18-D/F/I;
// cases.md F06 F08 F10 F12 F15 F20 F24 F30 F34). Example values only; the envelope is the U5 app-sealed fixture.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createUnlock } = require('../lib/unlock');
const { createUnlockRun, setupAccountFrom, ATTEMPTS_FILE } = require('../lib/unlock-run');
const { LIMITS } = require('../config/limits');

const FIX = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'p58-u5-app-sealed.json'), 'utf8'));
const CASE = FIX.cases.find((c) => c.op === 'setup_verify');
const US = 'com.apple.keylayout.US';

function rig(over = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p58u6d-'));
  let t = 1_000_000, seq = 0;
  const frames = [], logs = [];
  const state = { control: true, switch: 'unset', ready: true, console: 'example-user', process: 'example-user', enrolled: null,
    helper: over.helper || (() => ({ result: 'verified', verified: true, layout: US })) };
  const unlock = createUnlock({ now: () => t, randomBytes: (n) => Buffer.alloc(n, ++seq), keyId: () => CASE.keyId });
  const run = createUnlockRun({
    stateDir: dir, unlock, now: () => t, log: (m) => logs.push(m), setT: setTimeout, clearT: clearTimeout,
    helper: { open: async (f) => { frames.push(f); return state.helper(f); }, cancel: async () => {} },
    lockProbe: async () => { throw new Error('setup never probes the lock'); },
    enrolment: () => state.enrolled,
    setupAccount: async () => setupAccountFrom({ consoleUser: state.console, processUser: state.process }),
    macSwitch: () => state.switch,
    readiness: async () => (state.ready === true ? { ready: true } : { ready: false, reason: state.ready }),
    keyId: () => state.keyId || CASE.keyId,
  });
  const conn = { deviceId: CASE.deviceId, sessionId: 's1', machineId: CASE.machineId, control: () => state.control, credOk: () => true };
  let n = 0;
  async function attempt(c = conn, extra = {}) {
    const ch = await run.begin({ t: 'unlock_begin', op: 'setup_verify', reqId: 'r' + (++n) }, c);
    if (ch.result) return ch;
    return run.setup({ t: 'setup_verify', reqId: 'r' + n, opId: 'op' + n, setupTxId: 'tx' + n, credentialVersion: ch.credentialVersion,
      challengeId: ch.challengeId, envelope: CASE.envelope, ...extra }, c);
  }
  return { run, state, frames, logs, conn, attempt, dir, adv: (ms) => { t += ms; } };
}

test('verified: envelope relayed as unlockOp setup_verify, no layout sent, layout held for commit, nothing durable', async () => {
  const r = rig();
  r.state.enrolled = { accountId: 'example-user', credentialVersion: CASE.credentialVersion - 1, layout: US };
  const out = await r.attempt();
  assert.equal(out.result, 'verified');
  assert.equal(out.setupTxId, 'tx1');
  assert.equal(out.credentialVersion, CASE.credentialVersion, 'setup takes v+1');
  assert.equal(r.frames.length, 1);
  assert.equal(r.frames[0].op, 'setup_verify');
  assert.equal(r.frames[0].envelope, CASE.envelope);
  assert.equal(r.frames[0].accountId, 'example-user');
  assert.equal(r.frames[0].layout, undefined, 'setup sends no layout: the helper captures the live one');
  const p = r.run.pendingSetup('tx1', r.conn);
  assert.equal(p.layout, US); assert.equal(p.credentialVersion, CASE.credentialVersion);
  assert.equal(r.run.pendingSetup('tx1', { ...r.conn, sessionId: 'other' }), null, 'other session cannot commit it');
  r.adv(LIMITS.unlock.commitWaitMs + 1);
  assert.equal(r.run.pendingSetup('tx1', r.conn), null, 'expires after commitWaitMs');
  assert.ok(!JSON.stringify(out).includes(CASE.plaintext) && !r.logs.join('\n').includes(CASE.envelope));
  assert.equal(r.run.attempts(CASE.machineId).tries, 1, 'a verification that reached OpenDirectory is charged');
});

test('setup gate (§ 13.3): no enrolment needed; control, readiness, off_by_owner refuse before the helper', async () => {
  for (const [k, v, want] of [['control', false, 'not_controller'], ['ready', 'unsupported_mac_os', 'unsupported_mac_os'], ['ready', 'helper_unavailable', 'helper_unavailable'], ['switch', 'off_by_owner', 'unlock_off_on_mac']]) {
    const r = rig(); r.state[k] = v;
    const out = await r.attempt();
    assert.equal(out.result, want, k);
    assert.equal(r.frames.length, 0);
  }
  const r = rig(); r.state.switch = 'on';
  assert.equal((await r.attempt()).result, 'verified', 'switch on also allows re-setup');
  const bad = await r.attempt({ ...r.conn, credOk: () => false });
  assert.equal(bad.result, 'mismatch');
});

test('accounting (§ 13.18-F): rejected charged, no strike/removal; refusals before OpenDirectory refunded; restricted backs off', async () => {
  const r = rig({ helper: () => ({ result: 'rejected', verified: true }) });
  assert.equal((await r.attempt()).result, 'rejected');
  assert.equal(r.run.attempts(CASE.machineId).tries, 1);
  assert.deepEqual(r.run.attempts(CASE.machineId).strikes, {});
  for (const res of ['layout_unsupported', 'bad_chars', 'too_short', 'verify_unavailable', 'key_changed', 'challenge_invalid']) {
    const q = rig({ helper: () => ({ result: res, verified: false }) });
    const out = await q.attempt();
    assert.equal(out.result, res);
    assert.equal(q.run.attempts(CASE.machineId).tries, 0, res + ' refunded');
  }
  const x = rig({ helper: () => ({ result: 'restricted', verified: true }) });
  const out = await x.attempt();
  assert.equal(out.result, 'restricted'); assert.equal(out.retryAfterMs, LIMITS.unlock.lockoutBackoffMs);
  assert.equal((await x.attempt()).result, 'restricted', 'next try refused during backoff');
  assert.equal(x.frames.length, 1);
});

test('verified without a supported layout = layout_unsupported (F34), never held for commit; unknown codes = unknown', async () => {
  const r = rig({ helper: () => ({ result: 'verified', verified: true, layout: 'com.apple.keylayout.French' }) });
  assert.equal((await r.attempt()).result, 'layout_unsupported');
  assert.equal(r.run.pendingSetup('tx1', r.conn), null);
  const u = rig({ helper: () => ({ result: 'ok', verified: true }) });
  assert.equal((await u.attempt()).result, 'unknown', '`ok` is not a setup answer');
});

test('one in-flight op per Mac (F30), challenge single use (F15), rate limit 4th refused (F24)', async () => {
  let release;
  const r = rig({ helper: () => new Promise((res) => { release = () => res({ result: 'verified', verified: true, layout: US }); }) });
  const p1 = r.attempt();
  await new Promise((s) => setImmediate(s));
  assert.equal((await r.attempt()).result, 'busy');
  release(); assert.equal((await p1).result, 'verified');
  r.state.helper = () => ({ result: 'verified', verified: true, layout: US });
  const ch = await r.run.begin({ op: 'setup_verify', reqId: 'x' }, r.conn);
  const m = { reqId: 'x', opId: 'opx', setupTxId: 'txx', credentialVersion: ch.credentialVersion, challengeId: ch.challengeId, envelope: CASE.envelope };
  assert.equal((await r.run.setup(m, r.conn)).result, 'verified');
  assert.equal((await r.run.setup({ ...m, opId: 'opy' }, r.conn)).result, 'challenge_invalid');
  assert.equal((await r.attempt()).result, 'verified');
  const out = await r.attempt();
  assert.equal(out.result, 'rate_limited'); assert.ok(out.retryAfterMs > 0);
  assert.equal(JSON.parse(fs.readFileSync(path.join(r.dir, ATTEMPTS_FILE), 'utf8')).v, 1);
});

test('bad requests refused before any work', async () => {
  const r = rig();
  for (const m of [null, { opId: 'a', credentialVersion: 1 }, { opId: 'a', setupTxId: '', credentialVersion: 1 }, { opId: 'a', setupTxId: 'x'.repeat(65), credentialVersion: 1 }, { opId: 'a', setupTxId: 't', credentialVersion: '1' }]) {
    assert.equal((await r.run.setup(m, r.conn)).result, 'bad_request');
  }
  assert.equal(r.frames.length, 0);
});

// ---- p58 U6e: setup account = console user; setup_commit (§§ 13.7a, 13.18-D/I; cases.md F17 F35) ----
const { readEnrolment, readSwitch, parseConsoleUser, readConsoleUser, ENROL_FILE } = require('../lib/unlock-run');

test('setup account is the console user; Bridge process user != console user (or nobody at the console) = wrong_user (F17), refunded, helper never called', async () => {
  for (const [con, proc] of [['other-user', 'example-user'], [null, 'example-user']]) {
    const r = rig(); r.state.console = con; r.state.process = proc;
    const out = await r.attempt();
    assert.equal(out.result, 'wrong_user');
    assert.equal(r.frames.length, 0);
    assert.equal(r.run.attempts(CASE.machineId).tries, 0);
  }
  const r = rig(); r.state.console = 'example-user'; r.state.process = 'example-user';
  assert.equal((await r.attempt()).result, 'verified');
  assert.equal(r.frames[0].accountId, 'example-user');
  assert.equal(parseConsoleUser('<dictionary> {\n  GID : 20\n  Name : example-user\n  UID : 501\n}\n'), 'example-user');
  assert.equal(parseConsoleUser('<dictionary> {\n  Name : loginwindow\n}\n'), null);
  assert.equal(parseConsoleUser('  No such key\n'), null);
  assert.equal(await readConsoleUser(LIMITS.unlock, (cb) => cb('  Name : example-user\n')), 'example-user');
});

async function verifiedSetup(r) {
  const out = await r.attempt();
  assert.equal(out.result, 'verified');
  return { reqId: 'c1', setupTxId: out.setupTxId, credentialVersion: out.credentialVersion };
}

test('setup_commit after verify ok: enrolment written atomically (no password), strikes reset, unset -> on, idempotent', async () => {
  const r = rig();
  const c = await verifiedSetup(r);
  const ack = await r.run.commit(c, r.conn);
  assert.deepEqual(ack, { t: 'unlock_result', reqId: 'c1', setupTxId: c.setupTxId, credentialVersion: c.credentialVersion, result: 'committed' });
  const raw = fs.readFileSync(path.join(r.dir, ENROL_FILE), 'utf8');
  assert.ok(!raw.includes(CASE.plaintext) && !raw.includes(CASE.envelope));
  const j = JSON.parse(raw);
  assert.equal(j.items.length, 1);
  assert.deepEqual(Object.keys(j.items[0]).sort(), ['accountId', 'atMs', 'credentialVersion', 'deviceId', 'keyId', 'layout', 'machineId']);
  assert.deepEqual(readEnrolment(r.dir, CASE.deviceId, CASE.machineId), { accountId: 'example-user', credentialVersion: c.credentialVersion, layout: US });
  assert.equal(j.items[0].keyId, CASE.keyId);
  assert.equal(readSwitch(r.dir), 'on', 'a successful commit moves unset to on (§ 13.7a)');
  assert.deepEqual(await r.run.commit(c, r.conn), ack, 'repeat commit = same ack');
  assert.equal(r.run.pendingSetup(c.setupTxId, r.conn), null, 'committed: no longer pending');
  assert.ok(fs.readdirSync(r.dir).every((f) => !f.endsWith('.tmp')));
});

test('setup_commit late, by another device or session, other version, unknown id = setup_unknown; nothing enrolled', async () => {
  const r = rig();
  const c = await verifiedSetup(r);
  for (const [m, conn] of [
    [c, { ...r.conn, deviceId: 'example-ipad-9' }],
    [c, { ...r.conn, sessionId: 's2' }],
    [{ ...c, credentialVersion: c.credentialVersion + 1 }, r.conn],
    [{ ...c, setupTxId: 'tx-none' }, r.conn],
  ]) assert.equal((await r.run.commit(m, conn)).result, 'setup_unknown');
  r.adv(LIMITS.unlock.commitWaitMs + 1);
  assert.equal((await r.run.commit(c, r.conn)).result, 'setup_unknown', 'late');
  assert.equal(fs.existsSync(path.join(r.dir, ENROL_FILE)), false);
  assert.equal(readSwitch(r.dir), 'unset');
  assert.equal((await r.run.commit({ setupTxId: '', credentialVersion: 1 }, r.conn)).result, 'bad_request');
});

test('setup_commit gate (§ 13.3 setup row): control, readiness, off_by_owner, key changed', async () => {
  for (const [k, v, want] of [['control', false, 'not_controller'], ['ready', 'route_permission_missing', 'route_permission_missing'],
    ['switch', 'off_by_owner', 'unlock_off_on_mac'], ['keyId', 'fedcba9876543210', 'key_changed']]) {
    const r = rig();
    const c = await verifiedSetup(r);
    r.state[k] = v;
    assert.equal((await r.run.commit(c, r.conn)).result, want, k);
    assert.equal(fs.existsSync(path.join(r.dir, ENROL_FILE)), false, k);
  }
});

test('unlock after commit passes the enrolment gate (real enrolment file) and carries the committed version + layout', async () => {
  const r = rig();
  const c = await verifiedSetup(r);
  assert.equal((await r.run.commit(c, r.conn)).result, 'committed');
  const { createUnlock } = require('../lib/unlock');
  let t = 2_000_000; const frames = [];
  const run2 = createUnlockRun({ stateDir: r.dir, unlock: createUnlock({ now: () => t, randomBytes: (n) => Buffer.alloc(n, 7), keyId: () => CASE.keyId }),
    now: () => t, log: () => {}, helper: { open: async (f) => { frames.push(f); return { result: 'ok', verified: true }; } },
    lockProbe: async () => ({ locked: true }), enrolment: (d, m) => readEnrolment(r.dir, d, m),
    readiness: async () => ({ ready: true }) });
  const ch = await run2.begin({ op: 'unlock', reqId: 'u1' }, r.conn);
  assert.equal(ch.result, undefined, 'begin passes the enrolment gate: ' + ch.result);
  assert.equal(ch.credentialVersion, c.credentialVersion);
  const other = await run2.begin({ op: 'unlock', reqId: 'u2' }, { ...r.conn, deviceId: 'example-ipad-9' });
  assert.equal(other.result, 'not_enrolled', 'another device is not enrolled by this commit');
});
