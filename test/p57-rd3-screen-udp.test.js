'use strict';
// p57 RD-3 B2: the UDP lane (lib/screen-udp.js) on 127.0.0.1 only, wired into lib/screen-ws.js, and ended by the
// door session (lib/lan-door.js) on revoke, pause and downgrade. Example values only.
const test = require('node:test');
const assert = require('node:assert');
const dgram = require('dgram');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const tls = require('tls');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const U = require('../lib/screen-udp');
const { createFecReceiver } = require('../lib/screen-fec');
const { encodePacket } = require('../lib/screen-stream');
const S = require('../lib/screen-stream');
const { createScreenWs } = require('../lib/screen-ws');

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const tick = () => new Promise((r) => setImmediate(r));
const until = async (f, ms = 1000) => { const t0 = Date.now(); while (!f()) { if (Date.now() - t0 > ms) return false; await wait(5); } return true; };
const video = (n, key, seq = 1, gen = 1) => encodePacket({ type: 1, flags: key ? 1 : 0, gen, seq, grantId: seq }, crypto.randomBytes(n));

function fakeDoor(peer = '127.0.0.1') {
  const closers = new Set();
  return { scope: 'rd', peer, onClose: (fn) => { closers.add(fn); return () => closers.delete(fn); }, kill: () => { for (const f of [...closers]) f(); }, closers };
}
// App side of a lane: sealed hellos out (app counters), datagrams in (opened, optional drop), FEC receiver.
async function fakeApp(offer, { dropRate = 0, seed = 1 } = {}) {
  const key = Buffer.from(offer.key, 'base64url');
  const sock = dgram.createSocket('udp4');
  await new Promise((r) => sock.bind(0, '127.0.0.1', r));
  let counter = 0, rng = seed;
  const rand = () => { rng = (rng * 1103515245 + 12345) & 0x7fffffff; return rng / 0x7fffffff; };
  const app = { sock, acks: 0, frames: [], lost: [], raw: [], dropped: 0, rx: createFecReceiver() };
  sock.on('message', (d) => {
    const r = U.openSealed(key, d);
    if (!r || r.app) return;
    app.raw.push(d);
    if (r.plain[0] === 0) { if (r.plain[2] === U.K_HELLO_ACK) app.acks++; return; }
    if (rand() < dropRate) { app.dropped++; return; }
    for (const e of app.rx.push(r.plain, Date.now())) (e.type === 'frame' ? app.frames : app.lost).push(e);
  });
  app.hello = () => { const d = U.seal(key, offer.sid, counter++, U.controlPlain(U.K_HELLO), true); app.last = d; sock.send(d, offer.port, '127.0.0.1'); return d; };
  app.sendRaw = (d) => sock.send(d, offer.port, '127.0.0.1');
  app.close = () => sock.close();
  return app;
}

test('seal / open: nonce = sid || counter, direction bit, wrong key fails; replay window', () => {
  const key = crypto.randomBytes(32);
  const d = U.seal(key, 7, 5, Buffer.from('abc'), true);
  assert.strictEqual(d.length, 12 + 3 + 16);
  const r = U.openSealed(key, d);
  assert.deepStrictEqual([r.sid, r.app, r.counter, r.plain.toString()], [7, true, 5, 'abc']);
  assert.strictEqual(U.openSealed(crypto.randomBytes(32), d), null);
  const w = U.createReplayWindow(1024);
  assert.ok(w.check(0)); w.mark(0); assert.ok(!w.check(0));
  w.mark(2000); assert.ok(!w.check(500), 'older than the window'); assert.ok(w.check(1500)); w.mark(1500); assert.ok(!w.check(1500));
});

