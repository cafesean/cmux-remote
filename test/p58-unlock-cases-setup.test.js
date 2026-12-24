'use strict';
// p58 U9 (cases.md F12 F17 F20 F30 F34 F35): the setup_verify / setup_commit half of the Bridge-surface failure ids,
// through lib/unlock-run.js with a fake helper (pattern test/p58-u6-unlock-setup.test.js). Example values only.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createUnlock } = require('../lib/unlock');
const { createUnlockRun, setupAccountFrom, readSwitch, ENROL_FILE } = require('../lib/unlock-run');
const { LIMITS } = require('../config/limits');

const FIX = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'p58-u5-app-sealed.json'), 'utf8'));
const CASE = FIX.cases.find((c) => c.op === 'setup_verify');
const US = 'com.apple.keylayout.US';
const tick = () => new Promise((res) => setImmediate(res));

function rig(over = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p58u9s-'));
  let t = 1_000_000, seq = 0;
  const frames = [];
  const state = { control: true, switch: 'unset', ready: true, console: 'example-user', process: 'example-user',
    helper: over.helper || (() => ({ result: 'verified', verified: true, layout: US })) };
  const unlock = createUnlock({ now: () => t, randomBytes: (n) => Buffer.alloc(n, ++seq), keyId: () => CASE.keyId });
  const run = createUnlockRun({
    stateDir: dir, unlock, now: () => t, log: () => {}, setT: setTimeout, clearT: clearTimeout,
    helper: { open: async (f) => { frames.push(f); return state.helper(f); }, cancel: async () => {} },
    lockProbe: async () => { throw new Error('setup never probes the lock'); },
    enrolment: () => null,
    setupAccount: async () => setupAccountFrom({ consoleUser: state.console, processUser: state.process }),
    macSwitch: () => state.switch,
    readiness: async () => (state.ready === true ? { ready: true } : { ready: false, reason: state.ready }),
    keyId: () => state.keyId || CASE.keyId,
  });
  const conn = { deviceId: CASE.deviceId, sessionId: 's1', machineId: CASE.machineId, control: () => state.control, credOk: () => true };
  let n = 0;
  async function attempt(c = conn) {
    const ch = await run.begin({ t: 'unlock_begin', op: 'setup_verify', reqId: 'r' + (++n) }, c);
    if (ch.result) return ch;
    return run.setup({ t: 'setup_verify', reqId: 'r' + n, opId: 'op' + n, setupTxId: 'tx' + n, credentialVersion: ch.credentialVersion,
      challengeId: ch.challengeId, envelope: CASE.envelope }, c);
  }
  const tries = () => { const a = run.attempts(CASE.machineId); return a ? a.tries : 0; };
  return { dir, run, state, frames, conn, attempt, tries, adv: (ms) => { t += ms; } };
}
const nothingSaved = (r) => { assert.equal(fs.existsSync(path.join(r.dir, ENROL_FILE)), false); assert.equal(readSwitch(r.dir), 'unset'); };
async function verified(r) {
  const out = await r.attempt(); assert.equal(out.result, 'verified');
  return { reqId: 'c1', setupTxId: out.setupTxId, credentialVersion: out.credentialVersion };
}

test('F12 setup with untypable or too-short characters → bad_chars / too_short, refunded, nothing saved, not held for commit', async () => {
  for (const code of ['bad_chars', 'too_short']) {
    const r = rig({ helper: () => ({ result: code, verified: true }) });
    const out = await r.attempt();
    assert.equal(out.result, code); assert.equal(r.tries(), 0, code + ' refunded');
    assert.equal(r.run.pendingSetup('tx1', r.conn), null); nothingSaved(r);
    assert.equal((await r.run.commit({ reqId: 'c', setupTxId: 'tx1', credentialVersion: out.credentialVersion }, r.conn)).result, 'setup_unknown');
  }
});

test('F17 setup: Mac console user != Bridge process user, or nobody logged in → wrong_user, refunded, helper never called, nothing saved', async () => {
  for (const [con, proc] of [['other-user', 'example-user'], [null, 'example-user'], ['', 'example-user']]) {
    const r = rig(); r.state.console = con; r.state.process = proc;
    const out = await r.attempt();
    assert.equal(out.result, 'wrong_user', String(con));
    assert.equal(r.frames.length, 0); assert.equal(r.tries(), 0); nothingSaved(r);
  }
  assert.deepEqual(setupAccountFrom({ consoleUser: 'a', processUser: 'a' }), { account: 'a' });
});

test('F20 setup with the verification service unavailable → verify_unavailable, refunded, nothing saved', async () => {
  const r = rig({ helper: () => ({ result: 'verify_unavailable', verified: true }) });
  const out = await r.attempt();
  assert.equal(out.result, 'verify_unavailable'); assert.equal(r.tries(), 0); nothingSaved(r);
});

test('F30 setup while an unlock/setup is in flight on this Mac → busy, refused before reservation; the first op completes', async () => {
  let release;
  const r = rig({ helper: () => new Promise((res) => { release = res; }) });
  const p = r.attempt(); await tick(); await tick(); await tick();
  const before = r.tries();
  const ch = await r.run.begin({ t: 'unlock_begin', op: 'setup_verify', reqId: 'b' }, r.conn);
  const out = await r.run.setup({ t: 'setup_verify', reqId: 'b', opId: 'opB', setupTxId: 'txB', credentialVersion: ch.credentialVersion, challengeId: ch.challengeId, envelope: CASE.envelope }, r.conn);
  assert.equal(out.result, 'busy'); assert.equal(out.setupTxId, 'txB'); assert.equal(r.tries(), before); assert.equal(r.frames.length, 1);
  release({ result: 'verified', verified: true, layout: US });
  assert.equal((await p).result, 'verified');
});

test('F34 Mac input source at setup not supported (or unreadable) → layout_unsupported, refused, refunded when OD not reached, nothing saved, not held', async () => {
  for (const layout of ['com.apple.keylayout.Dvorak-Example', '', undefined]) {
    const r = rig({ helper: () => ({ result: 'verified', verified: true, layout }) });
    const out = await r.attempt();
    assert.equal(out.result, 'layout_unsupported', String(layout));
    assert.equal(r.run.pendingSetup('tx1', r.conn), null); nothingSaved(r);
  }
  const helperSays = rig({ helper: () => ({ result: 'layout_unsupported', verified: false }) });
  assert.equal((await helperSays.attempt()).result, 'layout_unsupported');
  assert.equal(helperSays.tries(), 0, 'refused before OpenDirectory: refunded');
});

test('F35 setup_commit for a late, other-device, other-session, other-version or unknown setup → setup_unknown, submits nothing, nothing enrolled', async () => {
  const r = rig();
  const c = await verified(r);
  const tries = r.tries(), frames = r.frames.length;
  for (const [m, conn] of [
    [c, { ...r.conn, deviceId: 'example-ipad-9' }],
    [c, { ...r.conn, sessionId: 's2' }],
    [{ ...c, credentialVersion: c.credentialVersion + 1 }, r.conn],
    [{ ...c, setupTxId: 'tx-none' }, r.conn],
  ]) assert.equal((await r.run.commit(m, conn)).result, 'setup_unknown');
  r.adv(LIMITS.unlock.commitWaitMs + 1);
  assert.equal((await r.run.commit(c, r.conn)).result, 'setup_unknown', 'late');
  assert.equal(r.tries(), tries, 'commit takes no attempt'); assert.equal(r.frames.length, frames, 'commit submits nothing');
  nothingSaved(r);
});
