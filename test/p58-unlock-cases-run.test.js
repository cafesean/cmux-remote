'use strict';
// p58 U9 (specs § 13.18-M, cases.md): one test per Bridge-surface failure id, named with the id. Unlock run side:
// lib/unlock-run.js with a fake helper (pattern test/p58-u6-unlock-run.test.js). Setup side: p58-unlock-cases-setup.test.js.
// Wire side: p58-unlock-cases-ws.test.js. Helper side: native/hyprmux-bridge/Tests/.../UnlockCasesTests.swift.
// Asserts per row: result code (config/unlock-results.json), attempt accounting (charged / refunded / strike), nothing
// handed to the helper where the row says nothing is typed. U9b closed every gap: no `todo` is left.
// Example values and made-up passwords only; the envelope is the U5 app-sealed fixture.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createUnlock } = require('../lib/unlock');
const { createUnlockRun, unlockCapability, macOsMajor, readEnrolment, ATTEMPTS_FILE, ENROL_FILE } = require('../lib/unlock-run');

const FIX = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'p58-u5-app-sealed.json'), 'utf8'));
const CASE = FIX.cases.find((c) => c.op === 'unlock') || FIX.cases[0];
const CODES = new Set(require('../config/unlock-results.json').results.map((r) => r.code));
const MAC = 'example-mac-1';
const tick = () => new Promise((res) => setImmediate(res));
const sleep = (ms) => new Promise((res) => setTimeout(res, ms));

function rig(over = {}) {
  const dir = over.dir || fs.mkdtempSync(path.join(os.tmpdir(), 'p58u9-'));
  let t = over.t0 || 1_000_000, seq = 0;
  const frames = [], cancels = [], logs = [], removed = [];
  const state = { locked: true, control: true, switch: 'on', ready: true, enrolled: true,
    helper: over.helper || (() => ({ result: 'ok', verified: true })) };
  const unlock = createUnlock({ now: () => t, randomBytes: (n) => Buffer.alloc(n, ++seq), keyId: () => CASE.keyId });
  const run = createUnlockRun({
    stateDir: dir, unlock, now: () => t, log: (m) => logs.push(m), setT: setTimeout, clearT: clearTimeout,
    helper: { open: async (f) => { frames.push(f); return state.helper(f); }, cancel: async (id) => { cancels.push(id); } },
    lockProbe: async () => ({ locked: state.locked }),
    enrolment: () => (state.enrolled ? { accountId: 'example-user', credentialVersion: 1, layout: 'com.apple.keylayout.US' } : null),
    macSwitch: () => state.switch,
    readiness: 'readiness' in over ? over.readiness : async () => (state.ready === true ? { ready: true } : { ready: false, reason: state.ready }),
    onRemove: (r) => removed.push(r), limits: over.limits,
  });
  const conn = { deviceId: 'example-ipad-1', sessionId: 's1', machineId: MAC, control: () => state.control, credOk: () => true };
  let n = 0;
  async function attempt(c = conn, extra = {}) {
    const ch = await run.begin({ reqId: 'r' + (++n) }, c);
    if (ch.result) return ch;
    return run.run({ type: 'unlock', reqId: 'r' + n, opId: 'op' + n, credentialVersion: 1, challengeId: ch.challengeId, envelope: CASE.envelope, ...extra }, c);
  }
  const tries = () => { const a = run.attempts(MAC); return a ? a.tries : 0; };
  const strikes = () => { const a = run.attempts(MAC); return a ? a.strikes : {}; };
  return { dir, run, state, frames, cancels, logs, removed, conn, attempt, tries, strikes, adv: (ms) => { t += ms; } };
}
const refused = (r, out, code) => {   // refused before the helper: nothing typed, nothing charged, never a strike
  assert.equal(out.result, code); assert.ok(CODES.has(out.result));
  assert.equal(r.frames.length, 0, 'helper never called: nothing typed');
  assert.equal(r.tries(), 0, 'no try kept');
  assert.deepEqual(r.strikes(), {});
};

test('F03 locked=false (fresh probe) → not_locked, nothing typed, refunded, kept', async () => {
  const r = rig(); r.state.locked = false;
  const out = await r.attempt();
  refused(r, out, 'not_locked');
  assert.equal(r.state.enrolled, true);
});