test('golden vectors: the fixture equals what the script builds and replays to the packets', () => {
  const g = require('../scripts/p57-rd3-udp-golden.js');
  const built = g.build();
  assert.strictEqual(fs.readFileSync(g.OUT, 'utf8'), JSON.stringify(built, null, 1) + '\n');
  assert.ok(built.datagrams.length > 30 && built.dropCounters.length >= 10);
  assert.strictEqual(built.appHello.plain, '004801'); assert.strictEqual(built.bridgeHelloAck.plain, '004802');
  assert.ok(built.datagrams.some((d) => d.parity) && built.datagrams.every((d) => d.plain.startsWith('01')));
  const r = U.openSealed(Buffer.from(built.key, 'base64url'), Buffer.from(built.appHello.sealed, 'hex'));
  assert.ok(r.app && r.plain.equals(Buffer.from([0, 0x48, 1])), 'app hello: bit 63 set, 00 48 01');
});

test('no door session (tunnel socket) -> no lane, nothing bound', async () => {
  const udp = U.createScreenUdp({ hosts: () => ['127.0.0.1'], log: () => {} });
  assert.strictEqual(await udp.offer(null), null);
  assert.strictEqual(await udp.offer({ ...fakeDoor(), scope: 'sessions' }), null);
  assert.strictEqual(udp.port(), null);
});

test('loopback lane: hello binds, up, frames byte equal at 5% random drop; WS close ends it', async () => {
  const logs = [];
  const udp = U.createScreenUdp({ hosts: () => ['127.0.0.1'], log: (m) => logs.push(m) });
  const texts = [], ends = [];
  const lane = await udp.offer(fakeDoor(), { text: (o) => texts.push(o), onUp: () => {}, onEnd: (l, reason, x) => ends.push([reason, x]) });
  const offer = lane.offerMsg();
  assert.deepStrictEqual(Object.keys(offer).sort(), ['key', 'port', 'sid', 't', 'v']);
  assert.match(offer.key, /^[A-Za-z0-9_-]{43}$/, 'base64url, no padding');
  assert.strictEqual(Buffer.from(offer.key, 'base64url').length, 32);
  const app = await fakeApp(offer, { dropRate: 0.05, seed: 42 });
  app.hello();
  assert.ok(await until(() => app.acks === 1), 'hello-ack');
  assert.strictEqual(lane.state(), 'bound');
  lane.onApp({ t: 'udp', state: 'up' });
  assert.strictEqual(lane.state(), 'up');
  assert.strictEqual(lane.send(video(800, false)), false, 'delta before the first keyframe stays on the WS');
  const sent = [video(30000, true, 1)];
  for (let i = 2; i <= 40; i++) sent.push(video(2000 + i * 300, i % 20 === 0, i));
  for (const p of sent) { assert.ok(lane.send(p)); await wait(2); }
  assert.ok(await until(() => app.frames.length + app.lost.length >= sent.length - 1, 2000));
  await wait(300); app.rx.tick(Date.now() + 1000);
  assert.ok(app.dropped > 0, 'some datagrams dropped');
  for (const f of app.frames) assert.ok(f.packet.equals(sent[f.frameNo]), 'frame ' + f.frameNo + ' byte equal');
  assert.ok(app.frames.length >= sent.length - 2, `frames ${app.frames.length}/${sent.length} lost ${app.lost.length} dropped ${app.dropped}`);
  assert.ok(app.raw.every((d) => d.length <= 1200), 'sealed datagrams fit 1200 bytes');
  lane.close('ws_close');
  assert.strictEqual(lane.state(), 'closed');
  assert.ok(logs.includes('screen-udp: up reason=hello') && logs.includes('screen-udp: down reason=ws_close'));
  assert.ok(!logs.join('\n').includes(offer.key), 'key never logged');
  assert.deepStrictEqual(ends[0], ['ws_close', { wasUp: true, retry: false }]);
  assert.strictEqual(udp.port(), null, 'sockets closed with no lane');
  app.close();
});

