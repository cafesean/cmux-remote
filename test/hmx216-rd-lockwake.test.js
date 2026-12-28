'use strict';
// HMX-216 RD-LOCKWAKE: on a locked Mac whose lock UI loginwindow already closed, the first key only makes loginwindow
// start the unlock and is lost (the password loses its first char). Before key/type the Bridge declares user activity
// (caffeinate -u: no key, no click), waits until the lock UI shows, then posts the items in their order. Unlocked, or
// lock UI already up: nothing extra. ONE path: the JPEG key/type route and the video route both use mac-screen lockWake.
// FAKE osascript / caffeinate / helper only: never reads the real session, never posts real input.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { createMacScreen, LIMITS } = require('../lib/mac-screen');
const S = require('../lib/screen-stream');

const fake = (body) => '#!' + process.execPath + '\n' + "'use strict';const fs=require('fs');const D=process.env.FAKE_DIR;" +
  "const ev=(l)=>fs.appendFileSync(D+'/events.log',l+'\\n');const rd=(n)=>{try{return fs.readFileSync(D+'/'+n,'utf8').trim();}catch(_){return null;}};" + body;
// lock probe: locked = file `locked`; lockUi = file `ui` ('1' up, '0' closed, absent = unknown). Input: logs `post <key|text>`.
const FAKE_OSA = fake(String.raw`
let s = ''; process.stdin.setEncoding('utf8'); process.stdin.on('data', (d) => { s += d; });
process.stdin.on('end', () => {
  const locked = fs.existsSync(D + '/locked'), u = rd('ui');
  const lockUi = u == null ? null : u === '1';
  if (s.includes('lockProbe')) { ev('probe ui=' + u); return process.stdout.write(JSON.stringify({ lockProbe: 1, locked, secureInput: locked, lockUi }) + '\n'); }
  const m = s.match(/var PARAMS=(\{.*\});/);
  const P = m ? JSON.parse(m[1]) : {};
  ev('post ' + (P.op === 'type' ? 'type:' + P.text : 'key:' + P.code));
  process.stdout.write('ok\n');
});
`);
// caffeinate -u: logs `wake <args>`; with file `wakeShows` the lock UI comes up (loginwindow's answer to user activity).
const FAKE_CAFF = fake("ev('wake ' + process.argv.slice(2).join(' ')); if (fs.existsSync(D + '/wakeShows')) fs.writeFileSync(D + '/ui', '1');");

function mkScreen(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lockwake-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const [n, src] of [['osascript', FAKE_OSA], ['caffeinate', FAKE_CAFF]]) fs.writeFileSync(path.join(dir, n), src, { mode: 0o755 });
  const env = { SCREEN_VIEW: '1', SCREEN_CONTROL: '1', SCREEN_OSASCRIPT_BIN: path.join(dir, 'osascript'), SCREEN_CAFFEINATE_BIN: path.join(dir, 'caffeinate') };
  const lines = [];
  const ms = createMacScreen({ env, host: '127.0.0.1', log: (l) => lines.push(l), childEnv: () => ({ PATH: '/usr/bin:/bin', FAKE_DIR: dir }) });
  const set = (n, v) => (v == null ? fs.rmSync(path.join(dir, n), { force: true }) : fs.writeFileSync(path.join(dir, n), v));
  const events = () => { try { return fs.readFileSync(path.join(dir, 'events.log'), 'utf8').split('\n').filter(Boolean); } catch (_) { return []; } };
  return { ms, set, events, lines };
}
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
// the fake caffeinate is detached: its event lands a moment after the spawn
const until = async (f, ms = 3000) => { const t0 = Date.now(); while (!f()) { if (Date.now() - t0 > ms) throw new Error('timeout'); await tick(10); } };

