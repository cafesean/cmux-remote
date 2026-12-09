'use strict';
// HMXL-004 (p49 A2.4): GET /cmux/sessions-stream pushes the list snapshot when it changes (built once, shared
// by every client, heartbeat), capped by listStreamsMax; GET /api/sessions-stream pipes one Mac's stream.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { createSessionRoutes, LIMITS } = require('../sessions/routes.js');
const { createSessionsProxy } = require('../lib/sessions-proxy.js');

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 4000) => { const t = Date.now() + ms; while (Date.now() < t) { if (fn()) return true; await wait(10); } return false; };
const TAB = (n, title = `t${n}`) => ({ id: `surface:${n}`, ref: `surface:${n}`, title, type: 'terminal' });

function harness() {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hmxl4-')));
  const state = { tabs: [TAB(1)], reads: 0 };
  const r = createSessionRoutes({
    machineId: 'mini', backend: 'cmux', home, listSnapshotMs: 25, joinPollMs: 60000, statusPollMs: 60000,
    sseHead: (res) => res.writeHead(200, { 'content-type': 'text/event-stream' }),
    log: () => {},
    loadTree: async () => { state.reads++; return [{ ref: 'workspace:1', title: 'W', tabs: state.tabs }]; },
    readEvents: async () => ({ events: [], more: false }),
    procSnapshot: async () => ({ table: [], sessions: [] }),
  });
  const open = () => {
    const s = { code: 0, frames: [], hb: 0, body: null, h: {}, socket: { destroyed: false } };
    const req = { method: 'GET', headers: {}, on: (e, fn) => { s.h[`req:${e}`] = fn; } };
    const res = {
      socket: s.socket,
      writeHead(c) { s.code = c; },
      write(t) {
        if (t === ': hb\n\n') { s.hb++; return true; }
        const m = /^data: (.*)\n\n$/s.exec(t);
        assert.ok(m, `SSE data frame: ${t}`);
        s.frames.push(JSON.parse(m[1]));
        return true;
      },
      end(b) { s.body = b ? JSON.parse(b) : null; },
      on: (e, fn) => { s.h[`res:${e}`] = fn; },
    };
    assert.strictEqual(r.handle(req, res, new URL('http://x/cmux/sessions-stream')), true);
    s.close = () => { if (s.h['res:close']) s.h['res:close'](); if (s.h['req:close']) s.h['req:close'](); };
    return s;
  };
  return { r, state, open };
}

test('snapshot on open, a frame only when rows change, seq increases, nothing when the rows are the same', async () => {
  const h = harness();
  const a = h.open();
  assert.strictEqual(a.code, 200);
  assert.ok(await until(() => a.frames.length === 1), 'first snapshot once the first build lands');
  const f0 = a.frames[0];
  assert.strictEqual(f0.type, 'snapshot');
  assert.strictEqual(f0.machineId, 'mini');
  assert.deepStrictEqual(f0.sessions.map((x) => x.id), ['mini:surface:1']);
  assert.ok(Number.isInteger(f0.seq) && f0.seq > 0);
  assert.ok(typeof f0.snapshotAt === 'number');
  // Builds keep running on the shared loop (a stream is a live reader) but the rows are the same: no frame.
  const reads = h.state.reads;
  assert.ok(await until(() => h.state.reads >= reads + 3), 'the shared loop keeps building while a stream is open');
  assert.strictEqual(a.frames.length, 1);
  // A second client gets the current snapshot at once: the same rows, stamped with the newest build's seq.
  const b = h.open();
  assert.strictEqual(b.frames.length, 1);
  assert.ok(b.frames[0].seq >= f0.seq);
  assert.deepStrictEqual(b.frames[0].sessions, f0.sessions);
  // Rows change -> one new frame to every client, higher seq.
  h.state.tabs = [TAB(1), TAB(2)];
  assert.ok(await until(() => a.frames.length === 2 && b.frames.length === 2));
  assert.ok(a.frames[1].seq > f0.seq);
  assert.deepStrictEqual(a.frames[1].sessions.map((x) => x.id), ['mini:surface:1', 'mini:surface:2']);
  assert.deepStrictEqual(a.frames[1], b.frames[1]);
  await wait(100);
  assert.strictEqual(a.frames.length, 2, 'no frame while nothing changed');
  a.close(); b.close();
  assert.strictEqual(h.r.cacheSizes().listStreams, 0);
});

test('listStreamsMax: the next one gets 429 too_many_list_streams; a closed stream frees its slot', async () => {
  const h = harness();
  const open = [];
  for (let i = 0; i < LIMITS.listStreamsMax; i++) open.push(h.open());
  assert.ok(open.every((s) => s.code === 200));
  const over = h.open();
  assert.strictEqual(over.code, 429);
  assert.deepStrictEqual(over.body, { error: 'too_many_list_streams' });
  open[0].close();
  open[0].close();   // twice: counted once
  const again = h.open();
  assert.strictEqual(again.code, 200);
  assert.strictEqual(h.r.cacheSizes().listStreams, LIMITS.listStreamsMax);
  for (const s of [...open.slice(1), again]) s.close();
  assert.strictEqual(h.r.cacheSizes().listStreams, 0);
});