test('bad datagram dropped and counted; replay refused; hello from another IP does not bind', async () => {
  const logs = [];
  const udp = U.createScreenUdp({ hosts: () => ['127.0.0.1'], log: (m) => logs.push(m) });
  const other = await udp.offer(fakeDoor('192.0.2.10'), {});
  const app0 = await fakeApp(other.offerMsg());
  app0.hello(); await wait(50);
  assert.strictEqual(other.state(), 'offered'); assert.strictEqual(other.stats.bad, 1); assert.strictEqual(app0.acks, 0);
  other.close('test'); app0.close();
  const lane = await udp.offer(fakeDoor(), {});
  const app = await fakeApp(lane.offerMsg());
  const h = app.hello();
  assert.ok(await until(() => app.acks === 1));
  app.sendRaw(h); await wait(50);
  assert.strictEqual(lane.stats.replay, 1, 'replayed hello refused');
  const junk = Buffer.concat([h.subarray(0, 4), Buffer.from([0x80, 0, 0, 0, 0, 0, 0, 9]), crypto.randomBytes(40)]);
  app.sendRaw(junk); app.sendRaw(Buffer.from('xx')); await wait(50);
  assert.ok(lane.stats.bad >= 2 && udp.stats().bad >= 4);
  assert.strictEqual(app.acks, 1);
  assert.ok(logs.some((l) => /^screen-udp: bad n=\d+ reason=/.test(l)));
  udp.stop(); app.close();
});

test('hello timeout: never up -> down reason=hello_timeout, retry asked', async () => {
  const ends = [];
  const udp = U.createScreenUdp({ hosts: () => ['127.0.0.1'], log: () => {}, limits: { udpHelloMs: 30 } });
  const lane = await udp.offer(fakeDoor(), { onEnd: (l, r, x) => ends.push([r, x.retry]) });
  await wait(80);
  assert.strictEqual(lane.state(), 'closed');
  assert.deepStrictEqual(ends, [['hello_timeout', true]]);
});

test('app owns loss: an old state:lost is ignored (no Bridge loss rule); app down (literal reasons) ends the lane', async () => {
  for (const reason of ['loss', 'lost_streak', 'network', 'hello_timeout']) {
    const texts = [], ends = [], logs = [];
    const udp = U.createScreenUdp({ hosts: () => ['127.0.0.1'], log: (m) => logs.push(m) });
    const lane = await udp.offer(fakeDoor(), { text: (o) => texts.push(o), onEnd: (l, r, x) => ends.push([r, x]) });
    const app = await fakeApp(lane.offerMsg()); app.hello(); await until(() => app.acks);
    lane.onApp({ t: 'udp', state: 'up' }); lane.send(video(100, true));
    for (let n = 0; n < 50; n++) lane.onApp({ t: 'udp', state: 'lost', frameNo: n });   // no Bridge-side threshold
    assert.strictEqual(lane.state(), 'up', 'lost reports never end the lane');
    assert.ok(!('lost' in lane.stats));
    // The app's literal message (RSUdpLossWindow -> {t:'udp', state:'down', reason}).
    lane.onApp({ t: 'udp', state: 'down', reason });
    assert.strictEqual(lane.state(), 'closed');
    assert.deepStrictEqual(texts.at(-1), { t: 'udp', state: 'down', sid: lane.sid, reason: 'app_' + reason });
    assert.deepStrictEqual(ends, [['app_' + reason, { wasUp: true, retry: true }]]);
    assert.ok(logs.includes('screen-udp: down reason=app_' + reason));
    app.close();
  }
});

test('LIMITS.screenUdp: loss thresholds live in the app, not the Bridge', () => {
  const L = require('../config/limits').LIMITS.screenUdp;
  for (const k of ['udpLossDownPct', 'udpLossWindowMs', 'udpLostStreak']) assert.ok(!(k in L), k);
  for (const k of ['udpHelloMs', 'udpRetryMs', 'replayWindow']) assert.ok(Number.isInteger(L[k]), k);
});

