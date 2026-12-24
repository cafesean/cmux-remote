'use strict';
// HMX-216 RD-LOCKVIDEO: a locked Mac's display sleeps ~30 s after each wake and ScreenCaptureKit stops the helper's
// stream. (1) screen-ws answers the helper's capture_stopped meta with a fresh stream gen (not a counted rebuild), so
// the running helper starts capture again; (2) the lock-state poll runs for every video viewer, not only with control
// open, and each lock meta sent is logged.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { createScreenWs } = require('../lib/screen-ws');
const S = require('../lib/screen-stream');

const tick = () => new Promise((r) => setImmediate(r));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const pkt = (h, payload = 'x') => S.frame(S.encodePacket(h, Buffer.from(payload)));
const metaPkt = (gen, o) => pkt({ type: 5, gen }, JSON.stringify(o));
const video = (gen, seq, grantId, flags = 0) => pkt({ type: 1, flags, gen, seq, grantId }, 'frame' + seq);

function fakeWs() {
  const w = new EventEmitter();
  w.sent = []; w.closed = null; w.bufferedAmount = 0;
  w.send = (d) => { w.sent.push(typeof d === 'string' ? JSON.parse(d) : { bin: d }); return true; };
  w.close = (code) => { if (w.closed) return; w.closed = code; w.emit('close', code); };
  w.markHello = () => {};
  w.msg = (o) => w.emit('message', JSON.stringify(o), false);
  w.texts = (t) => w.sent.filter((x) => x.t === t);
  return w;
}
function stubBridge() {
  const b = { ops: [], opens: [], closes: 0, info: { w: 1280, h: 800, displayW: 2560, displayH: 1600, fps: 30, axTrusted: true, control: true, focusSecure: false } };
  b.api = {
    open: (m, q, onChunk) => { b.opens.push(q); b.push = onChunk; setImmediate(() => onChunk(metaPkt(q.gen, { kind: 'started', gen: q.gen }))); return { close: () => { b.closes++; } }; },
    op: async (m, op) => { b.ops.push(op); },
    input: async () => ({ status: 200, body: { ok: true } }),
    info: async () => ({ ...b.info }),
  };
  return b;
}
function manualClock() {
  const c = { t: 1000000, q: [] };
  c.now = () => c.t;
  c.setT = (fn, ms) => { const h = { fn, at: c.t + Math.max(0, ms || 0) }; c.q.push(h); return h; };
  c.clearT = (h) => { const i = c.q.indexOf(h); if (i >= 0) c.q.splice(i, 1); };
  c.advance = (ms) => {
    const end = c.t + ms;
    for (;;) {
      c.q.sort((a, b) => a.at - b.at);
      const h = c.q[0];
      if (!h || h.at > end) break;
      c.q.shift(); c.t = h.at; h.fn();
    }
    c.t = end;
  };
  return c;
}
function setup() {
  const b = stubBridge(), c = manualClock(), logs = [];
  const sw = createScreenWs({ serverToken: () => 'tok', authed: () => true, findMachine: (id) => (id === 'm1' ? { id: 'm1' } : null),
    accept: () => null, refuse: () => {}, policy: null, bridge: b.api, kbps: () => 100000, log: (m) => logs.push(m),
    now: c.now, setT: c.setT, clearT: c.clearT });
  return { b, c, sw, logs };
}
const HELLO = { t: 'hello', v: 1, codecs: ['h264'], maxW: 1920, maxH: 1080, maxFps: 60, clientTs: 1 };
async function open(sw) {
  const ws = fakeWs();
  const s = sw.attach(ws, { req: {}, u: new URL('http://x/api/cmux/screen/ws?machine=m1'), m: { id: 'm1' }, display: 1, policyCtx: { cred: { kind: 'device' } } });
  ws.msg(HELLO); await tick(); await tick(); await tick();
  return { ws, s };
}
// The app answers reset{gen} with ready{gen}; the bridge's started already came. One video frame flows + is acked.
async function flowVideo(b, ws, seq = 1) {
  const gen = ws.texts('reset').at(-1).gen;
  ws.msg({ t: 'ready', gen }); await tick(); await tick();
  const g = b.ops.filter((o) => o.op === 'grant' && o.gen === gen)[0];
  b.push(video(gen, seq, g.grantId, 1));
  ws.msg({ t: 'ack', gen, seq });
  await tick();
  return gen;
}

