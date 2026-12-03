'use strict';
// HMX25-04: replay one Remote Desktop drag the way the app sends it (remote-screen InputMsg
// { t: 'mouse', type: 'down' | 'drag' | 'up', fx, fy } + the native seq) through the Bridge's videoItem and
// screen-stream input(), with an in-process fake helper that keeps the helper's InputEngine rules
// (ScreenStreamCore/InputCore.swift: gen gate, acceptedEpoch, release retires epoch -> acceptedEpoch = epoch + 1,
// drag needs left held). The client side copies screen-ws: a 4xx answer or a helper `failed` of the current epoch
// bumps the epoch and releases the RETIRED epoch (lib/screen-ws.js bumpEpoch, HMX25-04 fix). The root-cause tests
// below drive the real screen-ws wired to the real screen-stream.
const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('events');
const S = require('../lib/screen-stream');
const { videoItem } = require('../lib/mac-screen');

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
const until = async (f, ms = 2000) => { const t0 = Date.now(); while (!f()) { if (Date.now() - t0 > ms) throw new Error('timeout'); await tick(5); } };

// Fake hm-screen-stream with the InputEngine gate. Every stdin op is recorded.
function fakeHelper() {
  const st = { gen: 0, acceptedEpoch: 0, leftHeld: false, ops: [], procs: 0, failSeqs: new Set(), inputs: [] };
  const spawn = () => {
    st.procs++;
    const proc = new EventEmitter();
    proc.stdout = new EventEmitter();
    const meta = (o) => setImmediate(() => proc.stdout.emit('data', S.frame(S.encodePacket({ type: 5, gen: st.gen }, Buffer.from(JSON.stringify(o))))));
    proc.stdin = { destroyed: false, on() {}, write(line) {
      const op = JSON.parse(line); st.ops.push(op);
      if (op.op === 'start') st.gen = op.gen;
      else if (op.op === 'release') {
        if (op.epoch + 1 > st.acceptedEpoch) st.acceptedEpoch = op.epoch + 1;
        st.leftHeld = false; meta({ kind: 'released', epoch: op.epoch });
      } else if (op.op === 'input') {
        for (const it of op.items) {
          const gen = op.gen, epoch = op.epoch;
          if (gen !== st.gen || epoch < st.acceptedEpoch) { meta({ kind: 'failed', epoch, seq: it.seq, why: 'stale' }); continue; }
          st.acceptedEpoch = epoch;
          const k = it.t === 'mouse' ? it.type : it.t;
          st.inputs.push([epoch, it.seq, k]);
          if (st.failSeqs.has(it.seq)) { meta({ kind: 'failed', epoch, seq: it.seq, why: 'post_failed' }); continue; }
          if (k === 'drag' && !st.leftHeld) { meta({ kind: 'failed', epoch, seq: it.seq, why: 'not_down' }); continue; }
          if (k === 'down') st.leftHeld = true;
          if (k === 'up') st.leftHeld = false;
          meta({ kind: 'posted', epoch, seq: it.seq });
        }
      }
    } };
    proc.kill = () => {};
    return proc;
  };
  return { st, spawn };
}

function mk(over = {}) {
  const lines = [];
  const f = fakeHelper();
  const ss = S.createScreenStream({ spawn: f.spawn, lookup: () => ({ bin: '/fake/hm-screen-stream' }), flags: { view: true, control: true },
    log: (m) => lines.push(m), jxaRelease: async () => 'ok', jpegIdle: async () => true, releaseRetryMs: 30, focusPollMs: 1000,
    stopAfterMs: 50, backoffMs: [20], heldStuckMs: 40, ...over });
  return { ss, f, lines };
}

// One viewer as screen-ws drives it: gen, epoch, seq; posted/failed metas come back on its sink.
function viewer(ss, displayId, gen) {
  const v = { gen, epoch: 0, seq: 0, posted: new Set(), failed: [], answers: [], bumps: [] };
  v.sink = { write: (b) => S.createDeframer({ onPacket: (p, h) => {
    if (h.type !== 5) return;
    const m = JSON.parse(p.subarray(42));
    if (m.kind === 'posted' && m.epoch === v.epoch) v.posted.add(m.seq);
    if (m.kind === 'failed') { v.failed.push(m); if (m.epoch === v.epoch) bump('failed'); }
  }, onError: () => {} }).push(b) };
  function bump(reason) { const retired = v.epoch; v.epoch++; v.bumps.push(reason); ss.op({ op: 'release', epoch: retired, displayId }); }
  // The app's literal InputMsg shapes; the native module adds seq.
  v.send = async (...msgs) => {
    const items = msgs.map((m) => videoItem({ ...m, seq: ++v.seq })).filter(Boolean);
    const e0 = v.epoch;
    const r = await ss.input({ gen: v.gen, epoch: e0, items });
    v.answers.push(r);
    if (r.status >= 400 && e0 === v.epoch) bump(r.body.error);
    return { r, seqs: items.map((x) => x.seq) };
  };
  return v;
}
const down = (fx, fy) => ({ t: 'mouse', type: 'down', fx, fy });
const drag = (fx, fy) => ({ t: 'mouse', type: 'drag', fx, fy });
const up = (fx, fy) => ({ t: 'mouse', type: 'up', fx, fy });
const tap = (fx, fy) => ({ t: 'tap', fx, fy });