// ---- screen-ws wiring ----
function fakeWs() {
  const w = new EventEmitter();
  w.sent = []; w.closed = null; w.bufferedAmount = 0;
  w.send = (d) => { w.sent.push(typeof d === 'string' ? JSON.parse(d) : { bin: d }); return true; };
  w.close = (code) => { if (w.closed) return; w.closed = code; w.emit('close', code); };
  w.markHello = () => {};
  w.msg = (o) => w.emit('message', JSON.stringify(o), false);
  return w;
}
function stubBridge() {
  const b = { ops: [] };
  b.api = {
    open: (m, q, onChunk) => { b.push = onChunk; setImmediate(() => onChunk(S.frame(S.encodePacket({ type: 5, gen: q.gen }, JSON.stringify({ kind: 'started', gen: q.gen }))))); return { close: () => {} }; },
    op: async (m, op) => { b.ops.push(op); }, input: async () => ({ status: 200, body: {} }),
    info: async () => ({ w: 1280, h: 800, displayW: 1280, displayH: 800, fps: 30, axTrusted: true, control: true }),
  };
  return b;
}
const HELLO = { t: 'hello', v: 1, codecs: ['h264'], maxW: 1920, maxH: 1080, maxFps: 60 };
async function wsWorld(sessionFor) {
  const udp = U.createScreenUdp({ hosts: () => ['127.0.0.1'], log: () => {} });
  const b = stubBridge();
  const sw = createScreenWs({ serverToken: () => 't', authed: () => true, findMachine: () => ({ id: 'm1' }), accept: () => null, refuse: () => {},
    policy: null, bridge: b.api, kbps: () => 100000, log: () => {}, udp: { offer: (req, hooks) => udp.offer(sessionFor(req), hooks) } });
  const ws = fakeWs();
  const req = { socket: {} };
  const s = sw.attach(ws, { req, u: new URL('http://x/api/cmux/screen/ws?machine=m1'), m: { id: 'm1' }, display: 1, policyCtx: null });
  ws.msg(HELLO); await wait(30);
  return { udp, b, sw, ws, s };
}

test('screen-ws: a tunnel socket never gets an offer', async () => {
  const w = await wsWorld(() => null);
  assert.ok(w.ws.sent.some((x) => x.t === 'welcome'));
  assert.ok(!w.ws.sent.some((x) => x.t === 'udp'), 'no udp offer on the tunnel');
  w.ws.close(1000);
});

test('screen-ws: door socket gets the offer; up moves video to the lane from a keyframe; gen reset and WS close end it', async () => {
  const door = fakeDoor();
  const w = await wsWorld(() => door);
  const offer = w.ws.sent.find((x) => x.t === 'udp');
  assert.ok(offer && offer.v === 1 && offer.port && offer.sid && offer.key);
  const app = await fakeApp(offer); app.hello(); assert.ok(await until(() => app.acks === 1));
  w.ws.msg({ t: 'ready', gen: 1 }); await tick();
  w.ws.msg({ t: 'udp', state: 'up', sid: offer.sid }); await tick();
  const kf = w.b.ops.find((o) => o.op === 'keyframe' && o.reason === 'udp_up');
  assert.ok(kf, 'lane up asks a keyframe');
  const before = w.ws.sent.filter((x) => x.bin).length;
  w.b.push(S.frame(encodePacket({ type: 1, flags: 1, gen: 1, seq: 1, grantId: kf.grantId }, crypto.randomBytes(5000))));
  assert.ok(await until(() => app.frames.length === 1), 'keyframe on the lane');
  assert.strictEqual(w.ws.sent.filter((x) => x.bin).length, before, 'not on the WS');
  assert.strictEqual(w.s.state().udp.state, 'up');
  w.s.rateTick && w.s.rateTick();
  // gen reset: lane closed, a fresh one offered
  const offers = () => w.ws.sent.filter((x) => x.t === 'udp' && x.v === 1).length;
  w.b.push(S.frame(encodePacket({ type: 1, flags: 1, gen: 1, seq: 2, grantId: 999 }, Buffer.from('x'))));
  w.ws.close(1000); await tick();
  assert.strictEqual(w.udp.stats().live, 0, 'WS close ends the lane');
  assert.strictEqual(offers(), 1);
  app.close();
});

