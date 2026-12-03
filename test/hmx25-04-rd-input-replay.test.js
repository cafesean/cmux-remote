'use strict';
// HMX25-04: replay one Remote Desktop drag the way the app sends it (remote-screen InputMsg
// { t: 'mouse', type: 'down' | 'drag' | 'up', fx, fy } + the native seq) through the Bridge's videoItem and
// screen-stream input(), with an in-process fake helper that keeps the helper's InputEngine rules
// (ScreenStreamCore/InputCore.swift: gen gate, acceptedEpoch, release retires epoch -> acceptedEpoch = epoch + 1,
// drag needs left held). The client side copies screen-ws: a 4xx answer or a helper `failed` of the current epoch
// bumps the epoch and sends release{epoch: the NEW epoch} (lib/screen-ws.js bumpEpoch).
const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('events');
const S = require('../lib/screen-stream');
const { videoItem } = require('../lib/mac-screen');

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
const until = async (f, ms = 2000) => { const t0 = Date.now(); while (!f()) { if (Date.now() - t0 > ms) throw new Error('timeout'); await tick(5); } };

// Fake hm-screen-stream with the InputEngine gate. Every stdin op is recorded.
function fakeHelper() {
  const st = { gen: 0, acceptedEpoch: 0, leftHeld: false, ops: [], procs: 0 };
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
  function bump(reason) { v.epoch++; v.bumps.push(reason); ss.op({ op: 'release', epoch: v.epoch, displayId }); }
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

test('second viewer with a new gen mid-drag: the first viewer is retired (409 stale, refused reason=stale_gen logged)', async (t) => {
  const { ss, f, lines } = mk();
  t.after(() => ss.stopAll());
  const phone = viewer(ss, 1, 2);               // phone stream after a downscale: gen 2
  assert.ok(ss.attach(1, 2, phone.sink).ok);
  await ss.openControl(1, 2, 0);
  await phone.send(down(0.2, 0.2));
  await phone.send(drag(0.3, 0.2));
  const mac = viewer(ss, 1, 1);                 // a second screen-ws viewer starts at gen 1 (onHello: gen = 1)
  assert.ok(ss.attach(1, 1, mac.sink).ok);
  await ss.openControl(1, 1, 0);
  assert.strictEqual(f.st.gen, 1, 'helper restarted capture in the new viewer gen');
  const u = await phone.send(up(0.4, 0.2));
  assert.strictEqual(u.r.status, 409);
  assert.strictEqual(u.r.body.error, 'stale');
  assert.deepStrictEqual(ss.held.parts(), ['left'], 'the phone press stays held: its up never reached the helper');
  const tp = await phone.send(tap(0.5, 0.5));
  assert.strictEqual(tp.r.status, 409, 'every later phone tap is refused');
  const refusals = lines.filter((l) => l.startsWith('screen-input: refused reason=stale_gen gen=2'));
  assert.strictEqual(refusals.length, 1, 'one line per reason per viewer per window: ' + lines.join(' | '));
  assert.match(refusals[0], /held=left control=retired viewers=2 controlGen=1/);
  // The phone up was refused before forward, so no up went out for it: held_stuck stays quiet; the refused line is the evidence.
});

test('ROOT CAUSE (not fixed here): after one helper failure the screen-ws epoch release retires the new epoch, so every later input is stale forever', async (t) => {
  const { ss, f, lines } = mk();
  t.after(() => ss.stopAll());
  const v = viewer(ss, 1, 1);
  assert.ok(ss.attach(1, 1, v.sink).ok);
  await ss.openControl(1, 1, 0);
  // Any single helper refusal starts it. Here: a drag that reaches the helper with no press held (not_down), as when
  // the drag batch overtakes its down batch (screen-ws flushes without one POST in flight) or the D159 watchdog upped it.
  await v.send(drag(0.3, 0.3));
  await until(() => v.bumps.length >= 1);
  assert.strictEqual(v.failed[0].why, 'not_down');
  assert.strictEqual(v.epoch, 1);
  await until(() => f.st.ops.some((o) => o.op === 'release' && o.epoch === 1));
  assert.strictEqual(f.st.acceptedEpoch, 2, 'helper release{1} retires epoch 1 itself');
  // Now nothing works: each tap goes out at epoch N, the helper wants N+1, answers failed stale, screen-ws bumps again.
  for (let i = 0; i < 4; i++) {
    const tp = await v.send(tap(0.5, 0.5));
    assert.strictEqual(tp.r.status, 200, 'the Bridge forwards it (its own gate passes)');
    await until(() => v.failed.some((m) => m.seq === tp.seqs[0]));
    assert.strictEqual(v.posted.has(tp.seqs[0]), false, 'tap ' + i + ' never posted');
  }
  assert.deepStrictEqual(v.failed.slice(1).map((m) => m.why), ['stale', 'stale', 'stale', 'stale']);
  assert.ok(lines.some((l) => /^screen-input: refused reason=helper_stale gen=1 epoch=\d+ held=/.test(l)), lines.join(' | '));
  assert.strictEqual(lines.filter((l) => l.startsWith('screen-input: refused reason=helper_stale')).length, 1, 'rate limited');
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