test('capture_stopped in the live gen -> new gen (reason capture_stopped), logged, not a counted rebuild, keyframe asked', async () => {
  const { b, c, sw, logs } = setup();
  const { ws, s } = await open(sw);
  const g1 = await flowVideo(b, ws);
  assert.strictEqual(g1, 1);
  b.push(metaPkt(g1, { kind: 'error', code: 'capture_stopped', gen: g1, source: 'status' }));
  await tick(); await tick();
  assert.deepStrictEqual(ws.texts('reset').at(-1), { t: 'reset', gen: 2, reason: 'capture_stopped' });
  assert.strictEqual(b.opens.at(-1).gen, 2, 'the new gen is opened on the bridge (attach sends the running helper a start op)');
  assert.ok(logs.includes('screen-ws: capture down code=capture_stopped gen=1 spell=0'), logs.join('\n'));
  assert.ok(logs.includes('screen-ws: capture restart reason=capture_stopped gen=2 n=1'), logs.join('\n'));
  assert.strictEqual(s.state().noVideo, 0, 'a capture restart never counts toward RECOVERY_MAX');
  assert.strictEqual(s.state().captureRestarts, 1);
  const kf = b.ops.filter((o) => o.op === 'keyframe' && o.gen === 2);
  assert.strictEqual(kf.length, 1, 'one keyframe for the restarted gen');
  assert.strictEqual(kf[0].reason, 'capture_restart');
  assert.strictEqual(kf[0].emergency, true);
  assert.strictEqual(ws.texts('fallback').length, 0);
  assert.strictEqual(ws.closed, null);
  c.advance(1);
});

test('capture_stopped of another gen is ignored; capture_failed restarts too', async () => {
  const { b, sw, logs } = setup();
  const { ws } = await open(sw);
  await flowVideo(b, ws);
  b.push(metaPkt(0, { kind: 'error', code: 'capture_stopped', gen: 0 }));
  await tick();
  assert.strictEqual(ws.texts('reset').at(-1).gen, 1, 'a stale gen stop is dropped');
  b.push(metaPkt(1, { kind: 'error', code: 'capture_failed', gen: 1 }));
  await tick();
  assert.deepStrictEqual(ws.texts('reset').at(-1), { t: 'reset', gen: 2, reason: 'capture_stopped' });
  assert.ok(logs.includes('screen-ws: capture down code=capture_failed gen=1 spell=0'));
  b.push(metaPkt(2, { kind: 'error', code: 'encoder_failed', gen: 2 }));
  await tick();
  assert.strictEqual(ws.texts('reset').at(-1).gen, 2, 'other error codes keep today\'s handling');
});

