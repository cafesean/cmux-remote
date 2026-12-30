'use strict';
// p58 U3 Bridge part (specs § 13.7a/b, § 13.18-D/E; implementation § U3): setup_verify checks the password against the
// Mac account (the helper's in-process OpenDirectory verifyPassword on the console user) BEFORE setup_commit can make
// anything durable. The fake checker below stands in for OpenDirectory (the helper's verifyOnly), so no real account
// is touched. The Bridge holds a setup for commit only on the helper's `verified` WITH its word that the
// OpenDirectory call ran (`verified: true`); anything else is not a verified setup. Example values only.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createUnlock } = require('../lib/unlock');
const { createUnlockRun, setupAccountFrom, ENROL_FILE, readSwitch } = require('../lib/unlock-run');

const FIX = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'p58-u5-app-sealed.json'), 'utf8'));
const CASE = FIX.cases.find((c) => c.op === 'setup_verify');
const US = 'com.apple.keylayout.US';

// Fake checker = OpenDirectory for one local account. Answers like UnlockRunner.verifyOnly does on the wire.
function helperWith(checker) {
  const seen = [];
  const open = (frame) => {
    seen.push(frame.accountId);
    switch (checker(frame.accountId)) {
      case 'ok': return { result: 'verified', verified: true, layout: US };
      case 'wrong': return { result: 'rejected', verified: true };
      case 'locked': return { result: 'restricted', verified: true };
      default: return { result: 'verify_unavailable', verified: false };
    }
  };
  return { open, seen };
}

function rig(helperOpen) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p58u3-'));
  let t = 1_000_000, seq = 0;
  const logs = [];
  const unlock = createUnlock({ now: () => t, randomBytes: (n) => Buffer.alloc(n, ++seq), keyId: () => CASE.keyId });
  const run = createUnlockRun({
    stateDir: dir, unlock, now: () => t, log: (m) => logs.push(m), setT: setTimeout, clearT: clearTimeout,
    helper: { open: async (f) => helperOpen(f), cancel: async () => {} },
    lockProbe: async () => { throw new Error('setup never probes the lock'); },
    enrolment: () => null,
    setupAccount: async () => setupAccountFrom({ consoleUser: 'example-user', processUser: 'example-user' }),
    macSwitch: () => 'unset',
    readiness: async () => ({ ready: true }),
    keyId: () => CASE.keyId,
  });
  const conn = { deviceId: CASE.deviceId, sessionId: 's1', machineId: CASE.machineId, control: () => true, credOk: () => true };
  let n = 0;
  async function verifyThenCommit() {
    const ch = await run.begin({ t: 'unlock_begin', op: 'setup_verify', reqId: 'r' + (++n) }, conn);
    assert.equal(ch.result, undefined, 'challenge issued');
    const v = await run.setup({ t: 'setup_verify', reqId: 'r' + n, opId: 'op' + n, setupTxId: 'tx' + n,
      credentialVersion: ch.credentialVersion, challengeId: ch.challengeId, envelope: CASE.envelope }, conn);
    const c = await run.commit({ t: 'setup_commit', reqId: 'c' + n, setupTxId: 'tx' + n, credentialVersion: ch.credentialVersion }, conn);
    return { v, c };
  }
  const enrolled = () => fs.existsSync(path.join(dir, ENROL_FILE));
  return { run, dir, logs, verifyThenCommit, enrolled };
}

test('U3 setup_verify checks the password against the Mac account before setup_commit: wrong = rejected and nothing to commit; right = verified, then committed', async () => {
  let right = false;
  const h = helperWith((account) => (account === 'example-user' && right ? 'ok' : 'wrong'));
  const r = rig(h.open);
  const bad = await r.verifyThenCommit();
  assert.equal(bad.v.result, 'rejected');
  assert.equal(bad.c.result, 'setup_unknown', 'a rejected password cannot be committed');
  assert.equal(r.enrolled(), false);
  assert.equal(readSwitch(r.dir), 'unset');
  right = true;
  const good = await r.verifyThenCommit();
  assert.equal(good.v.result, 'verified');
  assert.equal(good.c.result, 'committed');
  assert.equal(r.enrolled(), true);
  assert.deepEqual(h.seen, ['example-user', 'example-user'], 'checked against the console user of this Mac');
  const raw = fs.readFileSync(path.join(r.dir, ENROL_FILE), 'utf8');
  assert.ok(!raw.includes(CASE.plaintext) && !raw.includes(CASE.envelope), 'no password in the enrolment');
  assert.ok(!r.logs.join('\n').includes(CASE.plaintext), 'the password is never logged');
});

test('U3 account locked or checker unavailable: nothing held, setup_commit = setup_unknown, nothing enrolled', async () => {
  for (const [verdict, want] of [['locked', 'restricted'], ['down', 'verify_unavailable']]) {
    const r = rig(helperWith(() => verdict).open);
    const { v, c } = await r.verifyThenCommit();
    assert.equal(v.result, want, verdict);
    assert.equal(c.result, 'setup_unknown', verdict);
    assert.equal(r.enrolled(), false, verdict);
  }
});

test('U3 a helper `verified` without its OpenDirectory word (verified !== true) is not a verified setup: unknown, refunded, never committed', async () => {
  for (const answer of [{ result: 'verified', layout: US }, { result: 'verified', verified: false, layout: US }]) {
    const r = rig(() => answer);
    const { v, c } = await r.verifyThenCommit();
    assert.equal(v.result, 'unknown', JSON.stringify(answer));
    assert.equal(r.run.attempts(CASE.machineId).tries, 0, 'the password did not reach OpenDirectory: refunded');
    assert.equal(c.result, 'setup_unknown');
    assert.equal(r.enrolled(), false);
  }
});