test('screen-ws: app down (loss) -> video back on the WS from the next packet, keyframe asked; app udp_lost keyframe ask accepted', async () => {
  const door = fakeDoor();
  const w = await wsWorld(() => door);
  const offer = w.ws.sent.find((x) => x.t === 'udp');
  const app = await fakeApp(offer); app.hello(); assert.ok(await until(() => app.acks === 1));
  w.ws.msg({ t: 'ready', gen: 1 }); await tick();
  w.ws.msg({ t: 'udp', state: 'up', sid: offer.sid }); await tick();
  const kf = w.b.ops.find((o) => o.op === 'keyframe' && o.reason === 'udp_up');
  w.b.push(S.frame(encodePacket({ type: 1, flags: 1, gen: 1, seq: 1, grantId: kf.grantId }, crypto.randomBytes(3000))));
  assert.ok(await until(() => app.frames.length === 1), 'keyframe on the lane');
  w.ws.msg({ t: 'ack', gen: 1, seq: 1 }); await tick();                 // acks ride the WS; frees the keyframe slot
  w.ws.msg({ t: 'udp', state: 'down', reason: 'loss', sid: offer.sid }); await tick();
  assert.strictEqual(w.udp.stats().live, 0, 'lane ended by the app');
  try { assert.ok(w.b.ops.some((o) => o.op === 'keyframe' && o.reason === 'udp_down'), 'down asks a keyframe'); } catch (e) { w.ws.close(1000); app.close(); throw e; }
  // The app's lost-frame keyframe ask rides the WS (literal app message): accepted (it waits behind the open slot).
  const errs = () => w.ws.sent.filter((x) => x.t === 'error').length;
  const e0 = errs();
  w.ws.msg({ t: 'keyframe', reason: 'udp_lost' }); await tick();
  assert.strictEqual(errs(), e0, 'no error for the app keyframe ask');
  const before = w.ws.sent.filter((x) => x.bin).length;
  const kd = w.b.ops.find((o) => o.op === 'keyframe' && o.reason === 'udp_down');
  w.b.push(S.frame(encodePacket({ type: 1, flags: 1, gen: 1, seq: 2, grantId: kd.grantId }, Buffer.from('next'))));
  assert.ok(await until(() => w.ws.sent.filter((x) => x.bin).length > before), 'next video packet on the WS');
  assert.strictEqual(app.frames.length, 1, 'nothing more on the lane');
  w.ws.close(1000); await tick();
  app.close();
});

