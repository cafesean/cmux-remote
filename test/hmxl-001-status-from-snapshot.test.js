'use strict';
// HMXL-001 (HMX-206, p49 A2.1): thread-stream status and `gone` come from accepted list-snapshot PUBLICATION
// (an in-process subscriber), not from a per-stream cmux tree read.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createSessionRoutes } = require('../sessions/routes.js');

const mk = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hmxl1-')));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 4000) => { const t = Date.now() + ms; while (Date.now() < t) { if (fn()) return true; await wait(10); } return false; };
const TAB = (n) => ({ id: `surface:${n}`, ref: `surface:${n}`, title: `t${n}`, type: 'terminal' });
const TREE = (...ns) => [{ ref: 'workspace:1', title: 'W', tabs: ns.map(TAB) }];

// Scripted harness: every cmux tree read waits for the test to release it with step(value), so a test
// controls exactly which build sees which tree. value: array = accepted tree, null = failed read.
function harness({ tabs = 1 } = {}) {
  const home = mk();
  const dir = path.join(home, '.claude', 'projects', '-w');
  fs.mkdirSync(dir, { recursive: true });
  const events = [];
  const waiters = [];
  const logs = [];
  const state = { reads: 0 };
  const transcriptFor = (n) => {
    const p = path.join(dir, `sess${n}.jsonl`);
    fs.writeFileSync(p, JSON.stringify({ type: 'user', uuid: '00000000-0000-4000-8000-000000000001', timestamp: new Date().toISOString(), message: { role: 'user', content: 'hi' } }) + '\n');
    return p;
  };
  const ev = (n, event) => events.push({ ts: Date.now(), sessionId: `sess${n}`, event, transcriptPath: transcriptFor(n), surfaceId: `surface:${n}`, cwd: '/w' });
  const r = createSessionRoutes({
    machineId: 'mini', backend: 'cmux', home, listSnapshotMs: 25, joinPollMs: 60000, statusPollMs: 40,   // old code polled the tree this often per stream; the new code never does
    sseHead: (res) => res.writeHead(200, { 'content-type': 'text/event-stream' }),
    log: (l) => logs.push(l),
    loadTree: () => { state.reads++; return new Promise((res) => waiters.push(res)); },
    readEvents: async () => ({ events: events.slice(), more: false }),
    procSnapshot: async () => ({ table: [], sessions: [] }),
  });
  const step = async (v) => { assert.ok(await until(() => waiters.length > 0), 'a tree read is waiting'); waiters.shift()(v); };
  const get = () => new Promise((resolve) => {
    let code = 0;
    r.handle({ method: 'GET', headers: {} }, { writeHead(c) { code = c; }, end: (b) => resolve({ code, json: JSON.parse(b) }) }, new URL('http://x/cmux/sessions'));
  });
  const open = (sf, { throwOnWrite = false } = {}) => {
    const frames = [];
    const h = {};
    const flag = { throwOnWrite: false };
    const req = { method: 'GET', headers: {}, on: (e, fn) => { h[e] = fn; } };
    const res = { writeHead() {}, write: (s) => { if (flag.throwOnWrite) throw new Error('closed socket'); const m = /^data: (.*)\n\n$/s.exec(s); if (m) frames.push(JSON.parse(m[1])); }, end() { frames.push({ type: 'END' }); }, on() {}, headersSent: true };
    r.handle(req, res, new URL(`http://x/cmux/sessions/${encodeURIComponent(`mini:${sf}`)}/thread-stream`));
    return { frames, flag, close: () => h.close && h.close() };
  };
  const lastLog = () => logs[logs.length - 1] || '';
  return { r, step, get, open, events, ev, logs, state, lastLog, waiters };
}
const types = (s) => s.frames.map((f) => f.type);

// Opening a stream does one routing tree read (findTab); consume it, then the stream registers.
async function openStream(h, sf, treeForOpen, opts) {
  const s = h.open(sf, opts);
  await h.step(treeForOpen);   // findTab read for routing
  return s;
}

test('N open streams cause no tree reads beyond the list builds; treeReads= counts each read; threadStreams= tracks open streams', async () => {
  const h = harness();
  const g = h.get();
  await h.step(TREE(1, 2, 3, 4));
  assert.equal((await g).code, 200);
  const streams = [];
  for (const n of [1, 2, 3, 4]) streams.push(await openStream(h, `surface:${n}`, TREE(1, 2, 3, 4)));
  await wait(50);
  // From here only list builds may read the tree. Release builds one at a time and count reads vs builds.
  const readsBefore = h.state.reads;
  const logsBefore = h.logs.length;
  let maxWaiting = 0;
  const sampler = setInterval(() => { maxWaiting = Math.max(maxWaiting, h.waiters.length); }, 5);
  try {
    for (let i = 0; i < 3; i++) await h.step(TREE(1, 2, 3, 4));
    await until(() => h.logs.length >= logsBefore + 3);
    await wait(250);   // 4 streams, several 40 ms status periods: none may read the tree
  } finally { clearInterval(sampler); }
  const builds = h.logs.length - logsBefore;
  assert.equal(builds, 3);
  // The only tree read that can be waiting is the list loop's next build; stream ticks would add more.
  assert.ok(maxWaiting <= 1, `at most one read waiting, saw ${maxWaiting}`);
  assert.ok(h.state.reads - readsBefore <= builds + 1, `${h.state.reads - readsBefore} reads for ${builds} builds`);
  assert.match(h.lastLog(), /treeReads=\d+ threadStreams=4/);
  const m = (l) => Number(/treeReads=(\d+)/.exec(l)[1]);
  assert.equal(m(h.logs[h.logs.length - 1]) - m(h.logs[logsBefore]), builds - 1, 'treeReads rises by one per read');
  assert.ok(m(h.logs[h.logs.length - 1]) >= 1);
  streams[0].close(); streams[1].close();
  await h.step(TREE(1, 2, 3, 4));
  await until(() => /threadStreams=2/.test(h.lastLog()));
  assert.match(h.lastLog(), /threadStreams=2/, 'gauge falls on close');
  streams[2].close(); streams[3].close();
});

