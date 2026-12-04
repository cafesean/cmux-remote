'use strict';
// HMX k295 (Remote Desktop: "after I try dragging the pointer once, it then stops working.. no tapping or dragging"):
// replay the app's literal input (remote-screen InputMsg: a one-finger pointer drag = a run of
// { t:'mouse', type:'move', fx, fy }, then { t:'tap', fx, fy }) through the REAL screen-ws socket session, the bridge
// route's videoItem, the real screen-stream input() and a fake helper that keeps the helper's InputEngine rules
// (ScreenStreamCore/InputCore.swift: gen gate, acceptedEpoch, drag needs left held, tap = down + up).
//
// The client below is the app's video controller as shipped (src/workspace/screen-video.ts createVideoController):
//  - ids = { connId, gen, epoch } come from Welcome ONLY when the field is a number; reset sets gen; {t:'epoch'} sets epoch
//  - an ack counts only when connId, gen AND epoch all equal ids (matches())
//  - posted acks are cumulative; pending is bounded at 64; with pending full only an up / release is sent, every
//    other item is held until an ack drains pending
// Root cause: Welcome carried no epoch, every posted ack says epoch 0, so no ack matched and pending filled at 64.
const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('events');
const S = require('../lib/screen-stream');
const { videoItem } = require('../lib/mac-screen');
const { createScreenWs } = require('../lib/screen-ws');
const cfg = require('../config/limits');

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
const until = async (f, ms = 3000) => { const t0 = Date.now(); while (!f()) { if (Date.now() - t0 > ms) throw new Error('timeout'); await tick(5); } };

// Fake hm-screen-stream: decodes each item the way InputItem.from does (seq + t required; mouse phase from `type`)
// and keeps InputEngine's state (gen, acceptedEpoch, held left button). events = what would be posted to the Mac.
function fakeHelper() {
  const st = { gen: 0, acceptedEpoch: 0, leftHeld: false, ops: [], events: [], decoded: [] };
  const spawn = () => {
    const proc = new EventEmitter();
    proc.stdout = new EventEmitter();
    const meta = (o) => setImmediate(() => proc.stdout.emit('data', S.frame(S.encodePacket({ type: 5, gen: st.gen }, Buffer.from(JSON.stringify(o))))));
    proc.stdin = { destroyed: false, on() {}, write(line) {
      const op = JSON.parse(line); st.ops.push(op);
      if (op.op === 'start') st.gen = op.gen;
      else if (op.op === 'release') {
        if (op.epoch + 1 > st.acceptedEpoch) st.acceptedEpoch = op.epoch + 1;
        if (st.leftHeld) st.events.push('up');
        st.leftHeld = false; meta({ kind: 'released', epoch: op.epoch });
      } else if (op.op === 'input') {
        for (const o of op.items) {
          // InputItem.from: nil when seq or t is missing -> the item is never posted and never acked
          if (!Number.isInteger(o.seq) || typeof o.t !== 'string') continue;
          const it = { seq: o.seq, t: o.t, type: typeof o.type === 'string' ? o.type : null, fx: o.fx, fy: o.fy };
          st.decoded.push(it);
          const epoch = op.epoch;
          if (op.gen !== st.gen || epoch < st.acceptedEpoch) { meta({ kind: 'failed', epoch, seq: it.seq, why: 'stale' }); continue; }
          st.acceptedEpoch = epoch;
          if (it.t === 'mouse') {
            if (!['move', 'down', 'drag', 'up'].includes(it.type)) { meta({ kind: 'failed', epoch, seq: it.seq, why: 'badop' }); continue; }
            if (typeof it.fx !== 'number' || typeof it.fy !== 'number') { meta({ kind: 'failed', epoch, seq: it.seq, why: 'badcoords' }); continue; }
            if (it.type === 'drag' && !st.leftHeld) { meta({ kind: 'failed', epoch, seq: it.seq, why: 'not_down' }); continue; }
            if (it.type === 'down') st.leftHeld = true;
            if (it.type === 'up') st.leftHeld = false;
            st.events.push(it.type === 'move' && st.leftHeld ? 'drag' : it.type);
          } else if (it.t === 'tap') { st.events.push('down', 'up'); }
          else { meta({ kind: 'failed', epoch, seq: it.seq, why: 'badop' }); continue; }
          meta({ kind: 'posted', epoch, seq: it.seq });
        }
      }
    } };
    proc.kill = () => {};
    return proc;
  };
  return { st, spawn };
}