test('JPEG route, locked + lock UI closed: one wake before the first key, keys after the UI shows, in order, once each', async (t) => {
  const { ms, set, events, lines } = mkScreen(t);
  set('locked', '1'); set('ui', '0'); set('wakeShows', '1');
  // a burst as the app sends it on the lock screen: Backspace, then the password chars (example text only)
  const rs = await Promise.all([ms.input('key', { key: 'delete', mods: [] }), ms.input('type', { text: 'x' }), ms.input('type', { text: 'y' })]);
  for (const r of rs) assert.equal(r.status, 200);
  const ev = events();
  const posts = ev.filter((l) => l.startsWith('post '));
  assert.deepEqual(posts, ['post key:51', 'post type:x', 'post type:y'], 'keys in their order, nothing posted twice');
  assert.equal(ev.filter((l) => l.startsWith('wake ')).length, 1, 'one wake for the burst');
  assert.equal(ev.find((l) => l.startsWith('wake ')), 'wake -u -t 1', 'the wake is caffeinate -u (user activity), never a key or a click');
  const iWake = ev.findIndex((l) => l.startsWith('wake ')), iShown = ev.indexOf('probe ui=1'), iPost = ev.indexOf('post key:51');
  assert.ok(iWake >= 0 && iWake < iShown && iShown < iPost, 'wake -> lock UI seen up -> first key: ' + ev.join(' | '));
  assert.ok(lines.some((l) => /^screen-input: lock_wake route=jpeg shown=true waitedMs=\d+$/.test(l)), lines.join('\n'));
});

test('JPEG route: no wake when the Mac is unlocked, or locked with the lock UI already up', async (t) => {
  const { ms, set, events, lines } = mkScreen(t);
  assert.equal((await ms.input('key', { key: 'delete', mods: [] })).status, 200);
  assert.equal((await ms.input('type', { text: 'x' })).status, 200);
  set('locked', '1'); set('ui', '1');
  await ms.lockState({ fresh: true });
  assert.equal((await ms.input('type', { text: 'y' })).status, 200);
  await tick(150);
  assert.deepEqual(events().filter((l) => l.startsWith('post ')), ['post key:51', 'post type:x', 'post type:y']);
  assert.equal(events().filter((l) => l.startsWith('wake ')).length, 0, 'no wake');
  assert.equal(lines.filter((l) => l.includes('lock_wake')).length, 0);
});

test('JPEG route: clicks never wake; an unknown lock UI state (no notify key) never waits', async (t) => {
  const { ms, set, events } = mkScreen(t);
  set('locked', '1'); set('ui', '0');
  assert.equal((await ms.input('tap', { fx: 0.5, fy: 0.5 })).status, 200);
  set('ui', null);
  await ms.lockState({ fresh: true });
  assert.equal((await ms.input('type', { text: 'x' })).status, 200);
  await tick(150);
  assert.equal(events().filter((l) => l.startsWith('wake ')).length, 0);
  assert.equal(events().filter((l) => l.startsWith('post ')).length, 2);
});

test('JPEG route: a wake that never shows the UI waits at most SCREEN_LOCK_WAKE_WAIT_MS, still posts, and is not repeated', async (t) => {
  const { ms, set, events, lines } = mkScreen(t);
  set('locked', '1'); set('ui', '0');   // no wakeShows: the UI stays closed
  const t0 = Date.now();
  assert.equal((await ms.input('type', { text: 'x' })).status, 200);
  const took = Date.now() - t0;
  assert.ok(took >= LIMITS.SCREEN_LOCK_WAKE_WAIT_MS && took < LIMITS.SCREEN_LOCK_WAKE_WAIT_MS + 2000, 'bounded wait, took ' + took);
  assert.ok(lines.some((l) => /lock_wake route=jpeg shown=false/.test(l)));
  const t1 = Date.now();
  assert.equal((await ms.input('type', { text: 'y' })).status, 200);
  assert.ok(Date.now() - t1 < LIMITS.SCREEN_LOCK_WAKE_WAIT_MS, 'the miss is remembered: no second wait');
  await until(() => events().some((l) => l.startsWith('wake ')));
  assert.equal(events().filter((l) => l.startsWith('wake ')).length, 1);
  assert.deepEqual(events().filter((l) => l.startsWith('post ')), ['post type:x', 'post type:y']);
  // the UI seen up again (a later lock) re-arms the wake
  set('ui', '1'); await ms.lockState({ fresh: true });
  set('ui', '0'); set('wakeShows', '1');
  // HMX-216 RD lag: a cached answer (<= SCREEN_LOCK_CACHE_MS old) that says the UI is up decides, with no fresh probe per
  // key; a lock that closes its UI again is seen once that answer expires.
  await tick(LIMITS.SCREEN_LOCK_CACHE_MS + 50);
  assert.equal((await ms.input('type', { text: 'z' })).status, 200);
  await until(() => events().filter((l) => l.startsWith('wake ')).length === 2);
});