test('one drag (down, drag moves in 8 ms batches, up): held ends empty and the next tap is accepted', async (t) => {
  const { ss, lines } = mk();
  t.after(() => ss.stopAll());
  const v = viewer(ss, 1, 1);
  assert.ok(ss.attach(1, 1, v.sink).ok);
  assert.deepStrictEqual(await ss.openControl(1, 1, 0), { ok: true });
  await v.send(down(0.2, 0.2));
  for (let i = 1; i <= 12; i += 3) { await v.send(drag(0.2 + i / 100, 0.2), drag(0.21 + i / 100, 0.2), drag(0.22 + i / 100, 0.2)); await tick(8); }
  const u = await v.send(up(0.4, 0.2));
  await until(() => v.posted.has(u.seqs[0]));
  assert.ok(ss.held.empty(), 'held empty after the up is posted');
  assert.strictEqual(ss.jpegInputAllowed(), false, 'video still owns control');
  const tp = await v.send(tap(0.5, 0.5));
  assert.strictEqual(tp.r.status, 200);
  await until(() => v.posted.has(tp.seqs[0]));
  assert.deepStrictEqual(v.bumps, []);
  assert.deepStrictEqual(lines.filter((l) => l.startsWith('screen-input:') && !l.includes('reason=control_busy gen=-')), [], 'no video-path refusal or stuck press');
});

test('HMX26-01: second viewer with a new gen mid-drag does not retire the first viewer (p43 §12.9 lease)', async (t) => {
  const { ss, f, lines } = mk({ controlIdleMs: 60 });
  t.after(() => ss.stopAll());
  const phone = viewer(ss, 1, 2);               // phone stream after a downscale: gen 2
  assert.ok(ss.attach(1, 2, phone.sink).ok);
  await ss.openControl(1, 2, 0);
  await phone.send(down(0.2, 0.2));
  await phone.send(drag(0.3, 0.2));
  const mac = viewer(ss, 1, 1);                 // a second screen-ws viewer starts at gen 1 (onHello: gen = 1)
  assert.ok(ss.attach(1, 1, mac.sink).ok);
  assert.deepStrictEqual(await ss.openControl(1, 1, 0), { ok: true, lease: 'busy' }, 'opening a viewer takes no control');
  assert.strictEqual(f.st.gen, 1, 'helper restarted capture in the new viewer gen');
  const u = await phone.send(up(0.4, 0.2));
  assert.strictEqual(u.r.status, 200, 'the phone keeps control: its up posts');
  await until(() => f.st.inputs.some((x) => x[1] === u.seqs[0]));
  await until(() => ss.held.empty());
  assert.ok(!lines.some((l) => /reason=stale_gen|control=retired/.test(l)), lines.join(' | '));
});

// Mirrors the app/screen-ws answer handling: input_blocked (control_busy) bumps nothing (lib/screen-ws.js flush).
function leaseViewer(ss, displayId, gen) {
  const v = viewer(ss, displayId, gen);
  v.send = async (...msgs) => {
    const items = msgs.map((m) => videoItem({ ...m, seq: ++v.seq })).filter(Boolean);
    const r = await ss.input({ gen: v.gen, epoch: v.epoch, items });
    v.answers.push(r);
    return { r, seqs: items.map((x) => x.seq) };
  };
  return v;
}