test('F04 wake_failed after the OpenDirectory verify → charged to the rate limit (OD reached), never a strike, enrolment kept', async () => {
  // Lead ruling U9b 1: the helper verifies BEFORE it wakes (UnlockRunner.run), so its wake_failed says verified:true.
  const r = rig({ helper: () => ({ result: 'wake_failed', verified: true, charsPosted: 0, returnPosted: false }) });
  const out = await r.attempt();
  assert.equal(out.result, 'wake_failed'); assert.equal(out.removed, undefined);
  assert.equal(r.tries(), 1, 'charged'); assert.deepEqual(r.strikes(), {}, 'never a strike');
  assert.equal(r.removed.length, 0); assert.equal(r.state.enrolled, true);
  // a helper that stopped before OD (verified false) is refunded
  const r2 = rig({ helper: () => ({ result: 'wake_failed', verified: false }) });
  assert.equal((await r2.attempt()).result, 'wake_failed'); assert.equal(r2.tries(), 0);
});

test('F05 field_not_ready → refunded even when the helper had already verified (ruling 6), never a strike', async () => {
  for (const verified of [false, true]) {
    const r = rig({ helper: () => ({ result: 'field_not_ready', verified, charsPosted: 0, returnPosted: false }) });
    const out = await r.attempt();
    assert.equal(out.result, 'field_not_ready');
    assert.equal(r.tries(), 0, 'verified=' + verified); assert.deepEqual(r.strikes(), {});
  }
});

test('F06 rejected: charged at hand-off, strike per (machine, account, version), 2nd confirmed rejection removes (both sides); a lost duplicate does not count; Bridge restart between keeps the count', async () => {
  const r = rig({ helper: () => ({ result: 'rejected', verified: true }) });
  const first = await r.attempt();
  assert.equal(first.result, 'rejected'); assert.equal(first.removed, undefined);
  assert.equal(r.tries(), 1, 'charged'); assert.deepEqual(r.strikes(), { 'example-user|1': 1 });
  // duplicate of the same opId/challenge: refused before the helper, no second strike
  const ch = await r.run.begin({ reqId: 'd' }, r.conn);
  const msg = { type: 'unlock', reqId: 'd', opId: 'opD', credentialVersion: 1, challengeId: ch.challengeId, envelope: CASE.envelope };
  const framesBefore = r.frames.length;
  r.state.helper = () => ({ result: 'unknown', verified: false });
  await r.run.run(msg, r.conn);                       // consumes the challenge
  assert.equal((await r.run.run(msg, r.conn)).result, 'challenge_invalid');
  assert.equal(r.frames.length, framesBefore + 1, 'the duplicate never reaches the helper');
  assert.deepEqual(r.strikes(), { 'example-user|1': 1 });
  // restart between: a fresh run on the same state dir sees the strike; the 2nd confirmed rejection removes
  const r2 = rig({ dir: r.dir, helper: () => ({ result: 'rejected', verified: true }) });
  assert.deepEqual(r2.strikes(), { 'example-user|1': 1 });
  const second = await r2.attempt();
  assert.equal(second.result, 'rejected'); assert.equal(second.removed, true);
  assert.equal(r2.removed.length, 1); assert.equal(r2.removed[0].accountId, 'example-user'); assert.equal(r2.removed[0].credentialVersion, 1);
  assert.deepEqual(r2.strikes(), {}, 'counter cleared with the credential');
});

test('F07 typed, still locked → unknown, charged when helper says OD reached, never counted toward deletion', async () => {
  const r = rig({ helper: () => ({ result: 'unknown', verified: true, returnPosted: true }), limits: { rateMax: 10 } });
  for (let i = 0; i < 3; i++) {
    const out = await r.attempt();
    assert.equal(out.result, 'unknown'); assert.equal(out.removed, undefined);
  }
  assert.equal(r.tries(), 3, 'each charged'); assert.deepEqual(r.strikes(), {}); assert.equal(r.removed.length, 0);
  const noWord = rig({ helper: () => ({ result: 'unknown' }) });   // no helper word that OD was reached: refunded
  await noWord.attempt(); assert.equal(noWord.tries(), 0);
});

