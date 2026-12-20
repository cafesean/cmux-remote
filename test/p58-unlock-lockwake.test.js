'use strict';
// p58 x RD-LOCKWAKE: the unlock run uses mac-screen lockWake (one path with the JPEG and video routes) before the
// helper gets the unlock_open frame, and flags lockUiLive only when the lock-UI notify key then read true. A cancel
// during the wake answers `cancelled` and the frame is never sent. setup_verify (no typing) does not wake.
// Fake helper; example values only.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('events');
const S = require('../lib/screen-stream');

function fakeSpawn(rec) {
  return () => {
    const p = new EventEmitter();
    p.stdout = new EventEmitter(); p.stderr = new EventEmitter();
    let buf = '';
    p.stdin = { destroyed: false, on() {}, write(s) {
      buf += s; let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1); const j = JSON.parse(line); rec.stdin.push(j);
        if (j.op === 'unlock_open') {
          const meta = Buffer.from(JSON.stringify({ kind: 'unlock_result', opId: j.opId, result: 'ok', verified: true, charsPosted: 3, returnPosted: true }));
          setImmediate(() => p.stdout.emit('data', S.frame(S.encodePacket({ type: 5, gen: 1, seq: 1 }, meta))));
        }
      }
      return true;
    } };
    p.kill = () => {};
    return p;
  };
}
function rig(lockWake) {
  const rec = { stdin: [], wakes: [] };
  const ss = S.createScreenStream({ spawn: fakeSpawn(rec), lookup: () => ({ bin: '/example/hm-screen-stream' }),
    flags: { view: true, control: true }, log: () => {}, stopAfterMs: 50,
    lockWake: async (o) => { rec.wakes.push(o.route); return lockWake(); } });
  ss.attach(1, 1, { write: () => {} });
  return { rec, ss };
}
const frame = (op, opId = 'op-1') => ({ op, opId, envelope: 'AAAA', machineId: 'example-mac', deviceId: 'example-ipad',
  credentialVersion: 1, keyId: 'example-key', challengeId: 'c1', nonce: 'AAAAAAAAAAAAAAAAAAAAAA==', expiresAtMs: 2e12,
  accountId: 'example-user', ...(op === 'unlock' ? { layout: 'com.apple.keylayout.US' } : {}) });
const opened = (rec) => rec.stdin.filter((j) => j.op === 'unlock_open');

test('unlock: lockWake runs before the frame; lock UI then up -> lockUiLive true', async () => {
  const { rec, ss } = rig(() => ({ wake: true, shown: true, ls: { locked: true, lockUi: true } }));
  const r = await ss.unlockOpen(frame('unlock'));
  assert.equal(r.result, 'ok');
  assert.deepEqual(rec.wakes, ['unlock']);
  assert.equal(opened(rec).length, 1); assert.equal(opened(rec)[0].lockUiLive, true);
});

test('unlock: lock-UI key unreadable or never shown -> no lockUiLive (helper keeps the U1-proved rule)', async () => {
  for (const lw of [{ wake: false }, { wake: true, shown: false, ls: { locked: true, lockUi: false } }, { wake: false, ls: { locked: true, lockUi: null } }, null]) {
    const { rec, ss } = rig(() => lw);
    assert.equal((await ss.unlockOpen(frame('unlock'))).result, 'ok');
    assert.equal(opened(rec).length, 1); assert.equal('lockUiLive' in opened(rec)[0], false, JSON.stringify(lw));
  }
  const { rec, ss } = rig(() => { throw new Error('probe failed'); });
  assert.equal((await ss.unlockOpen(frame('unlock'))).result, 'ok', 'a failed wake never blocks the run');
  assert.equal('lockUiLive' in opened(rec)[0], false);
});

test('setup_verify does not wake (nothing is typed) and never carries lockUiLive', async () => {
  const { rec, ss } = rig(() => ({ wake: true, shown: true, ls: { locked: true, lockUi: true } }));
  assert.equal((await ss.unlockOpen(frame('setup_verify'))).result, 'ok');
  assert.deepEqual(rec.wakes, []); assert.equal('lockUiLive' in opened(rec)[0], false);
});

test('cancel during the wake: cancelled, frame never sent; same opId during the wake answers busy', async () => {
  let release; const gate = new Promise((r) => { release = r; });
  const { rec, ss } = rig(() => gate.then(() => ({ wake: true, shown: true, ls: { locked: true, lockUi: true } })));
  const p = ss.unlockOpen(frame('unlock'));
  assert.deepEqual(await ss.unlockOpen(frame('unlock')), { result: 'busy', verified: false });
  assert.equal(ss.unlockCancel('op-1'), true);
  release();
  assert.deepEqual(await p, { result: 'cancelled', verified: false });
  assert.equal(opened(rec).length, 0);
  assert.equal(rec.stdin.some((j) => j.op === 'unlock_cancel'), false);
});