function wired(over = {}) {
  const lines = [];
  const f = fakeHelper();
  const ss = S.createScreenStream({ spawn: f.spawn, lookup: () => ({ bin: '/fake/hm-screen-stream' }), flags: { view: true, control: true },
    log: (m) => lines.push(m), jxaRelease: async () => 'ok', jpegIdle: async () => true, releaseRetryMs: 30, focusPollMs: 1000,
    stopAfterMs: 50, backoffMs: [20], heldStuckMs: 40, ...over });
  const bridge = {
    open: (m, q, onChunk) => {
      const a = ss.attach(q.displayId || 1, q.gen, { write: onChunk });
      ss.openControl(q.displayId || 1, q.gen, q.epoch);   // bridge.js cmuxScreenVideo
      return { close: () => a.detach && a.detach() };
    },
    op: (m, op) => ss.op(op).then((r) => r.body),
    input: async (m, body) => ss.input({ ...body, items: body.items.map(videoItem).filter(Boolean) }),   // POST /cmux/screen/video/in
    info: async () => ({ w: 1280, h: 800, displayW: 2560, displayH: 1600, displayId: 1, fps: 30, axTrusted: true, control: true, focusSecure: false }),
  };
  const sw = createScreenWs({ serverToken: () => 'tok', authed: () => true, findMachine: () => ({ id: 'm1' }), accept: () => null, refuse: () => {},
    policy: null, bridge, kbps: () => 100000, log: () => {} });
  const ws = new EventEmitter();
  ws.sent = []; ws.bufferedAmount = 0;
  ws.close = () => {}; ws.markHello = () => {};
  ws.msg = (o) => ws.emit('message', JSON.stringify(o), false);

  // ---- the app's video controller rules (screen-video.ts) ----
  const PENDING_MAX = 64;
  const c = { ids: {}, pending: new Set(), held: [], seq: 0, sent: [], welcome: null };
  const matches = (m) => (m.connId === undefined || m.connId === c.ids.connId) && (m.gen === undefined || m.gen === c.ids.gen) && (m.epoch === undefined || m.epoch === c.ids.epoch);
  const out = (m) => { const q = ++c.seq; c.pending.add(q); c.sent.push({ ...m, seq: q }); ws.msg({ ...m, seq: q }); return q; };
  const drain = () => { while (c.held.length && c.pending.size < PENDING_MAX) out(c.held.shift()); };
  ws.send = (d) => {
    if (typeof d !== 'string') return true;
    const m = JSON.parse(d); ws.sent.push(m);
    if (m.t === 'welcome') {
      c.welcome = m;
      if (typeof m.connId === 'string') c.ids.connId = m.connId;
      if (typeof m.gen === 'number') c.ids.gen = m.gen;
      if (typeof m.epoch === 'number') c.ids.epoch = m.epoch;
    } else if (m.t === 'reset') { if (typeof m.gen === 'number') c.ids.gen = m.gen; }
    else if (m.t === 'posted') { if (matches(m)) { for (const q of [...c.pending]) if (q <= m.seq) c.pending.delete(q); } drain(); }
    else if (m.t === 'released') { if (matches(m)) { c.pending.clear(); drain(); } }
    else if (m.t === 'epoch') { if (typeof m.gen === 'number') c.ids.gen = m.gen; if (typeof m.epoch === 'number' && m.epoch !== c.ids.epoch) { c.ids.epoch = m.epoch; c.pending.clear(); } }
    return true;
  };
  const reserved = (m) => m.t === 'release' || (m.t === 'mouse' && m.type === 'up');
  c.input = (m) => { if (c.pending.size >= PENDING_MAX && !reserved(m)) { c.held.push(m); return null; } return out(m); };

  const s = sw.attach(ws, { req: {}, u: new URL('http://x.example.test/api/cmux/screen/ws?machine=m1'), m: { id: 'm1' }, display: 1, policyCtx: { cred: { kind: 'device' } } });
  return { ss, f, lines, ws, s, c };
}
async function hello(w) {
  w.ws.msg({ t: 'hello', v: 1, codecs: ['h264'], maxW: 780, maxH: 506, maxFps: 30, clientTs: 1 });
  await until(() => w.ss.state().control && w.ss.state().control.open);
}
const move = (i) => ({ t: 'mouse', type: 'move', fx: 0.2 + i / 1000, fy: 0.3 });
const tap = { t: 'tap', fx: 0.5, fy: 0.5 };

test('Welcome states the epoch its posted acks carry', async (t) => {
  const w = wired();
  t.after(() => { w.s.cleanup(w.s.connId); w.ss.stopAll(); });
  await hello(w);
  assert.strictEqual(w.c.welcome.epoch, 0, 'welcome.epoch');
  const q = w.c.input(tap);
  await until(() => w.ws.sent.some((x) => x.t === 'posted' && x.seq === q));
  const p = w.ws.sent.find((x) => x.t === 'posted' && x.seq === q);
  assert.deepStrictEqual({ connId: p.connId, gen: p.gen, epoch: p.epoch }, { connId: w.c.welcome.connId, gen: w.c.ids.gen, epoch: w.c.welcome.epoch },
    'the ack matches the ids the client took from Welcome + reset');
});