test('F08 restricted: charged, Bridge backoff retryAfterMs, persisted across restart, helper not called while backed off', async () => {
  const r = rig({ helper: () => ({ result: 'restricted', verified: true }) });
  const out = await r.attempt();
  assert.equal(out.result, 'restricted'); assert.equal(out.retryAfterMs, 300000); assert.equal(r.tries(), 1);
  const persisted = JSON.parse(fs.readFileSync(path.join(r.dir, ATTEMPTS_FILE), 'utf8'));
  assert.ok(persisted.macs[MAC].restrictedUntilMs > 0);
  const r2 = rig({ dir: r.dir }); r2.adv(1000);
  const again = await r2.attempt();
  assert.equal(again.result, 'restricted'); assert.equal(again.retryAfterMs, 299000, 'deadline kept, not restarted');
  assert.equal(r2.frames.length, 0);
  r2.adv(299001);
  assert.equal((await r2.attempt()).result, 'ok', 'after the deadline the Mac is tried again');
});

test('F09 another viewer holds control → not_controller, nothing typed, no try; control lost while the helper works cancels it', async () => {
  const r = rig(); r.state.control = false;
  refused(r, await r.attempt(), 'not_controller');
  let release;
  const r2 = rig({ helper: () => new Promise((res) => { release = res; }), limits: { watchMs: 5 } });
  const p = r2.attempt(); await tick(); await tick();
  r2.state.control = false;
  await sleep(40);
  assert.deepEqual(r2.cancels, ['op1'], 'helper told to stop at its next window');
  release({ result: 'cancelled', verified: false });
  assert.equal((await p).result, 'cancelled'); assert.equal(r2.tries(), 0);
});

test('F10 Mac switch off or unset → unlock_off_on_mac, nothing typed, no try; switch turned off mid-burst cancels', async () => {
  for (const sw of ['off_by_owner', 'unset']) { const r = rig(); r.state.switch = sw; refused(r, await r.attempt(), 'unlock_off_on_mac'); }
  let release;
  const r = rig({ helper: () => new Promise((res) => { release = res; }), limits: { watchMs: 5 } });
  const p = r.attempt(); await tick(); await tick();
  r.state.switch = 'off_by_owner';
  await sleep(40);
  assert.deepEqual(r.cancels, ['op1'], 'mid-burst cancel reached the helper');
  release({ result: 'cancelled', verified: false });
  assert.equal((await p).result, 'cancelled'); assert.equal(r.tries(), 0);
});

test('F12 bad_chars / too_short from the helper: refunded, nothing saved, never a strike (Bridge never sees the password)', async () => {
  for (const code of ['bad_chars', 'too_short']) {
    const r = rig({ helper: () => ({ result: code, verified: true }) });   // even if a helper claimed verified
    const out = await r.attempt();
    assert.equal(out.result, code); assert.ok(CODES.has(code));
    assert.equal(r.tries(), 0, code + ' refunded'); assert.deepEqual(r.strikes(), {});
    assert.ok(!r.logs.join('\n').includes(CASE.plaintext));
  }
});

test('F15 envelope expired or replayed → challenge_invalid, refused before verification, try refunded, kept', async () => {
  const r = rig();
  const ch = await r.run.begin({ reqId: 'a' }, r.conn);
  const msg = { type: 'unlock', reqId: 'a', opId: 'opA', credentialVersion: 1, challengeId: ch.challengeId, envelope: CASE.envelope };
  assert.equal((await r.run.run(msg, r.conn)).result, 'ok');
  const frames = r.frames.length, tries = r.tries();
  assert.equal((await r.run.run({ ...msg, opId: 'opB' }, r.conn)).result, 'challenge_invalid', 'replay');
  const ch2 = await r.run.begin({ reqId: 'b' }, r.conn);
  r.adv(15001);
  assert.equal((await r.run.run({ ...msg, opId: 'opC', challengeId: ch2.challengeId }, r.conn)).result, 'challenge_invalid', 'expired');
  assert.equal((await r.run.run({ ...msg, opId: 'opD', challengeId: 'never-issued' }, r.conn)).result, 'challenge_invalid', 'unknown id');
  assert.equal(r.frames.length, frames, 'helper never called'); assert.equal(r.tries(), tries); assert.equal(r.state.enrolled, true);
});