test('a new stream receives the current accepted snapshot row at open, with no build in between', async () => {
  const h = harness();
  h.ev(1, 'UserPromptSubmit');
  const g = h.get(); await h.step(TREE(1)); await g;   // accepted snapshot: row is 'working'
  h.ev(1, 'Stop');                                       // the pane moved on; no build has published it
  const s = h.open('surface:1');
  await h.step(TREE(1));                                 // routing read only; release no list build
  // The stream's own first describe sees the new state; the accepted snapshot row says 'working'. The
  // immediate delivery of that row is the status frame (nothing else could produce it: no build ran).
  assert.ok(await until(() => types(s).includes('status')), JSON.stringify(s.frames));
  assert.equal(s.frames.find((f) => f.type === 'status').status, 'working');
  s.close();
});

test('status frame is emitted at publication when the row status changes (same frame shape)', async () => {
  const h = harness();
  h.ev(1, 'UserPromptSubmit');
  const g = h.get(); await h.step(TREE(1)); await g;
  const s = await openStream(h, 'surface:1', TREE(1));
  await h.step(TREE(1));
  await wait(50);
  assert.deepEqual(types(s).filter((t) => t === 'status'), []);
  h.ev(1, 'Stop');
  await h.step(TREE(1));
  assert.ok(await until(() => types(s).includes('status')), JSON.stringify(s.frames));
  const f = s.frames.find((x) => x.type === 'status');
  assert.deepEqual(Object.keys(f).sort(), ['session', 'status', 'type']);
  assert.equal(f.session, 'mini:surface:1');
  assert.notEqual(f.status, 'working');
  s.close();
});

test('gone only after 2 consecutive accepted builds without the row; failed builds and stalls are ignored', async () => {
  const h = harness();
  const g = h.get(); await h.step(TREE(1, 2)); await g;
  const s = await openStream(h, 'surface:1', TREE(1, 2));
  await h.step(TREE(1, 2));
  await step1(h, TREE(2));            // accepted build 1 without the row
  assert.ok(!types(s).includes('gone'));
  await wait(150);                    // stalled: the next build is blocked on its tree read, nothing publishes
  assert.ok(!types(s).includes('gone'), 'a stalled build is not a build');
  await h.step(null);                 // failed build: ignored
  await wait(60);
  assert.ok(!types(s).includes('gone'), 'a failed build does not count');
  await h.step(TREE(2));              // accepted build 2 without the row
  assert.ok(await until(() => types(s).includes('gone')), JSON.stringify(s.frames));
  assert.ok(types(s).includes('END'), 'response ended');
});
async function step1(h, v) { await h.step(v); await wait(40); }

test('missing / present / missing does not fire gone', async () => {
  const h = harness();
  const g = h.get(); await h.step(TREE(1, 2)); await g;
  const s = await openStream(h, 'surface:1', TREE(1, 2));
  await h.step(TREE(1, 2));
  await step1(h, TREE(2));
  await step1(h, TREE(1, 2));
  await step1(h, TREE(2));
  await wait(80);
  assert.ok(!types(s).includes('gone'), JSON.stringify(s.frames));
  await step1(h, TREE(2));            // now two in a row
  assert.ok(await until(() => types(s).includes('gone')));
});

test('a throwing subscriber never fails publication or starves the others', async () => {
  const h = harness();
  h.ev(1, 'UserPromptSubmit'); h.ev(2, 'UserPromptSubmit');
  const g = h.get(); await h.step(TREE(1, 2)); await g;
  const bad = await openStream(h, 'surface:1', TREE(1, 2));
  const good = await openStream(h, 'surface:2', TREE(1, 2));
  await h.step(TREE(1, 2));
  await wait(50);
  bad.flag.throwOnWrite = true;       // its next emit throws inside the subscriber
  h.ev(1, 'Stop'); h.ev(2, 'Stop');
  await h.step(TREE(1, 2));
  assert.ok(await until(() => types(good).includes('status')), 'the healthy stream still got its frame');
  const l = await h.get();
  assert.equal(l.code, 200, 'publication still succeeded; list answers');
  bad.close(); good.close();
});

test('subscriber unregisters on close: no frames after close and the gauge drops', async () => {
  const h = harness();
  h.ev(1, 'UserPromptSubmit');
  const g = h.get(); await h.step(TREE(1)); await g;
  const s = await openStream(h, 'surface:1', TREE(1));
  await h.step(TREE(1));
  s.close();
  const n = s.frames.length;
  h.ev(1, 'Stop');
  await h.step(TREE(1));
  await until(() => /threadStreams=0/.test(h.lastLog()));
  assert.match(h.lastLog(), /threadStreams=0/);
  await wait(80);
  assert.equal(s.frames.length, n, 'nothing after close');
});