test('a down spell: restarts at once, then CAPTURE_RETRY_MS steps (display_gone counts); a captured frame ends the spell; never a fallback', async () => {
  const { b, c, sw, logs } = setup();
  const { ws, s } = await open(sw);
  await flowVideo(b, ws);
  // the app pings every 1 s; the restarted gen's emergency keyframe is answered (as the helper does from its last picture)
  const live = async (ms) => { let t = 0; while (t < ms) { const d = Math.min(1000, ms - t); c.advance(d); t += d; ws.msg({ t: 'ping', id: t }); } await tick(); await tick(); };
  const answerKf = async (gen) => {
    const kf = b.ops.filter((o) => o.op === 'keyframe' && o.gen === gen).at(-1);
    assert.ok(kf, 'keyframe asked for gen ' + gen);
    ws.msg({ t: 'ready', gen }); await tick();
    b.push(video(gen, 1, kf.grantId, 1)); ws.msg({ t: 'ack', gen, seq: 1 }); await tick();
  };
  let gen = 1;
  b.push(metaPkt(gen, { kind: 'error', code: 'capture_stopped', gen }));
  await tick(); await tick();
  assert.strictEqual(ws.texts('reset').at(-1).gen, 2, 'the first restart is at once');
  await answerKf(2);
  // the display still sleeps: every restarted start finds no display. Steps 500, 1000, 2000, 5000, 10000, 10000.
  for (const step of [500, 1000, 2000, 5000, 10000, 10000]) {
    gen = ws.texts('reset').at(-1).gen;
    b.push(metaPkt(gen, { kind: 'display_gone', gen }));
    b.push(metaPkt(gen, { kind: 'display_gone', gen }));   // a duplicate while one is due: no second timer
    await tick(); await tick();
    await live(step - 1);
    assert.strictEqual(ws.texts('reset').at(-1).gen, gen, 'waits ' + step + ' ms');
    await live(1);
    assert.deepStrictEqual(ws.texts('reset').at(-1), { t: 'reset', gen: gen + 1, reason: 'capture_stopped' }, 'restart after ' + step);
    await answerKf(gen + 1);
  }
  assert.ok(logs.includes('screen-ws: capture down code=display_gone gen=2 spell=1'), logs.join('\n'));
  // the display woke: a captured (charged-grant) frame flows in the new gen -> the spell ends
  gen = ws.texts('reset').at(-1).gen;
  const g = b.ops.filter((o) => o.op === 'grant' && o.gen === gen)[0];
  b.push(video(gen, 2, g.grantId, 0)); ws.msg({ t: 'ack', gen, seq: 2 }); await tick();
  b.push(metaPkt(gen, { kind: 'error', code: 'capture_stopped', gen }));
  await tick(); await tick();
  assert.strictEqual(ws.texts('reset').at(-1).gen, gen + 1, 'a new spell restarts at once');
  assert.strictEqual(s.state().captureRestarts, 8);
  assert.strictEqual(s.state().noVideo, 0);
  assert.strictEqual(ws.texts('fallback').length, 0);
  assert.strictEqual(logs.filter((l) => l.startsWith('screen-ws: capture restart reason=capture_stopped')).length, 8);
});

test('no video ever sent: restart still runs, no emergency keyframe (nothing retained to re-encode)', async () => {
  const { b, sw } = setup();
  const { ws } = await open(sw);
  b.push(metaPkt(1, { kind: 'error', code: 'capture_failed', gen: 1 }));
  await tick(); await tick();
  assert.strictEqual(ws.texts('reset').at(-1).gen, 2);
  assert.strictEqual(b.ops.filter((o) => o.op === 'keyframe').length, 0);
});

test('a socket closed with a restart due: the timer is cleared, nothing reopens', async () => {
  const { b, c, sw } = setup();
  const { ws } = await open(sw);
  await flowVideo(b, ws);
  b.push(metaPkt(1, { kind: 'error', code: 'capture_stopped', gen: 1 }));
  await tick(); await tick();
  b.push(metaPkt(2, { kind: 'error', code: 'capture_stopped', gen: 2 }));
  ws.close(1000);
  const opens = b.opens.length;
  c.advance(20000);
  assert.strictEqual(b.opens.length, opens);
  assert.strictEqual(c.q.length, 0);
});

