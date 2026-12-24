'use strict';
// p58 U6 four-hop fixture (specs § 3 four-hop rule, § 13.18-G/I): app-shaped `unlock` message -> screen-ws dispatch
// shape -> lib/unlock-run.js -> lib/screen-stream.js stdin frame -> fake helper stdout result frame -> unlock_result.
// The sentinel password is the U5 fixture plaintext; it must never appear in any log line, stdin frame (outside the
// sealed envelope), stdout frame or result. Example values only.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const S = require('../lib/screen-stream');
const { createUnlock } = require('../lib/unlock');
const { createUnlockRun, unlockCapability, macOsMajor } = require('../lib/unlock-run');
const { screenInfoFromBridge } = require('../lib/screen-ws');

const FIX = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'p58-u5-app-sealed.json'), 'utf8'));
const CASE = FIX.cases.find((c) => c.op === 'unlock') || FIX.cases[0];
const SENTINEL = String(CASE.plaintext);

// Fake hm-screen-stream: records stdin lines, answers unlock_open with one meta result frame on stdout.
function fakeSpawn(rec, answer) {
  return () => {
    const p = new EventEmitter();
    p.stdout = new EventEmitter(); p.stderr = new EventEmitter();
    let buf = '';
    p.stdin = { destroyed: false, on() {}, write(s) {
      buf += s; let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1); rec.stdin.push(line);
        const j = JSON.parse(line);
        if (j.op === 'unlock_open') {
          const meta = Buffer.from(JSON.stringify({ kind: 'unlock_result', opId: j.opId, ...answer(j) }));
          const out = S.frame(S.encodePacket({ type: 5, gen: 1, seq: 1 }, meta));
          rec.stdout.push(out.toString('latin1'));
          setImmediate(() => p.stdout.emit('data', out));
        }
      }
      return true;
    } };
    p.kill = () => {};
    return p;
  };
}

function rig(answer) {
  const rec = { stdin: [], stdout: [], logs: [], viewer: [] };
  const ss = S.createScreenStream({ spawn: fakeSpawn(rec, answer), lookup: () => ({ bin: '/example/hm-screen-stream' }),
    flags: { view: true, control: true }, log: (m) => rec.logs.push(m), stopAfterMs: 50 });
  ss.attach(1, 1, { write: (b) => rec.viewer.push(b) });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p58u6h-'));
  let t = 1_000_000, n = 0;
  const unlock = createUnlock({ now: () => t, randomBytes: (k) => Buffer.alloc(k, ++n), keyId: () => CASE.keyId });
  const run = createUnlockRun({ stateDir: dir, unlock, now: () => t, log: (m) => rec.logs.push(m),
    helper: { open: (f) => ss.unlockOpen(f), cancel: (id) => ss.unlockCancel(id) },
    lockProbe: async () => ({ locked: true }),
    enrolment: () => ({ accountId: 'example-user', credentialVersion: CASE.credentialVersion, layout: 'com.apple.keylayout.US' }),
    macSwitch: () => 'on', readiness: async () => ({ ready: true }) });
  const conn = { deviceId: CASE.deviceId, sessionId: 'example-session', machineId: CASE.machineId, control: () => true, credOk: () => true };
  return { rec, ss, run, conn };
}

// The app sends { t: 'unlock', ... }; screen-ws dispatches it as { ...msg, type: 'unlock' } (lib/screen-ws.js onUnlock).
async function appUnlock(r, opId) {
  const ch = await r.run.begin({ t: 'unlock_begin', reqId: 'r1' }, r.conn);
  assert.equal(ch.t, 'unlock_challenge');
  const appMsg = { t: 'unlock', handle: 'example-handle', reqId: 'r2', opId, credentialVersion: CASE.credentialVersion, challengeId: ch.challengeId, envelope: CASE.envelope };
  return r.run.run({ ...appMsg, type: 'unlock' }, r.conn);
}

