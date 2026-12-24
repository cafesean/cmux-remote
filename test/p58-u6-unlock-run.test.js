'use strict';
// p58 U6: Bridge unlock run with a fake helper (specs §§ 13.3, 13.8, 13.9a, 13.18-F/G; cases.md F03 F06 F08 F09 F10
// F15 F24 F27). Example values only. The relay never sees plaintext: the envelope is the U5 app-sealed fixture.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createUnlock } = require('../lib/unlock');
const { createUnlockRun, readSwitch, ATTEMPTS_FILE, SWITCH_FILE } = require('../lib/unlock-run');

const FIX = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'p58-u5-app-sealed.json'), 'utf8'));
const CASE = FIX.cases.find((c) => c.op === 'unlock') || FIX.cases[0];
const KID = CASE.keyId;
const ENV = CASE.envelope;

function rig(over = {}) {
  const dir = over.dir || fs.mkdtempSync(path.join(os.tmpdir(), 'p58u6-'));
  let t = over.t0 || 1_000_000;
  let seq = 0;
  const logs = [];
  const frames = [];
  const cancels = [];
  const state = { locked: true, control: true, switch: 'on', ready: true, enrolled: true, helper: over.helper || (() => ({ result: 'ok', verified: true })) };
  const unlock = createUnlock({ now: () => t, randomBytes: (n) => Buffer.alloc(n, ++seq), keyId: () => KID });
  const removed = [];
  const run = createUnlockRun({
    stateDir: dir, unlock, now: () => t, log: (m) => logs.push(m),
    setT: (fn, ms) => setTimeout(fn, ms), clearT: clearTimeout,
    helper: { open: async (f) => { frames.push(f); return state.helper(f); }, cancel: async (id) => { cancels.push(id); } },
    lockProbe: async (o) => { assert.equal(o.fresh, true); return { locked: state.locked }; },
    enrolment: () => state.enrolled ? { accountId: 'example-user', credentialVersion: 1, layout: 'com.apple.keylayout.US' } : null,
    macSwitch: over.realSwitch ? undefined : () => state.switch,
    readiness: 'readiness' in over ? over.readiness : async () => (state.ready === true ? { ready: true } : { ready: false, reason: state.ready }),
    onRemove: (r) => removed.push(r),
    limits: over.limits,
  });
  const conn = { deviceId: 'example-ipad-1', sessionId: 's1', machineId: 'example-mac-1', control: () => state.control };
  let n = 0;
  async function attempt(c = conn) {
    const ch = await run.begin({ reqId: 'r' + (++n) }, c);
    if (ch.result) return ch;
    return run.run({ type: 'unlock', reqId: 'r' + n, opId: 'op' + n, credentialVersion: 1, challengeId: ch.challengeId, envelope: ENV }, c);
  }
  return { dir, run, unlock, state, frames, cancels, logs, removed, conn, attempt, adv: (ms) => { t += ms; } };
}

test('ok: envelope relayed byte-identical in an unlock_open frame; plaintext nowhere', async () => {
  const r = rig();
  const out = await r.attempt();
  assert.equal(out.result, 'ok');
  assert.equal(r.frames.length, 1);
  assert.equal(r.frames[0].type, 'unlock_open');
  assert.equal(r.frames[0].envelope, ENV);
  assert.equal(r.frames[0].accountId, 'example-user');
  const all = JSON.stringify(out) + JSON.stringify(r.frames) + r.logs.join('\n') + fs.readFileSync(path.join(r.dir, ATTEMPTS_FILE), 'utf8');
  const p = Buffer.from(CASE.plaintext, 'utf8');
  assert.ok(!all.includes(CASE.plaintext));
  assert.ok(!all.includes(p.toString('base64')));
  assert.ok(!all.includes(p.toString('hex')));
  assert.ok(!r.logs.join('\n').includes(ENV), 'envelope never logged');
});

test('refusals before any helper work: not locked (F03), no control (F09), switch off/unset (F10), not ready (§ 13.18-L: F23 F25 F29), not enrolled', async () => {
  const cases = [
    ['locked', false, 'not_locked'], ['control', false, 'not_controller'], ['switch', 'off_by_owner', 'unlock_off_on_mac'],
    ['switch', 'unset', 'unlock_off_on_mac'], ['ready', 'unsupported_mac_os', 'unsupported_mac_os'], ['ready', 'route_permission_missing', 'route_permission_missing'], ['ready', 'helper_unavailable', 'helper_unavailable'], ['enrolled', false, 'not_enrolled'],
  ];
  for (const [k, v, want] of cases) {
    const r = rig();
    r.state[k] = v;
    const out = await r.attempt();
    assert.equal(out.result, want, k + '=' + v);
    assert.equal(r.frames.length, 0, 'helper never called for ' + k);
    const a = r.run.attempts('example-mac-1');
    assert.ok(!a || a.tries === 0, 'refused op does not keep a try for ' + k);
  }
});

