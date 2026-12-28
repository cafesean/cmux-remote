'use strict';
// HMX-216 RD lock-screen typing lag (Sean 2026-12-28 15:4x: "Why does RD feel so slow? Typing has huge lag", typing his
// password into the Mac mini lock screen from his iPhone). On a locked Mac every key/type batch ran lockWake, and lockWake
// read the lock state FRESH (osascript JXA + ioreg + ps) before it looked at the cached answer, so each keystroke paid a
// whole probe (~100 ms on an idle Mac, seconds on a loaded one) while the server keeps one input POST in flight.
// Lock UI already up = nothing to wake: the cached answer decides, no fresh probe per key.
// FAKE osascript / caffeinate only: never reads the real session, never posts real input.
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


test('locked + lock UI up: a typed burst reads the lock state at most once, not once per key', async (t) => {
  const { ms, set, events, lines } = mkScreen(t);
  set('locked', '1'); set('ui', '1');
  await ms.lockState({ fresh: true });
  const before = events().filter((l) => l.startsWith('probe ')).length;
  for (const ch of 'abcdefgh') assert.equal((await ms.input('type', { text: ch })).status, 200);
  const ev = events();
  const probes = ev.filter((l) => l.startsWith('probe ')).length - before;
  assert.deepEqual(ev.filter((l) => l.startsWith('post ')), [...'abcdefgh'].map((c) => 'post type:' + c), 'every key once, in order');
  assert.ok(probes <= 1, 'lock probes during the burst: ' + probes + ' (one per key = the lag)');
  assert.equal(ev.filter((l) => l.startsWith('wake ')).length, 0, 'UI up: no wake');
  assert.equal(lines.filter((l) => l.includes('lock_wake')).length, 0);
});

test('locked + lock UI closed: still one wake before the first key (RD-LOCKWAKE kept)', async (t) => {
  const { ms, set, events } = mkScreen(t);
  set('locked', '1'); set('ui', '0'); set('wakeShows', '1');
  for (const ch of 'xy') assert.equal((await ms.input('type', { text: ch })).status, 200);
  const ev = events();
  assert.equal(ev.filter((l) => l.startsWith('wake ')).length, 1);
  const iWake = ev.findIndex((l) => l.startsWith('wake ')), iPost = ev.indexOf('post type:x');
  assert.ok(iWake >= 0 && iWake < iPost, ev.join(' | '));
  assert.deepEqual(ev.filter((l) => l.startsWith('post ')), ['post type:x', 'post type:y']);
});