test('F16 lid closed / display dark: no display_off code; the dark display ends as wake_failed (charged when OD reached, never a strike), kept', async () => {
  assert.ok(!CODES.has('display_off'), 'display_off dropped from the union (U9b)');
  const r = rig({ helper: () => ({ result: 'wake_failed', verified: true }) });
  const out = await r.attempt();
  assert.equal(out.result, 'wake_failed'); assert.equal(r.tries(), 1); assert.deepEqual(r.strikes(), {}); assert.equal(r.state.enrolled, true);
  // an old helper still answering display_off is outside the union: unknown, refunded
  const old = rig({ helper: () => ({ result: 'display_off', verified: false }) });
  assert.equal((await old.attempt()).result, 'unknown'); assert.equal(old.tries(), 0);
});

test('F17 other user at the window (helper wrong_user): refunded, kept', async () => {
  const r = rig({ helper: () => ({ result: 'wrong_user', verified: false }) });
  const out = await r.attempt();
  assert.equal(out.result, 'wrong_user'); assert.equal(r.tries(), 0); assert.deepEqual(r.strikes(), {});
});

test('F17 unlock-time wrong user after OD (helper wrong_user, verified:true): charged to the rate limit, never a strike, kept', async () => {
  // Helper side: UnlockCasesTests.testF17_otherUserAtTheWindow (wrong_user before OD = verified false; after = true).
  const r = rig({ helper: () => ({ result: 'wrong_user', verified: true, charsPosted: 0, returnPosted: false }) });
  const out = await r.attempt();
  assert.equal(out.result, 'wrong_user'); assert.equal(r.tries(), 1, 'charged'); assert.deepEqual(r.strikes(), {}, 'never a strike');
  assert.equal(r.removed.length, 0); assert.equal(r.state.enrolled, true);
});

test('F18 malformed request: missing/oversize opId, non-integer version, bad envelope → bad_request, refunded, nothing typed', async () => {
  const r = rig();
  const ch = async () => (await r.run.begin({ reqId: 'x' }, r.conn)).challengeId;
  const base = { type: 'unlock', reqId: 'x', opId: 'op', credentialVersion: 1, envelope: CASE.envelope };
  for (const m of [null, { ...base, opId: undefined }, { ...base, opId: 'o'.repeat(65) }, { ...base, credentialVersion: '1' }, { ...base, credentialVersion: 1.5 }]) {
    assert.equal((await r.run.run(m && { ...m, challengeId: await ch() }, r.conn)).result, 'bad_request');
  }
  for (const envelope of ['A'.repeat(701), 'not base64!', 7, undefined]) {
    assert.equal((await r.run.run({ ...base, envelope, challengeId: await ch() }, r.conn)).result, 'bad_request', String(envelope).slice(0, 12));
  }
  assert.equal((await r.run.run({ ...base, challengeId: 7 }, r.conn)).result, 'bad_request');
  assert.equal(r.frames.length, 0); assert.equal(r.tries(), 0); assert.deepEqual(r.strikes(), {});
  const { parseMessage } = require('../lib/unlock');
  assert.equal(parseMessage('x'.repeat(2049)), null, 'oversize refused before JSON.parse');
});

test('F20 verification service unavailable → verify_unavailable, refunded (no submission result), kept', async () => {
  const r = rig({ helper: () => ({ result: 'verify_unavailable', verified: true }) });
  const out = await r.attempt();
  assert.equal(out.result, 'verify_unavailable'); assert.equal(r.tries(), 0); assert.deepEqual(r.strikes(), {});
  assert.equal(r.removed.length, 0);
});