test('Mac switch default (no pref file) = unset = refuse', async () => {
  const r = rig({ realSwitch: true });
  assert.equal(readSwitch(r.dir), 'unset');
  assert.equal((await r.attempt()).result, 'unlock_off_on_mac');
  fs.writeFileSync(path.join(r.dir, SWITCH_FILE), JSON.stringify({ v: 1, mac: 'on' }));
  assert.equal((await r.attempt()).result, 'ok');
});

test('F24 rate limit: 3 submissions per 300 s per Mac, the 4th refused with retryAfterMs; shared by several iPads', async () => {
  const r = rig({ helper: () => ({ result: 'unknown', verified: true }) });
  const other = { ...r.conn, deviceId: 'example-ipad-2', sessionId: 's2' };
  assert.equal((await r.attempt()).result, 'unknown');
  r.adv(1000);
  assert.equal((await r.attempt(other)).result, 'unknown');
  r.adv(1000);
  assert.equal((await r.attempt()).result, 'unknown');
  r.adv(1000);
  const fourth = await r.attempt(other);
  assert.equal(fourth.result, 'rate_limited');
  assert.equal(fourth.retryAfterMs, 300000 - 3000);
  assert.equal(r.frames.length, 3);
  r.adv(300000 - 3000 + 1);
  assert.equal((await r.attempt()).result, 'unknown');
});

test('counter persisted: a Bridge restart keeps tries and strikes (atomic file, no secret)', async () => {
  const r = rig({ helper: () => ({ result: 'rejected', verified: true }) });
  assert.equal((await r.attempt()).result, 'rejected');
  const file = JSON.parse(fs.readFileSync(path.join(r.dir, ATTEMPTS_FILE), 'utf8'));
  assert.equal(file.macs['example-mac-1'].tries.length, 1);
  assert.deepEqual(file.macs['example-mac-1'].strikes, { 'example-user|1': 1 });
  // restart: a fresh run on the same state dir
  const r2 = rig({ dir: r.dir, helper: () => ({ result: 'rejected', verified: true }) });
  assert.equal(r2.run.attempts('example-mac-1').tries, 1);
  const second = await r2.attempt();
  assert.equal(second.result, 'rejected');
  assert.equal(second.removed, true, '2nd confirmed rejection across a restart removes the credential');
  assert.equal(r2.removed.length, 1);
  assert.equal(fs.readdirSync(r.dir).filter((f) => f.endsWith('.tmp')).length, 0);
});

test('only confirmed rejected counts toward the 2-strike delete; unknown/timeout never do; ok resets', async () => {
  let next = 'rejected';
  const r = rig({ helper: () => ({ result: next, verified: true }), limits: { rateMax: 10 } });
  assert.equal((await r.attempt()).removed, undefined);
  next = 'unknown'; assert.equal((await r.attempt()).removed, undefined);
  next = 'helper_crashed'; assert.equal((await r.attempt()).removed, undefined);
  next = 'ok'; assert.equal((await r.attempt()).result, 'ok');
  assert.deepEqual(r.run.attempts('example-mac-1').strikes, {});
  assert.equal(r.run.attempts('example-mac-1').tries, 0, 'unlock success clears the rate window');
  next = 'rejected'; assert.equal((await r.attempt()).removed, undefined, 'success between rejections resets');
});

test('F08 restricted: backoff persisted, further tries refused until retryAfterMs', async () => {
  const r = rig({ helper: () => ({ result: 'restricted', verified: true }) });
  const out = await r.attempt();
  assert.equal(out.result, 'restricted');
  assert.equal(out.retryAfterMs, 300000);
  const r2 = rig({ dir: r.dir });
  r2.adv(1000);
  const again = await r2.attempt();
  assert.equal(again.result, 'restricted');
  assert.ok(again.retryAfterMs > 0);
  assert.equal(r2.frames.length, 0);
});

test('stopped before verification refunds the try (§ 13.18-F)', async () => {
  const r = rig({ helper: () => ({ result: 'field_not_ready', verified: false }) });
  assert.equal((await r.attempt()).result, 'field_not_ready');
  assert.equal(r.run.attempts('example-mac-1').tries, 0);
});

