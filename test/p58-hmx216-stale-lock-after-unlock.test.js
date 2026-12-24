'use strict';
// HMX-216 p58 (e2e run 5, after step 4): the helper unlocked the Mac (unlock_result ok) and the app reopened video at
// once. The reopened viewer's attach probe was answered from mac-screen's lock cache (filled 0.3 s before the unlock,
// SCREEN_LOCK_CACHE_MS 1 s), so it was told locked=1: the lock card flashed 0.6 s and the app reopened video a second
// time. An unlock ok makes every lock answer read before it stale: the cache is dropped, a run in flight is no longer
// shared, and a probe started before the unlock never reaches a viewer. Fake helper + fake osascript; example values only.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { createMacScreen } = require('../lib/mac-screen');
const S = require('../lib/screen-stream');

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (f, ms = 3000) => { const t0 = Date.now(); while (!f()) { if (Date.now() - t0 > ms) throw new Error('timeout'); await wait(5); } };
const sink = () => { const s = { got: [], write: (b) => s.got.push(b) }; return s; };
const metas = (s) => s.got.flatMap((b) => { const d = []; S.createDeframer({ onPacket: (p, h) => { if (h.type === 5) d.push(JSON.parse(p.subarray(S.HEADER || 42))); }, onError: () => {} }).push(b); return d; });
const locks = (s) => metas(s).filter((m) => m.kind === 'locked').map((m) => m.locked);