test('a client that left with no close event is dropped by the gone check; heartbeat comments are sent', async () => {
  const saved = { gone: LIMITS.listStreamGoneMs, hb: LIMITS.streamHeartbeatMs };
  LIMITS.listStreamGoneMs = 20; LIMITS.streamHeartbeatMs = 15;
  try {
    const h = harness();
    const s = h.open();
    assert.ok(await until(() => s.hb >= 2), 'heartbeat sent');
    assert.strictEqual(h.r.cacheSizes().listStreams, 1);
    s.socket.destroyed = true;   // Bun: the socket is gone, no 'close' fired
    assert.ok(await until(() => h.r.cacheSizes().listStreams === 0), 'slot freed without a close event');
    const hb = s.hb;
    await wait(60);
    assert.strictEqual(s.hb, hb, 'no writes after the client left');
  } finally { LIMITS.listStreamGoneMs = saved.gone; LIMITS.streamHeartbeatMs = saved.hb; }
});

test('GET /cmux/sessions is unchanged next to an open list stream', async () => {
  const h = harness();
  const s = h.open();
  assert.ok(await until(() => s.frames.length === 1));
  const got = await new Promise((resolve) => {
    let code = 0;
    h.r.handle({ method: 'GET', headers: {} }, { writeHead(c) { code = c; }, end: (b) => resolve({ code, json: JSON.parse(b) }) }, new URL('http://x/cmux/sessions'));
  });
  assert.strictEqual(got.code, 200);
  assert.strictEqual('type' in got.json || 'seq' in got.json, false);
  assert.deepStrictEqual(got.json.sessions.map((x) => x.id), s.frames[0].sessions.map((x) => x.id));
  s.close();
});

// Proxy: the literal frame bytes the Bridge writes pass through unchanged.
function proxyHarness(machines, answer) {
  const calls = [];
  const upstream = async (m, pq) => { calls.push([m.id, pq]); return answer(m, pq); };
  const px = createSessionsProxy({ machines, upstream, accessHeaders: () => ({}), findMachine: (id) => machines.find((m) => m.id === id) });
  const run = async (url) => {
    const out = { code: 0, chunks: [], headers: null };
    const res = { writeHead(c, hd) { out.code = c; out.headers = hd; }, write(b) { out.chunks.push(Buffer.from(b).toString()); return true; }, end(b) { if (b) out.chunks.push(String(b)); }, on() {}, removeListener() {}, once() {}, destroyed: false, writableEnded: false };
    assert.strictEqual(await px.handle({ method: 'GET', headers: {} }, res, new URL(url)), true);
    return out;
  };
  return { run, calls };
}
const sseBody = (text) => new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(text)); c.close(); } });

test('proxy: /api/sessions-stream?machine= pipes that Bridge\'s stream; 400 without machine when there are two; 404 from an old Bridge is relayed', async () => {
  const machines = [{ id: 'mac-a', label: 'A', secret: 's' }, { id: 'mac-b', label: 'B', secret: 's' }];
  const frame = `data: ${JSON.stringify({ type: 'snapshot', seq: 3, machineId: 'mac-a.example.test', sessions: [], snapshotAt: 1 })}\n\n`;
  const p = proxyHarness(machines, (m) => (m.id === 'mac-a'
    ? { ok: true, status: 200, headers: new Headers({ 'content-type': 'text/event-stream' }), body: sseBody(frame) }
    : { ok: false, status: 404, headers: new Headers({ 'content-type': 'application/json' }), body: null, json: async () => ({ error: 'not_found' }) }));
  const a = await p.run('http://x/api/sessions-stream?machine=mac-a');
  assert.strictEqual(a.code, 200);
  assert.strictEqual(a.headers['content-type'], 'text/event-stream');
  assert.strictEqual(a.chunks.join(''), frame);
  assert.deepStrictEqual(p.calls[0], ['mac-a', '/cmux/sessions-stream']);
  const old = await p.run('http://x/api/sessions-stream?machine=mac-b');
  assert.strictEqual(old.code, 404);
  const none = await p.run('http://x/api/sessions-stream');
  assert.strictEqual(none.code, 400);
  assert.deepStrictEqual(JSON.parse(none.chunks.join('')), { error: 'machine_required' });
  const unknown = await p.run('http://x/api/sessions-stream?machine=nope');
  assert.strictEqual(unknown.code, 404);
  // One machine: ?machine= is optional.
  const one = proxyHarness([machines[0]], () => ({ ok: true, status: 200, headers: new Headers({ 'content-type': 'text/event-stream' }), body: sseBody(frame) }));
  assert.strictEqual((await one.run('http://x/api/sessions-stream')).code, 200);
});

const BUN = [process.env.BUN_BIN, path.join(os.homedir(), '.bun/bin/bun'), '/opt/homebrew/bin/bun'].find((p) => p && fs.existsSync(p));
test('under Bun: clients that leave a real list stream free their slots', { skip: !BUN && 'no bun' }, () => {
  const out = execFileSync(BUN, [path.join(__dirname, 'fixtures', 'list-stream-close.js')], { timeout: 20000 }).toString().trim().split('\n').pop();
  assert.deepStrictEqual(JSON.parse(out), { leaked: 0, lastCode: 200 });
});