test('F21 helper crash mid-burst → helper_crashed, charged once (fail safe), kept, never a strike', async () => {
  for (const helper of [() => { throw new Error('helper gone'); }, () => ({ result: 'helper_crashed', bridgeSide: true })]) {
    const r = rig({ helper });
    const out = await r.attempt();
    assert.equal(out.result, 'helper_crashed'); assert.equal(r.tries(), 1, 'charged once'); assert.deepEqual(r.strikes(), {});
    assert.equal(r.removed.length, 0); assert.equal(r.run.busy(MAC), false, 'op slot released');
  }
});

test('F21 helper dies mid-op: the Bridge resolves helper_crashed AND releases modifiers itself (lib/screen-stream.js unlockHelperGone → blockAndRelease)', async () => {
  const { EventEmitter } = require('events');
  const S = require('../lib/screen-stream');
  let proc = null, opened = 0, released = 0;
  const spawn = () => {
    const p = new EventEmitter(); p.stdout = new EventEmitter(); p.stderr = new EventEmitter(); p.kill = () => {};
    let buf = '';
    p.stdin = { destroyed: false, on() {}, write(s) { buf += s; let i; while ((i = buf.indexOf('\n')) >= 0) { const j = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1); if (j.op === 'unlock_open') opened++; } return true; } };
    proc = p; return p;
  };
  const ss = S.createScreenStream({ spawn, lookup: () => ({ bin: '/example/hm-screen-stream' }), flags: { view: true, control: true },
    log: () => {}, stopAfterMs: 50, jxaRelease: async () => { released++; return 'ok'; } });
  ss.attach(1, 1, { write: () => {} });
  const pending = ss.unlockOpen({ opId: 'op-f21', envelope: CASE.envelope, machineId: MAC, deviceId: 'example-ipad-1' });
  await tick();
  assert.equal(opened, 1, 'unlock_open reached the helper'); assert.equal(ss.held.empty(), true, 'nothing in the Bridge input tracker');
  proc.emit('exit', null, 'SIGSEGV');                     // helper crashes mid-burst
  assert.deepEqual(await pending, { result: 'helper_crashed', bridgeSide: true });
  await sleep(20);
  assert.ok(released >= 1, 'Bridge released modifiers (JXA) although its own held set was empty');
  assert.equal(ss.unlockPending(), 0);
  ss.stopAll();
});

test('F23 unsupported macOS (13, or no passing U1 row) → unsupported_mac_os, nothing typed, no try', async () => {
  const r = rig(); r.state.ready = 'unsupported_mac_os';
  refused(r, await r.attempt(), 'unsupported_mac_os');
  assert.equal(macOsMajor('22.6.0'), 13);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p58u9cap-'));
  for (const rel of ['22.6.0', '21.0.0', '', undefined]) {
    const cap = unlockCapability({ stateDir: dir, darwinRelease: rel, helperPresent: true, axTrusted: true });
    assert.deepEqual([cap.ready, cap.reason], [false, 'unsupported_mac_os'], String(rel));
  }
});

test('F24 rate limit: 3 per 300 s per Mac, 4th refused rate_limited with retryAfterMs; several iPads share it; restart keeps it', async () => {
  const r = rig({ helper: () => ({ result: 'unknown', verified: true }) });
  const other = { ...r.conn, deviceId: 'example-ipad-2', sessionId: 's2' };
  for (const c of [r.conn, other, r.conn]) { assert.equal((await r.attempt(c)).result, 'unknown'); r.adv(1000); }
  const fourth = await r.attempt(other);
  assert.equal(fourth.result, 'rate_limited'); assert.equal(fourth.retryAfterMs, 300000 - 3000); assert.equal(r.frames.length, 3);
  const r2 = rig({ dir: r.dir, t0: 1_000_000 + 3000 });
  assert.equal((await r2.attempt()).result, 'rate_limited', 'restart keeps the window');
  r.adv(300000); assert.equal((await r.attempt()).result, 'unknown', 'window slides');
});