test('F15 replayed or expired challenge refused, try refunded', async () => {
  const r = rig();
  const ch = await r.run.begin({ reqId: 'a' }, r.conn);
  const msg = { type: 'unlock', reqId: 'a', opId: 'opA', credentialVersion: 1, challengeId: ch.challengeId, envelope: ENV };
  assert.equal((await r.run.run(msg, r.conn)).result, 'ok');
  assert.equal((await r.run.run({ ...msg, opId: 'opB' }, r.conn)).result, 'challenge_invalid');
  const ch2 = await r.run.begin({ reqId: 'b' }, r.conn);
  r.adv(15001);
  assert.equal((await r.run.run({ ...msg, opId: 'opC', challengeId: ch2.challengeId }, r.conn)).result, 'challenge_invalid');
  assert.equal(r.frames.length, 1);
});

test('one op at a time; busy() blocks normal input; disconnect (endSession) and revoke cancel the pending unlock', async () => {
  let release;
  const r = rig({ helper: () => new Promise((res) => { release = res; }) });
  const p = r.attempt();
  await new Promise((res) => setImmediate(res));
  assert.equal(r.run.busy('example-mac-1'), true);
  const ch = await r.run.begin({ reqId: 'x' }, r.conn);
  assert.equal((await r.run.run({ type: 'unlock', reqId: 'x', opId: 'opX', credentialVersion: 1, challengeId: ch.challengeId, envelope: ENV }, r.conn)).result, 'busy');
  r.run.endSession('s1');
  assert.deepEqual(r.cancels, ['op1']);
  release({ result: 'cancelled', verified: false });
  const out = await p;
  assert.equal(out.result, 'cancelled');
  assert.equal(r.run.busy('example-mac-1'), false);
  assert.equal(r.run.attempts('example-mac-1').tries, 0, 'cancel before verification refunds');

  const r2 = rig({ helper: () => new Promise((res) => { release = res; }) });
  const p2 = r2.attempt();
  await new Promise((res) => setImmediate(res));
  r2.run.revoke('example-ipad-1');
  assert.deepEqual(r2.cancels, ['op1']);
  release({ result: 'too_late', verified: true });
  assert.equal((await p2).result, 'too_late');
});

test('unlock_cancel from the same session; unknown op answered unknown_op', async () => {
  let release;
  const r = rig({ helper: () => new Promise((res) => { release = res; }) });
  const p = r.attempt();
  await new Promise((res) => setImmediate(res));
  assert.equal(r.run.cancel({ opId: 'nope' }, r.conn).result, 'unknown_op');
  assert.equal(r.run.cancel({ opId: 'op1' }, { ...r.conn, sessionId: 'other' }).result, 'unknown_op');
  assert.equal(r.run.cancel({ opId: 'op1' }, r.conn).result, 'cancelled');
  release({ result: 'cancelled', verified: false });
  await p;
  assert.equal(r.run.status({ opId: 'op1' }, r.conn).result, 'cancelled', 'F27 unlock_status reconciles the final result');
});

test('helper silent past helperResultMs = unknown, refunded (no helper word that OpenDirectory was reached), never a strike', async () => {
  const r = rig({ helper: () => new Promise(() => {}), realTimeout: true, limits: { helperResultMs: 20 } });
  const out = await r.attempt();
  assert.equal(out.result, 'unknown');
  assert.equal(r.run.attempts('example-mac-1').tries, 0);
  assert.deepEqual(r.run.attempts('example-mac-1').strikes, {});
});