test('a one-finger pointer drag (80 moves, as the phone sends them), then a tap: the tap reaches the helper as down + up, nothing held', async (t) => {
  const w = wired();
  t.after(() => { w.s.cleanup(w.s.connId); w.ss.stopAll(); });
  await hello(w);
  for (let i = 0; i < 80; i++) { w.c.input(move(i)); if (i % 4 === 3) await tick(1); }   // ~60 Hz moves, acks interleave
  await until(() => w.c.pending.size === 0 && w.c.held.length === 0);                     // the client drained: nothing waits
  const before = w.f.st.events.length;
  const q = w.c.input(tap);
  assert.ok(q, 'the tap is sent at once, not held behind a full pending set');
  await until(() => w.f.st.decoded.some((x) => x.seq === q));
  const got = w.f.st.decoded.find((x) => x.seq === q);
  assert.deepStrictEqual(got, { seq: q, t: 'tap', type: null, fx: 0.5, fy: 0.5 }, 'the object the helper decodes');
  assert.deepStrictEqual(w.f.st.events.slice(before), ['down', 'up']);
  assert.strictEqual(w.f.st.leftHeld, false, 'helper: no button held');
  await until(() => w.ss.held.empty());
  assert.ok(w.f.st.events.slice(0, before).every((e) => e === 'move'), 'the pointer drag posted moves only');
  assert.deepStrictEqual(w.ws.sent.filter((x) => x.t === 'epoch'), [], 'no epoch bump');
  assert.deepStrictEqual(w.lines.filter((l) => /screen-input: (refused|held_stuck)/.test(l)), []);
});

test('a touch-and-slide drag (down, 70 drags, up), then a tap and a second drag: every item decoded, button up', async (t) => {
  const w = wired();
  t.after(() => { w.s.cleanup(w.s.connId); w.ss.stopAll(); });
  await hello(w);
  w.c.input({ t: 'mouse', type: 'down', fx: 0.2, fy: 0.2 });
  for (let i = 0; i < 70; i++) { w.c.input({ t: 'mouse', type: 'drag', fx: 0.2 + i / 500, fy: 0.2 }); if (i % 4 === 3) await tick(1); }
  w.c.input({ t: 'mouse', type: 'up', fx: 0.34, fy: 0.2 });
  await until(() => w.c.pending.size === 0 && w.c.held.length === 0);
  assert.strictEqual(w.f.st.leftHeld, false);
  const q = w.c.input(tap);
  assert.ok(q);
  await until(() => w.ws.sent.some((x) => x.t === 'posted' && x.seq === q));
  const d = w.c.input({ t: 'mouse', type: 'down', fx: 0.6, fy: 0.6 });
  w.c.input({ t: 'mouse', type: 'drag', fx: 0.65, fy: 0.6 });
  const u = w.c.input({ t: 'mouse', type: 'up', fx: 0.65, fy: 0.6 });
  assert.ok(d && u);
  await until(() => w.ws.sent.some((x) => x.t === 'posted' && x.seq === u));
  assert.deepStrictEqual(w.f.st.events.slice(-5), ['down', 'up', 'down', 'drag', 'up']);
  assert.strictEqual(w.f.st.leftHeld, false);
  assert.ok(w.ss.held.empty());
  assert.deepStrictEqual(w.ws.sent.filter((x) => x.t === 'epoch'), []);
});

test('trace: forwarded input logs `screen-input: ok` with kinds and counts, at most one line per okLogEveryMs, no coordinates', async (t) => {
  assert.strictEqual(cfg.get('screenInput', 'okLogEveryMs'), 1000);
  let clock = 1000;
  const w = wired({ now: () => clock, okLogEveryMs: 1000 });
  t.after(() => { w.s.cleanup(w.s.connId); w.ss.stopAll(); });
  await hello(w);
  const ok = () => w.lines.filter((l) => l.startsWith('screen-input: ok '));
  for (let i = 0; i < 20; i++) w.c.input(move(i));
  const q = w.c.input(tap);
  await until(() => ok().length === 1);
  assert.match(ok()[0], /^screen-input: ok kind=(move|tap) n=\d+ seq=\d+ kinds=[a-z:0-9,]+ posted=\d+ gen=1 epoch=0$/);
  // a second burst inside the same window adds no line until the window ends
  for (let i = 0; i < 10; i++) w.c.input(move(i));
  w.c.input({ t: 'key', key: 'a', mods: ['cmd'] });
  w.c.input({ t: 'type', text: 'example text' });
  await until(() => w.c.pending.size === 0);
  await tick(150);
  assert.strictEqual(ok().length, 1, 'rate limited: ' + ok().join(' | '));
  clock += 1000;
  const last = w.c.input(tap);
  await until(() => ok().length === 2, 3000);
  const counts = (l) => Object.fromEntries(l.match(/kinds=(\S+)/)[1].split(',').map((x) => { const [k, n] = x.split(':'); return [k, Number(n)]; }));
  const a = counts(ok()[0]), b = counts(ok()[1]);
  assert.strictEqual((a.move || 0) + (b.move || 0), 30, 'every move counted once (coalesced ones too)');
  assert.strictEqual((a.tap || 0) + (b.tap || 0), 2);
  assert.strictEqual(b.key, 1); assert.strictEqual(b.type, 1);
  assert.match(ok()[1], new RegExp(' seq=' + last + ' '));
  assert.ok(q);
  const all = ok().join('\n');
  assert.doesNotMatch(all, /0\.\d|example|cmd|fx|fy/, 'no coordinates, no key or typed text');
});