test('F25 Accessibility lost after setup → route_permission_missing, nothing typed, no try; capability row not ready', async () => {
  const r = rig(); r.state.ready = 'route_permission_missing';
  refused(r, await r.attempt(), 'route_permission_missing');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p58u9ax-'));
  fs.writeFileSync(path.join(dir, 'unlock-key.pub.json'), JSON.stringify({ v: 1, keyId: '0123456789abcdef', publicKey: Buffer.alloc(32, 7).toString('base64') }));
  const cap = unlockCapability({ stateDir: dir, darwinRelease: '25.5.0', helperPresent: true, axTrusted: false, limits: { supportedMacOS: [15, 26] } });
  assert.deepEqual([cap.ready, cap.reason], [false, 'route_permission_missing']);
  assert.equal(unlockCapability({ stateDir: dir, darwinRelease: '25.5.0', helperPresent: true, axTrusted: true, limits: { supportedMacOS: [15, 26] } }).ready, true);
  const helperSide = rig({ helper: () => ({ result: 'route_permission_missing', verified: true }) });
  assert.equal((await helperSide.attempt()).result, 'route_permission_missing'); assert.equal(helperSide.tries(), 0);
});

test('F26 control stale during biometry (Bridge part): control lost between begin and unlock → not_controller, nothing typed, no try', async () => {
  // control_lost itself is the app's code (not in the Bridge result union); the Bridge refuses with not_controller.
  assert.ok(!CODES.has('control_lost'));
  const r = rig();
  const ch = await r.run.begin({ reqId: 'a' }, r.conn);
  r.state.control = false;   // another viewer took control while the biometric sheet was up
  const out = await r.run.run({ type: 'unlock', reqId: 'a', opId: 'opA', credentialVersion: 1, challengeId: ch.challengeId, envelope: CASE.envelope }, r.conn);
  refused(r, out, 'not_controller');
});

test('F27 transport lost after typing → charged; unlock_status {opId} reconciles the final result for a new session of the same device only', async () => {
  let release;
  const r = rig({ helper: () => new Promise((res) => { release = res; }) });
  const p = r.attempt(); await tick(); await tick();
  r.run.endSession('s1');                               // socket dropped after Return was posted
  release({ result: 'unknown', verified: true, returnPosted: true });
  assert.equal((await p).result, 'unknown');
  assert.equal(r.tries(), 1, 'charged');
  const back = r.run.status({ opId: 'op1' }, { ...r.conn, sessionId: 's2' });   // reconnect: new session
  assert.equal(back.result, 'unknown'); assert.equal(back.opId, 'op1');
  // U9b: another device (identity from its connection) gets the unknown-op answer, final or running
  const other = { ...r.conn, deviceId: 'example-ipad-2', sessionId: 's3' };
  assert.deepEqual(r.run.status({ opId: 'op1' }, other), { t: 'unlock_result', opId: 'op1', result: 'unknown_op' });
  assert.equal(r.run.status({ opId: 'op1' }).result, 'unknown_op', 'no connection identity = unknown op');
  let rel2;
  const r2 = rig({ helper: () => new Promise((res) => { rel2 = res; }) });
  const p2 = r2.attempt(); await tick(); await tick();
  assert.equal(r2.run.status({ opId: 'op1' }, r2.conn).result, 'running');
  assert.equal(r2.run.status({ opId: 'op1' }, { ...r2.conn, deviceId: 'example-ipad-2' }).result, 'unknown_op', 'running op hidden from other devices');
  assert.equal(r2.run.status({ opId: 'op-other' }, r2.conn).result, 'unknown_op', 'another op id is not "running"');
  rel2({ result: 'ok', verified: true }); await p2;
});

test('F28 unlock key gone / keyId not the one sealed to / envelope does not open → key_changed, refused before verification, refunded, kept', async () => {
  const r = rig({ helper: () => ({ result: 'key_changed', verified: true }) });
  const out = await r.attempt();
  assert.equal(out.result, 'key_changed'); assert.equal(r.tries(), 0); assert.deepEqual(r.strikes(), {}); assert.equal(r.removed.length, 0);
});