test('U6e charging: only answers that reached OpenDirectory are charged, each class', async () => {
  // Always reached OpenDirectory: charged whatever the flag says.
  for (const res of ['ok', 'rejected', 'restricted', 'helper_crashed']) {
    const r = rig({ helper: () => ({ result: res, verified: false }), limits: { rateMax: 10 } });
    assert.equal((await r.attempt()).result, res);
    const a = r.run.attempts('example-mac-1');
    assert.equal(res === 'ok' ? 0 : a.tries, res === 'ok' ? 0 : 1, res + ' charged (ok then clears the window)');
  }
  // Never reached OpenDirectory: refunded even if a helper claimed verified.
  for (const res of ['busy', 'bad_request', 'key_changed', 'helper_unavailable', 'bridge_too_old', 'challenge_invalid',
    'unsupported_mac_os', 'route_permission_missing', 'verify_unavailable', 'bad_chars', 'too_short', 'not_locked', 'field_not_ready']) {
    const r = rig({ helper: () => ({ result: res, verified: true }) });
    assert.equal((await r.attempt()).result, res);
    assert.equal(r.run.attempts('example-mac-1').tries, 0, res + ' refunded');
  }
  // Either side of the verify call: charged only on the helper's own verified:true.
  for (const res of ['target_changed', 'unknown', 'cancelled', 'too_late', 'wake_failed', 'wrong_user']) {
    for (const v of [true, false, undefined]) {
      const r = rig({ helper: () => ({ result: res, verified: v }) });
      assert.equal((await r.attempt()).result, res);
      assert.equal(r.run.attempts('example-mac-1').tries, v === true ? 1 : 0, res + ' verified=' + v);
    }
  }
  // Bridge-side timeout (no helper word) and codes outside the union: refunded.
  for (const hr of [{ result: 'unknown', timeout: true, verified: true }, { result: 'unknown', bridgeSide: true }, { result: 'made_up', verified: true }]) {
    const r = rig({ helper: () => hr });
    await r.attempt();
    assert.equal(r.run.attempts('example-mac-1').tries, 0, JSON.stringify(hr));
  }
  const thrown = rig({ helper: () => { throw new Error('gone'); } });
  assert.equal((await thrown.attempt()).result, 'helper_crashed');
  assert.equal(thrown.run.attempts('example-mac-1').tries, 1, 'envelope handed off, helper gone: charged (F21, no free guesses)');
  const exited = rig({ helper: () => ({ result: 'helper_crashed', bridgeSide: true }) });
  await exited.attempt();
  assert.equal(exited.run.attempts('example-mac-1').tries, 1, 'helper exit mid-op: charged');
});

test('readiness probe missing or throwing or off-union = not ready at unlock_begin (fail closed, no challenge, helper never called)', async () => {
  for (const readiness of [undefined, async () => { throw new Error('x'); }, async () => ({ ready: false, reason: 'made_up' })]) {
    const r = rig({ readiness });
    const out = await r.attempt();
    assert.equal(out.result, 'helper_unavailable');
    assert.equal(out.challengeId, undefined);
    assert.equal(r.frames.length, 0);
    const a = r.run.attempts('example-mac-1');
    assert.ok(!a || a.tries === 0);
  }
});

test('§ 13.18-A: unlock_begin answers unsupported_mac_os (and any not-ready reason) before a challenge; setup_verify begin too', async () => {
  for (const reason of ['unsupported_mac_os', 'route_permission_missing', 'bridge_too_old']) {
    const r = rig(); r.state.ready = reason;
    for (const op of ['unlock', 'setup_verify']) {
      const ch = await r.run.begin({ reqId: 'b', op }, r.conn);
      assert.equal(ch.result, reason, op + ' ' + reason);
      assert.equal(ch.challengeId, undefined);
    }
  }
  const r = rig(); let flip = true;
  r.state.ready = true;
  const ch = await r.run.begin({ reqId: 'b' }, { ...r.conn, control: () => { const v = flip; flip = false; return v; } });
  assert.equal(ch.result, 'not_controller', 'gate re-checked after the readiness await');
});

test('§ 13.18-A: an unsupported macOS (27) names its major on every refusal; no challenge', async () => {
  const r = rig({ readiness: async () => ({ ready: false, reason: 'unsupported_mac_os', macOS: 27 }) });
  for (const op of ['unlock', 'setup_verify']) {
    const ch = await r.run.begin({ reqId: 'b', op }, r.conn);
    assert.equal(ch.result, 'unsupported_mac_os', op); assert.equal(ch.macOS, 27, op); assert.equal(ch.challengeId, undefined, op);
  }
  const other = rig({ readiness: async () => ({ ready: false, reason: 'route_permission_missing', macOS: 27 }) });
  const ch = await other.run.begin({ reqId: 'b', op: 'unlock' }, other.conn);
  assert.equal(ch.result, 'route_permission_missing'); assert.equal('macOS' in ch, false);
});

test('unlock is not a normal input type (KEY_ALLOW / INPUT_T not widened)', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'screen-ws.js'), 'utf8');
  const m = src.match(/INPUT_T\s*=\s*new Set\(\[([^\]]*)\]/);
  assert.ok(m, 'INPUT_T found');
  assert.ok(!/unlock/.test(m[1]));
  const ss = fs.readFileSync(path.join(__dirname, '..', 'lib', 'screen-stream.js'), 'utf8');
  const k = ss.match(/KEY_ALLOW[^\n]*/g) || [];
  for (const line of k) assert.ok(!/unlock/.test(line));
});