// Fake osascript: reads the lock file when it starts (the moment macOS is asked), answers after D/slow ms if present.
const fake = (body) => '#!' + process.execPath + '\n' + "'use strict';const fs=require('fs');const D=process.env.FAKE_DIR;" + body;
const FAKE_OSA = fake(String.raw`
let s = ''; process.stdin.setEncoding('utf8'); process.stdin.on('data', (d) => { s += d; });
process.stdin.on('end', () => {
  const locked = fs.existsSync(D + '/locked');
  fs.writeFileSync(D + '/read', String(locked));
  let slow = 0; try { slow = Number(fs.readFileSync(D + '/slow', 'utf8')) || 0; } catch (_) {}
  const out = () => process.stdout.write(JSON.stringify({ lockProbe: 1, locked, secureInput: false, lockUi: locked }) + '\n');
  if (s.includes('lockProbe')) return void setTimeout(out, slow);
  process.stdout.write('ok\n');
});
`);
function mkScreen(clock) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p58stale-'));
  fs.writeFileSync(path.join(dir, 'osascript'), FAKE_OSA, { mode: 0o755 });
  fs.writeFileSync(path.join(dir, 'locked'), '1');
  const env = { SCREEN_VIEW: '1', SCREEN_CONTROL: '1', SCREEN_OSASCRIPT_BIN: path.join(dir, 'osascript') };
  const ms = createMacScreen({ env, host: '127.0.0.1', log: () => {}, now: clock.now, childEnv: () => ({ PATH: '/usr/bin:/bin', FAKE_DIR: dir }) });
  return { ms, dir, unlockMac: () => fs.rmSync(path.join(dir, 'locked'), { force: true }) };
}
// Fake helper: unlock_open -> the Mac unlocks (loginwindow lockResult comes before the helper's answer), then ok.
function fakeSpawn(onUnlock) {
  return () => {
    const p = new EventEmitter();
    p.stdout = new EventEmitter(); p.stderr = new EventEmitter();
    let buf = '';
    p.stdin = { destroyed: false, on() {}, write(s) {
      buf += s; let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const j = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1);
        if (j.op === 'unlock_open') {
          onUnlock();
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
const frame = () => ({ op: 'unlock', opId: 'op-1', envelope: 'AAAA', machineId: 'example-mac', deviceId: 'example-ipad',
  credentialVersion: 1, keyId: 'example-key', challengeId: 'c1', nonce: 'AAAAAAAAAAAAAAAAAAAAAA==', expiresAtMs: 2e12,
  accountId: 'example-user', layout: 'com.apple.keylayout.US' });

test('r5 replay: unlock ok, video reopens 0.47 s later (inside the 1 s lock cache): the new viewer is told locked=false, never locked=true', async (t) => {
  const clock = { t: 1e6 }; clock.now = () => clock.t;
  const { ms, dir, unlockMac } = mkScreen(clock);
  const logs = [];
  const ss = S.createScreenStream({ spawn: fakeSpawn(unlockMac), lookup: () => ({ bin: '/example/hm-screen-stream' }),
    flags: { view: true, control: true }, log: (m) => logs.push(m), lockPollMs: 60000, stopAfterMs: 50,
    lockState: (o) => ms.lockState(o), lockStale: () => ms.lockStale(), lockWake: async () => ({ wake: false }) });
  t.after(() => { ss.stopAll(); fs.rmSync(dir, { recursive: true, force: true }); });
  // RD open on the locked Mac (screen 2): told locked, the answer is cached.
  const s1 = sink();
  const a1 = ss.attach(1, 1, s1);
  await until(() => locks(s1).length);
  assert.deepEqual(locks(s1), [true]);
  clock.t += 286;                                   // r5: cache filled 17:09:31.229, unlock.ok 17:09:31.515
  assert.equal((await ss.unlockOpen(frame())).result, 'ok');
  // The app hears ok, closes screen 2 and opens screen 3 (new gen) 0.47 s later: still inside SCREEN_LOCK_CACHE_MS.
  a1.detach();
  clock.t += 472;                                   // r5: viewer attach 17:09:31.987
  const s2 = sink();
  ss.attach(1, 2, s2);
  await until(() => locks(s2).length);
  await wait(50);
  assert.deepEqual(locks(s2), [false], 'the reopened viewer must not be told the pre-unlock lock state');
  assert.ok(logs.includes('screen-stream: lock locked=false owner=- viewers=1 reason=change'), logs.join('\n'));
});

test('mac-screen lockStale: a run started before it is not shared after it and never fills the cache', async (t) => {
  const clock = { t: 1e6 }; clock.now = () => clock.t;
  const { ms, dir, unlockMac } = mkScreen(clock);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'slow'), '400');
  const before = ms.lockState({});                  // asks macOS while locked; answers late
  await until(() => fs.existsSync(path.join(dir, 'read')));   // macOS was asked while still locked
  unlockMac(); fs.rmSync(path.join(dir, 'slow'));
  ms.lockStale();
  const after = ms.lockState({});
  assert.notEqual(after, before, 'a caller after lockStale starts its own read');
  assert.equal((await after).locked, false);
  assert.equal((await before).locked, true, 'callers from before keep the answer they asked for');
  assert.equal((await ms.lockState({})).locked, false, 'the late pre-unlock answer did not overwrite the cache');
});

test('screen-stream: a lock probe started before the unlock ok never reaches a viewer, even when it answers last', async (t) => {
  const probes = [];
  const ss = S.createScreenStream({ spawn: fakeSpawn(() => {}), lookup: () => ({ bin: '/example/hm-screen-stream' }),
    flags: { view: true, control: true }, log: () => {}, lockPollMs: 15, stopAfterMs: 50,
    lockState: () => new Promise((r) => probes.push(r)), lockWake: async () => ({ wake: false }) });
  t.after(() => ss.stopAll());
  const s1 = sink();
  ss.attach(1, 1, s1);
  await until(() => probes.length >= 1);
  probes[0]({ locked: true, secureInputOwner: null });
  await until(() => locks(s1).length);
  await until(() => probes.length >= 3);            // poll probes in flight (macOS slow to answer)
  assert.equal((await ss.unlockOpen(frame())).result, 'ok');
  const cut = probes.length;
  const s2 = sink();
  ss.attach(1, 2, s2);
  await until(() => probes.length > cut);
  for (let i = cut; i < probes.length; i++) probes[i]({ locked: false, secureInputOwner: null });
  await until(() => locks(s2).length);
  for (let i = 1; i < cut; i++) probes[i]({ locked: true, secureInputOwner: null });   // the pre-unlock reads land last
  await wait(60);
  assert.deepEqual(locks(s2).filter((v) => v === true), [], 'no stale locked=1 after the unlock');
  assert.equal(locks(s1).at(-1), false);
});