// ---- video route: screen-stream input() awaits the same lockWake before it sends the batch to the helper ----
function fakeHelperProc(ops) {
  const p = new EventEmitter();
  p.stdout = new EventEmitter(); p.stderr = new EventEmitter();
  p.stdin = { destroyed: false, on: () => {}, write: (l) => { ops.push(JSON.parse(l)); return true; } };
  p.kill = () => {};
  return p;
}
function mkStream(t, lock, wakeImpl) {
  const ops = [], order = [];
  const ss = S.createScreenStream({ lookup: () => ({ bin: '/nonexistent' }), spawn: () => fakeHelperProc(ops),
    flags: { view: true, control: true }, log: () => {}, focusPollMs: 60000, stopAfterMs: 50, jxaRelease: async () => 'ok',
    lockState: async () => lock.v, lockWake: async (o) => { order.push('wake:' + o.route); await wakeImpl(); order.push('woke'); return { wake: true, shown: true } } });
  t.after(() => ss.stopAll());
  const inputs = () => ops.filter((o) => o.op === 'input');
  return { ss, ops, order, inputs };
}

test('video route, locked: the wake runs before the batch reaches the helper; items keep their order', async (t) => {
  const lock = { v: { locked: true, secureInput: true, secureInputOwner: 'loginwindow' } };
  let release; const gate = new Promise((r) => { release = r; });
  const { ss, order, inputs } = mkStream(t, lock, () => gate);
  assert.ok(ss.attach(7, 1, { write: () => {} }).ok);
  assert.ok((await ss.openControl(7, 1, 1)).ok);
  const p = ss.input({ gen: 1, epoch: 1, items: [{ seq: 1, t: 'key', key: 'delete', mods: [] }, { seq: 2, t: 'type', text: 'x' }, { seq: 3, t: 'type', text: 'y' }] });
  await tick(20);
  assert.deepEqual(order, ['wake:video'], 'waiting on the wake');
  assert.equal(inputs().length, 0, 'nothing sent to the helper before the lock UI is up');
  release();
  assert.equal((await p).status, 200);
  assert.deepEqual(order, ['wake:video', 'woke']);
  assert.equal(inputs().length, 1);
  assert.deepEqual(inputs()[0].items.map((i) => i.seq), [1, 2, 3], 'one send, items in order, none twice');
});

test('video route: no wake when unlocked, and none for a click-only batch while locked', async (t) => {
  const lock = { v: { locked: false, secureInput: false, secureInputOwner: null } };
  const { ss, order, inputs } = mkStream(t, lock, async () => {});
  assert.ok(ss.attach(7, 1, { write: () => {} }).ok);
  assert.ok((await ss.openControl(7, 1, 1)).ok);
  assert.equal((await ss.input({ gen: 1, epoch: 1, items: [{ seq: 1, t: 'key', key: 'delete', mods: [] }, { seq: 2, t: 'type', text: 'x' }] })).status, 200);
  lock.v = { locked: true, secureInput: true, secureInputOwner: 'loginwindow' };
  assert.equal((await ss.input({ gen: 1, epoch: 1, items: [{ seq: 3, t: 'tap', fx: 0.5, fy: 0.5 }] })).status, 200);
  assert.deepEqual(order, [], 'no wake');
  assert.deepEqual(inputs().map((o) => o.items.map((i) => i.seq)), [[1, 2], [3]]);
});