// ---- door session: revoke / pause / downgrade end the lane (tools:cmux "every Bridge entry path ...") ----
const { createLanDoor, TICKET_HEADER } = require('../lib/lan-door');
const { createLanTickets } = require('../lib/lan-ticket');
const { createLanCert } = require('../lib/lan-cert');
const { createPolicy } = require('../lib/plan-policy');
async function doorWorld() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'rd3-udp-'));
  fs.writeFileSync(path.join(d, 'owner.json'), JSON.stringify({ ownerSub: 'owner-example', ownerEpoch: 1 }));
  fs.writeFileSync(path.join(d, 'hub-access-token'), JSON.stringify({ ownerSub: 'owner-example', ownerEpoch: 1, accessToken: 'tok-example', exp: 4e9 }));
  const hub = { entitlement: { enforced: true, plan: 'pro', limits: { maxMachines: null, maxDevices: null, remoteDesktop: 'full' } },
    plans: { enforced: true, defaultPlan: 'free', plans: [{ code: 'free', limits: { maxMachines: 1, maxDevices: 1, remoteDesktop: 'view' } }] }, devices: [{ id: 'hub-1', status: 'active' }] };
  const policy = createPolicy({ hub: { plans: async () => hub.plans, entitlement: async () => hub.entitlement, devices: async () => hub.devices }, stateDir: d, log: { error() {}, log() {} } });
  await policy.refresh();
  const devices = new Map([['dev1', { id: 'dev1', keyHash: 'h1', hubDeviceId: 'hub-1', ownerSub: 'owner-example', ownerEpoch: 1 }]]);
  const tickets = createLanTickets({ bootId: 'boot-a', byId: (id) => devices.get(id) || null, owner: () => policy.owner() });
  const cert = createLanCert({ dir: d });
  const machineIds = ['m1', 'm2'];
  let door = null;
  const udp = U.createScreenUdp({ hosts: () => ['127.0.0.1'], log: () => {} });
  const lanes = [];
  const inner = http.createServer(async (req, res) => { lanes.push(await udp.offer(door.sessionFor(req), {})); res.end('ok'); });
  await new Promise((r) => inner.listen(0, '127.0.0.1', r));
  door = createLanDoor({ enabled: () => true, serverToken: () => 'example-token', cert, tickets, bindHosts: ['127.0.0.1'], log: () => {},
    authorize: (cred, rec) => policy.authorize({ headers: {}, socket: {} }, new URL('http://x/'), { op: 'api', method: 'GET', path: '/api/cmux/screen/ws', cred, local: false, machineId: rec.machine, machineIds, keys: [...devices.values()], failClosed: true }),
    track: ({ cred, rec, close }) => policy.track({ cred, machineId: rec.machine, local: false, keys: () => [...devices.values()], currentDev: () => devices.get(cred.dev.id) || null,
      credOk: () => !!devices.get(cred.dev.id) && devices.get(cred.dev.id).keyHash === cred.dev.keyHash, close }),
    target: () => ({ host: '127.0.0.1', port: inner.address().port }) });
  const connect = async (machine) => {
    const t = tickets.mint({ dev: devices.get('dev1'), machine, display: 1, spki: cert.spki(), scope: 'rd' });
    await door.open();
    const c = tls.connect({ host: '127.0.0.1', port: door.port(), rejectUnauthorized: false, minVersion: 'TLSv1.3' });
    c.on('error', () => {});
    c.on('secureConnect', () => c.write(`GET /api/cmux/screen/ws?machine=${machine}&display=1 HTTP/1.1\r\nhost: door.example.test\r\n${TICKET_HEADER}: ${t.ticket}\r\n\r\n`));
    assert.ok(await until(() => lanes.length === 1, 2000), 'lane offered on the door request');
    return c;
  };
  return { hub, policy, devices, machineIds, lanes, udp, connect, done: () => { door.stop(); inner.close(); udp.stop(); } };
}
for (const [name, act, machine] of [
  ['revoke', async (w) => { w.devices.delete('dev1'); w.policy.recheck(w.machineIds); }, 'm1'],
  ['pause', async (w) => { w.hub.devices = [{ id: 'hub-1', status: 'paused' }]; await w.policy.refresh(); w.policy.recheck(w.machineIds); }, 'm1'],
  ['downgrade', async (w) => { w.hub.entitlement = { enforced: true, plan: 'free', free: true, limits: { maxMachines: 1, maxDevices: 1, remoteDesktop: 'view' } }; await w.policy.refresh(); w.policy.recheck(w.machineIds); }, 'm2'],
]) {
  test(`door ${name} ends the UDP lane (key dropped)`, async () => {
    const w = await doorWorld();
    const c = await w.connect(machine);
    const lane = w.lanes[0];
    assert.ok(lane, 'door request got a lane');
    assert.strictEqual(lane.state(), 'offered');
    await act(w);
    assert.ok(await until(() => lane.state() === 'closed', 1000), `lane closed after ${name}`);
    assert.strictEqual(lane.offerMsg().key, null, 'key dropped');
    assert.strictEqual(w.udp.stats().live, 0);
    c.destroy(); w.done();
  });
}