test('HMX26-01 replay: phone holds control, iPad opens a new gen; lease moves only by input after the holder idles', async (t) => {
  const { ss, f, lines } = mk({ controlIdleMs: 80 });
  t.after(() => ss.stopAll());
  const phone = leaseViewer(ss, 1, 1);
  ss.attach(1, 1, phone.sink);
  await ss.openControl(1, 1, 0);
  const p1 = await phone.send(tap(0.1, 0.1));
  assert.strictEqual(p1.r.status, 200);
  const ipad = leaseViewer(ss, 1, 2);            // iPad opens a NEW gen
  ss.attach(1, 2, ipad.sink);
  await ss.openControl(1, 2, 0);
  const p2 = await phone.send(tap(0.2, 0.2));
  assert.strictEqual(p2.r.status, 200, 'phone input still posts after the iPad opened');
  await until(() => f.st.inputs.some((x) => x[1] === p2.seqs[0]));
  const i1 = await ipad.send(tap(0.3, 0.3));
  assert.strictEqual(i1.r.status, 409);
  assert.deepStrictEqual(i1.r.body, { error: 'input_blocked', reason: 'control_busy' }, 'iPad while phone active: control_busy');
  await tick(100);                               // phone idle past the lease idle
  const i2 = await ipad.send(tap(0.4, 0.4));
  assert.strictEqual(i2.r.status, 200, 'iPad input posts once the phone idled');
  await until(() => f.st.inputs.some((x) => x[1] === i2.seqs[0]));
  assert.strictEqual(lines.filter((l) => l.startsWith('screen-input: control moved from=gen1 to=gen2 reason=holder_idle')).length, 1, lines.join(' | '));
  const p3 = await phone.send(tap(0.5, 0.5));
  assert.strictEqual(p3.r.status, 409, 'phone now waits for the iPad');
  await tick(100);
  const p4 = await phone.send(tap(0.6, 0.6));
  assert.strictEqual(p4.r.status, 200, 'phone input posts again after the iPad idled');
  await until(() => f.st.inputs.some((x) => x[1] === p4.seqs[0]));
  assert.ok(lines.some((l) => l.startsWith('screen-input: control moved from=gen2 to=gen1 reason=holder_idle')));
  assert.deepStrictEqual(phone.bumps.concat(ipad.bumps), [], 'no epoch bump, no release of the holder');
});

// ---- real screen-ws (server) -> bridge route (videoItem) -> real screen-stream -> fake helper ----
const { createScreenWs } = require('../lib/screen-ws');
function wired(over = {}) {
  const { ss, f, lines } = mk();
  const posts = [];
  const bridge = {
    open: (m, q, onChunk) => {
      const a = ss.attach(q.displayId || 1, q.gen, { write: onChunk });
      ss.openControl(q.displayId || 1, q.gen, q.epoch);   // bridge.js cmuxScreenVideo
      return { close: () => a.detach && a.detach() };
    },
    op: (m, op) => ss.op(op).then((r) => r.body),
    input: async (m, body) => {                            // bridge.js POST /cmux/screen/video/in
      posts.push(body.items.map((x) => x.seq));
      if (over.delay) await over.delay(posts.length);
      return ss.input({ ...body, items: body.items.map(videoItem).filter(Boolean) });
    },
    info: async () => ({ w: 1280, h: 800, displayW: 2560, displayH: 1600, displayId: 1, fps: 30, axTrusted: true, control: true, focusSecure: false }),
  };
  const sw = createScreenWs({ serverToken: () => 'tok', authed: () => true, findMachine: () => ({ id: 'm1' }), accept: () => null, refuse: () => {},
    policy: null, bridge, kbps: () => 100000, log: () => {} });
  const ws = new EventEmitter();
  ws.sent = []; ws.bufferedAmount = 0;
  ws.send = (d) => { ws.sent.push(typeof d === 'string' ? JSON.parse(d) : { bin: true }); return true; };
  ws.close = () => {}; ws.markHello = () => {};
  ws.msg = (o) => ws.emit('message', JSON.stringify(o), false);
  ws.texts = (t) => ws.sent.filter((x) => x.t === t);
  const s = sw.attach(ws, { req: {}, u: new URL('http://x.example.test/api/cmux/screen/ws?machine=m1'), m: { id: 'm1' }, display: 1, policyCtx: { cred: { kind: 'device' } } });
  let seq = 0;
  const send = (m) => { const q = ++seq; ws.msg({ ...m, seq: q }); return q; };
  const posted = (q) => ws.texts('posted').some((x) => x.seq === q);
  return { ss, f, lines, ws, s, send, posted, posts };
}
async function hello(w) {
  w.ws.msg({ t: 'hello', v: 1, codecs: ['h264'], maxW: 780, maxH: 506, maxFps: 30, clientTs: 1 });
  await until(() => w.ss.state().control && w.ss.state().control.open);
}