// ---- screen-stream: lock poll for every video viewer ----
const fakeHelper = (dir) => {
  const p = path.join(dir, 'hm-screen-stream');
  const fx = path.join(__dirname, 'fixtures', 'p43-fake-helper.js');
  fs.writeFileSync(p, '#!/bin/sh\nFAKE_HELPER_MODE=ok exec ' + JSON.stringify(process.execPath) + ' ' + JSON.stringify(fx) + '\n', { mode: 0o755 });
  return p;
};
const sink = () => { const s = { got: [], write: (b) => s.got.push(b) }; return s; };
const metas = (s) => s.got.flatMap((b) => { const d = []; S.createDeframer({ onPacket: (p, h) => { if (h.type === 5) d.push(JSON.parse(p.subarray(42))); }, onError: () => {} }).push(b); return d; });
const until = async (f, ms = 3000) => { const t0 = Date.now(); while (!f()) { if (Date.now() - t0 > ms) throw new Error('timeout'); await wait(10); } };

test('lock poll runs for a view-only viewer (no control open); each lock meta is logged; stops with the last viewer', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hmx216lv-'));
  let lock = { locked: false, secureInput: false, secureInputOwner: null };
  let probes = 0;
  const logs = [];
  const ss = S.createScreenStream({ lookup: () => S.helperLookup({ env: { SCREEN_STREAM_BIN: fakeHelper(dir) } }),
    flags: { view: true, control: false }, log: (m) => logs.push(m), lockPollMs: 20, stopAfterMs: 50, backoffMs: [20],
    jxaRelease: async () => 'ok', lockState: async () => { probes++; return lock; } });
  t.after(() => { ss.stopAll(); fs.rmSync(dir, { recursive: true, force: true }); });
  const s = sink();
  const a = ss.attach(7, 1, s);
  assert.ok(a.ok);
  await until(() => metas(s).some((m) => m.kind === 'locked'));
  assert.ok(logs.includes('screen-stream: lock locked=false owner=- viewers=1 reason=change'), logs.join('\n'));
  assert.strictEqual(ss.state().control, null, 'no control opened');
  assert.strictEqual(ss.state().lockPoll, true);
  lock = { locked: true, secureInput: true, secureInputOwner: 'loginwindow' };
  await until(() => metas(s).some((m) => m.kind === 'locked' && m.locked === true));
  assert.ok(logs.includes('screen-stream: lock locked=true owner=loginwindow viewers=1 reason=change'), logs.join('\n'));
  lock = { locked: false, secureInput: false, secureInputOwner: null };
  await until(() => metas(s).filter((m) => m.kind === 'locked' && m.locked === false).length >= 2);
  assert.strictEqual(logs.filter((l) => l.startsWith('screen-stream: lock ')).length, 3, 'only changes log (no line per poll)');
  a.detach();
  assert.strictEqual(ss.state().lockPoll, false, 'the last viewer leaving stops the poll');
  const n = probes;
  await wait(80);
  assert.strictEqual(probes, n, 'no probe after the last viewer left');
});

test('a second viewer is told the current lock state (logged reason=viewer); one poll for both', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hmx216lv2-'));
  const lock = { locked: true, secureInput: true, secureInputOwner: 'loginwindow' };
  const logs = [];
  const ss = S.createScreenStream({ lookup: () => S.helperLookup({ env: { SCREEN_STREAM_BIN: fakeHelper(dir) } }),
    flags: { view: true, control: true }, log: (m) => logs.push(m), lockPollMs: 20, stopAfterMs: 50, backoffMs: [20],
    jxaRelease: async () => 'ok', lockState: async () => lock });
  t.after(() => { ss.stopAll(); fs.rmSync(dir, { recursive: true, force: true }); });
  const s1 = sink(), s2 = sink();
  const a1 = ss.attach(7, 1, s1);
  await until(() => metas(s1).some((m) => m.kind === 'locked'));
  const a2 = ss.attach(7, 2, s2);
  await until(() => metas(s2).some((m) => m.kind === 'locked' && m.locked === true));
  assert.ok(logs.includes('screen-stream: lock locked=true owner=loginwindow viewers=2 reason=viewer'), logs.join('\n'));
  a1.detach();
  assert.strictEqual(ss.state().lockPoll, true, 'one viewer left: the poll keeps running');
  a2.detach();
  assert.strictEqual(ss.state().lockPoll, false);
});