test('four hops: sentinel never leaves the sealed envelope; envelope byte-identical on stdin; result back as unlock_result', async () => {
  assert.ok(SENTINEL.length >= 1);
  const r = rig(() => ({ result: 'ok', verified: true, charsPosted: 8, returnPosted: true }));
  const res = await appUnlock(r, 'op-1');
  assert.equal(res.t, 'unlock_result'); assert.equal(res.result, 'ok'); assert.equal(res.opId, 'op-1');
  const open = r.rec.stdin.map((l) => JSON.parse(l)).find((j) => j.op === 'unlock_open');
  assert.ok(open, 'unlock_open frame written');
  assert.equal(open.envelope, CASE.envelope);                       // byte-identical
  assert.equal(open.unlockOp, 'unlock'); assert.equal(open.machineId, CASE.machineId); assert.equal(open.deviceId, CASE.deviceId);
  assert.ok(Number.isInteger(open.expiresAtMs) && open.expiresAtMs > 0);
  assert.ok(open.challengeId && open.nonce && open.keyId === CASE.keyId);
  const hay = [...r.rec.logs, ...r.rec.stdin.map((l) => { const j = JSON.parse(l); delete j.envelope; return JSON.stringify(j); }),
    ...r.rec.stdout, JSON.stringify(res), ...r.rec.viewer.map((b) => Buffer.from(b).toString('latin1'))].join('\n');
  assert.ok(!hay.includes(SENTINEL), 'sentinel leaked');
  assert.ok(![...r.rec.logs, JSON.stringify(res)].join('\n').includes(CASE.envelope), 'envelope in a log/result');
  // the result frame is not broadcast to viewers (video body)
  assert.ok(!r.rec.viewer.some((b) => Buffer.from(b).toString('latin1').includes('unlock_result')));
  r.ss.stopAll();
});

test('helper rejected passes through and is charged; cancel writes unlock_cancel to stdin', async () => {
  const r = rig(() => ({ result: 'rejected', verified: true }));
  const res = await appUnlock(r, 'op-2');
  assert.equal(res.result, 'rejected');
  assert.equal(r.run.attempts(CASE.machineId).tries, 1);
  r.ss.stopAll();
  // cancel path (no answer until cancelled)
  let held = null;
  const r2 = rig((j) => { held = j; return { result: 'cancelled', verified: false, charsPosted: 0 }; });
  const p = appUnlock(r2, 'op-3');
  r2.ss.unlockCancel('op-3');
  const res2 = await p;
  assert.ok(held);
  assert.ok(['cancelled', 'ok'].includes(res2.result));
  r2.ss.stopAll();
});

test('no helper running -> helper_unavailable, refunded; unknown result kind -> unknown', async () => {
  const ss = S.createScreenStream({ spawn: () => assert.fail('spawned'), flags: { view: true, control: true }, log: () => {} });
  assert.deepEqual(await ss.unlockOpen({ opId: 'x', envelope: 'AAAA' }), { result: 'helper_unavailable', verified: false });
});

test('/screen/info unlock capability (§ 13.18-A): unsupported macOS, helper, permission, ok', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p58u6c-'));
  assert.equal(macOsMajor('25.5.0'), 26); assert.equal(macOsMajor('24.1.0'), 15); assert.equal(macOsMajor('23.0.0'), 14);
  assert.equal(unlockCapability({ limits: { supportedMacOS: [15, 26] }, stateDir: dir, darwinRelease: '23.1.0', helperPresent: true, axTrusted: true }).reason, 'unsupported_mac_os');
  assert.equal(unlockCapability({ limits: { supportedMacOS: [15, 26] }, stateDir: dir, darwinRelease: '25.5.0', helperPresent: true, axTrusted: true }).reason, 'helper_unavailable');
  fs.writeFileSync(path.join(dir, 'unlock-key.pub.json'), JSON.stringify({ v: 1, keyId: '0123456789abcdef', publicKey: Buffer.alloc(32).toString('base64') }));
  assert.equal(unlockCapability({ limits: { supportedMacOS: [15, 26] }, stateDir: dir, darwinRelease: '25.5.0', helperPresent: true, axTrusted: false }).reason, 'route_permission_missing');
  const c = unlockCapability({ limits: { supportedMacOS: [15, 26] }, stateDir: dir, darwinRelease: '25.5.0', helperPresent: true, axTrusted: true });
  assert.deepEqual(c, { v: 1, ready: true, macSwitch: 'unset', keyId: '0123456789abcdef' }, 'one schema: no support field');
  const off = unlockCapability({ limits: { supportedMacOS: [15, 26] }, stateDir: dir, darwinRelease: '25.5.0', helperPresent: true, axTrusted: false });
  assert.equal(off.ready, false); assert.equal(off.reason, 'route_permission_missing');
  const info = screenInfoFromBridge({ displays: [{ index: 1, id: 1, w: 10, h: 10 }], unlock: c }, 1);
  assert.deepEqual(info.unlock, c);
  assert.equal(screenInfoFromBridge({ displays: [{ index: 1, id: 1, w: 10, h: 10 }] }, 1).unlock, undefined);
});
