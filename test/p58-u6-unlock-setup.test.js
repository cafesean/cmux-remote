'use strict';
// p58 U6d: setup_verify through lib/unlock-run.js with a fake helper (specs §§ 13.3 setup row, 13.7a, 13.18-D/F/I;
// cases.md F06 F08 F10 F12 F15 F20 F24 F30 F34). Example values only; the envelope is the U5 app-sealed fixture.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createUnlock } = require('../lib/unlock');
const { createUnlockRun, ATTEMPTS_FILE } = require('../lib/unlock-run');
const { LIMITS } = require('../config/limits');

const FIX = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'p58-u5-app-sealed.json'), 'utf8'));
const CASE = FIX.cases.find((c) => c.op === 'setup_verify');
const US = 'com.apple.keylayout.US';

function rig(over = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p58u6d-'));
  let t = 1_000_000, seq = 0;
  const frames = [], logs = [];
  const state = { control: true, switch: 'unset', release: true, enrolled: null,
    helper: over.helper || (() => ({ result: 'verified', verified: true, layout: US })) };
  const unlock = createUnlock({ now: () => t, randomBytes: (n) => Buffer.alloc(n, ++seq), keyId: () => CASE.keyId });
  const run = createUnlockRun({
    stateDir: dir, unlock, now: () => t, log: (m) => logs.push(m), setT: setTimeout, clearT: clearTimeout,
    helper: { open: async (f) => { frames.push(f); return state.helper(f); }, cancel: async () => {} },
    lockProbe: async () => { throw new Error('setup never probes the lock'); },
    enrolment: () => state.enrolled, setupAccount: () => 'example-user',
    macSwitch: () => state.switch, releaseEnabled: () => state.release,
  });
  const conn = { deviceId: CASE.deviceId, sessionId: 's1', machineId: CASE.machineId, control: () => state.control, credOk: () => true };
  let n = 0;
  async function attempt(c = conn, extra = {}) {
    const ch = run.begin({ t: 'unlock_begin', op: 'setup_verify', reqId: 'r' + (++n) }, c);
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

test('setup gate (§ 13.3): no enrolment needed; control, release, off_by_owner refuse before the helper', async () => {
  for (const [k, v, want] of [['control', false, 'not_controller'], ['release', false, 'release_off'], ['switch', 'off_by_owner', 'unlock_off_on_mac']]) {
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
  const ch = r.run.begin({ op: 'setup_verify', reqId: 'x' }, r.conn);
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