test('F29 helper or its key store not available → helper_unavailable, no try, kept (readiness, no helper process, helper answer)', async () => {
  const noProbe = rig({ readiness: undefined });
  refused(noProbe, await noProbe.attempt(), 'helper_unavailable');
  const r = rig(); r.state.ready = 'helper_unavailable';
  refused(r, await r.attempt(), 'helper_unavailable');
  const S = require('../lib/screen-stream');
  const ss = S.createScreenStream({ spawn: () => assert.fail('spawned'), flags: { view: true, control: true }, log: () => {} });
  assert.deepEqual(await ss.unlockOpen({ opId: 'x', envelope: 'AAAA' }), { result: 'helper_unavailable', verified: false }, 'relay with no helper');
  const keyRead = rig({ helper: () => ({ result: 'helper_unavailable', verified: true }) });   // helper Keychain read throws
  assert.equal((await keyRead.attempt()).result, 'helper_unavailable'); assert.equal(keyRead.tries(), 0);
});

test('F30 another unlock already running on this Mac → busy, refused before reservation, kept; the running op is untouched', async () => {
  let release;
  const r = rig({ helper: () => new Promise((res) => { release = res; }) });
  const p = r.attempt(); await tick(); await tick();
  assert.equal(r.run.busy(MAC), true);
  const before = r.tries();
  const ch = await r.run.begin({ reqId: 'x' }, r.conn);
  const out = await r.run.run({ type: 'unlock', reqId: 'x', opId: 'opX', credentialVersion: 1, challengeId: ch.challengeId, envelope: CASE.envelope }, r.conn);
  assert.equal(out.result, 'busy'); assert.equal(r.tries(), before, 'no reservation'); assert.equal(r.frames.length, 1);
  release({ result: 'ok', verified: true });
  assert.equal((await p).result, 'ok');
  assert.equal(r.run.busy(MAC), false);
});

test('F31 this iPad is not enrolled for this Mac (or the enrolment has no layout) → not_enrolled, nothing typed, no try', async () => {
  const r = rig(); r.state.enrolled = false;
  refused(r, await r.attempt(), 'not_enrolled');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p58u9en-'));
  const rec = { deviceId: 'example-ipad-1', machineId: MAC, accountId: 'example-user', credentialVersion: 1, keyId: CASE.keyId, atMs: 1 };
  fs.writeFileSync(path.join(dir, ENROL_FILE), JSON.stringify({ v: 1, items: [rec] }));
  assert.equal(readEnrolment(dir, 'example-ipad-1', MAC), null, 'no layout = not usable');
  fs.writeFileSync(path.join(dir, ENROL_FILE), JSON.stringify({ v: 1, items: [{ ...rec, layout: 'com.apple.keylayout.US' }] }));
  assert.equal(readEnrolment(dir, 'example-ipad-1', MAC).layout, 'com.apple.keylayout.US');
  assert.equal(readEnrolment(dir, 'example-ipad-2', MAC), null, 'another iPad');
  const unlock = createUnlock({ now: () => 1, randomBytes: (n) => Buffer.alloc(n, 1), keyId: () => CASE.keyId });
  const run = createUnlockRun({ stateDir: dir, unlock, now: () => 1, log: () => {}, helper: { open: async () => assert.fail('typed'), cancel: async () => {} },
    lockProbe: async () => ({ locked: true }), enrolment: () => ({ accountId: 'example-user', credentialVersion: 1 }),
    macSwitch: () => 'on', readiness: async () => ({ ready: true }) });
  const c = { deviceId: 'example-ipad-1', sessionId: 's1', machineId: MAC, control: () => true, credOk: () => true };
  assert.equal((await run.begin({ reqId: 'q' }, c)).result, 'not_enrolled', 'enrolment without layout');
});

test('F33 unlock_status while the op is still running → running; then the final result; unknown_op when idle', async () => {
  let release;
  const r = rig({ helper: () => new Promise((res) => { release = res; }) });
  assert.equal(r.run.status({ opId: 'op1' }, r.conn).result, 'unknown_op', 'idle');
  const p = r.attempt(); await tick(); await tick();
  assert.equal(r.run.status({ opId: 'op1' }, r.conn).result, 'running');
  assert.equal(r.tries(), 1, 'status never charges'); assert.equal(r.frames.length, 1);
  release({ result: 'ok', verified: true });
  await p;
  assert.equal(r.run.status({ opId: 'op1' }, r.conn).result, 'ok');
  assert.equal(r.run.status({ opId: 'nope' }, r.conn).result, 'unknown_op');
});