test('fix: a drag item the helper refuses (not_down) costs one epoch, then 4 taps are all posted', async (t) => {
  const w = wired();
  t.after(() => { w.s.cleanup(w.s.connId); w.ss.stopAll(); });
  await hello(w);
  const d = w.send(drag(0.3, 0.3));
  await until(() => w.ws.texts('epoch').length === 1);
  assert.strictEqual(w.ws.texts('epoch')[0].reason, 'failed');
  await until(() => w.f.st.ops.some((o) => o.op === 'release'));
  assert.deepStrictEqual(w.f.st.ops.filter((o) => o.op === 'release').map((o) => o.epoch), [0], 'release names the retired epoch');
  assert.strictEqual(w.f.st.acceptedEpoch, 1);
  for (let i = 0; i < 4; i++) {
    const q = w.send(tap(0.5, 0.5));
    await until(() => w.posted(q));
  }
  assert.strictEqual(w.ws.texts('epoch').length, 1, 'no further bumps');
  assert.ok(w.lines.some((l) => l.startsWith('screen-input: refused reason=helper_not_down')), 'the one refusal is logged');
  assert.ok(d);
});

test('fix: a drag whose down fails -> its drags/up settle and the next tap is posted', async (t) => {
  const w = wired();
  t.after(() => { w.s.cleanup(w.s.connId); w.ss.stopAll(); });
  await hello(w);
  w.f.st.failSeqs.add(1);                                  // the down (seq 1) is refused by the helper
  w.send(down(0.2, 0.2));
  await until(() => w.ws.texts('epoch').length >= 1);
  w.send(drag(0.25, 0.2)); w.send(drag(0.3, 0.2));
  const u = w.send(up(0.3, 0.2));
  await until(() => w.posted(u) || w.f.st.inputs.some((x) => x[1] === u));
  await tick(20);
  const q = w.send(tap(0.5, 0.5));
  await until(() => w.posted(q));
  await until(() => w.ss.held.empty());
  assert.deepStrictEqual(w.f.st.ops.filter((o) => o.op === 'release').map((o) => o.epoch).every((e, i, a) => i === 0 || e > a[i - 1]), true);
});

test('one input POST in flight: with the first POST delayed, the drag/up batches wait and arrive in order', async (t) => {
  let release1;
  const gate1 = new Promise((r) => { release1 = r; });
  const w = wired({ delay: (n) => (n === 1 ? gate1 : null) });
  t.after(() => { w.s.cleanup(w.s.connId); w.ss.stopAll(); });
  await hello(w);
  const dn = w.send(down(0.2, 0.2));
  await tick(15);                                          // batch timer fired: POST 1 (the down) is in flight
  w.send(drag(0.25, 0.2)); w.send(drag(0.3, 0.2));
  await tick(15);
  const u = w.send(up(0.3, 0.2));
  await tick(15);
  assert.deepStrictEqual(w.posts, [[dn]], 'nothing overtakes the delayed down');
  release1();
  await until(() => w.posted(u));
  assert.deepStrictEqual(w.posts.flat(), [dn, dn + 1, dn + 2, u], 'in order');
  assert.deepStrictEqual(w.ws.texts('epoch'), [], 'no not_down, no bump');
  assert.ok(w.ss.held.empty());
});

test('held_stuck: an up forwarded but never posted logs once with the parts and lastUpSeq', async (t) => {
  const { ss, lines } = mk();
  t.after(() => ss.stopAll());
  const v = viewer(ss, 1, 1);
  ss.attach(1, 1, v.sink);
  await ss.openControl(1, 1, 0);
  ss.held.forward({ seq: 900, t: 'mouse', type: 'down' });   // two presses tracked, one up: one press stays held
  ss.held.forward({ seq: 901, t: 'mouse', type: 'down' });
  const u = await v.send(up(0.4, 0.2));
  await until(() => lines.some((l) => l.startsWith('screen-input: held_stuck')), 1000);
  const l = lines.find((x) => x.startsWith('screen-input: held_stuck'));
  assert.match(l, new RegExp('^screen-input: held_stuck parts=left lastUpSeq=' + u.seqs[0] + ' ageMs=\\d+ control=open'));
});

test('JPEG route refusal while video owns control is logged once per window', async (t) => {
  const { ss, lines } = mk();
  t.after(() => ss.stopAll());
  ss.attach(1, 1, { write() {} });
  await ss.openControl(1, 1, 0);
  assert.strictEqual(ss.jpegInputAllowed(), false);
  assert.strictEqual(ss.jpegInputAllowed(), false);
  const l = lines.filter((x) => x.startsWith('screen-input: refused reason=control_busy gen=- epoch=-'));
  assert.strictEqual(l.length, 1);
  assert.match(l[0], /control=open viewers=1/);
});
