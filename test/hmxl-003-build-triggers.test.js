'use strict';
// HMXL-003 (HMX-206, p49 A2.3): list builds run only while a reader is live; an in-process hook append marks
// the list due; invalidation coalesces with the one build in flight; a GET never waits on a build.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createSessionRoutes } = require('../sessions/routes.js');
const eventlog = require('../radar/eventlog.js');

const mk = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hmxl3-')));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 4000) => { const t = Date.now() + ms; while (Date.now() < t) { if (fn()) return true; await wait(10); } return false; };
const TAB = (n) => ({ id: `surface:${n}`, ref: `surface:${n}`, title: `t${n}`, type: 'terminal' });
const TREE = (...ns) => [{ ref: 'workspace:1', title: 'W', tabs: ns.map(TAB) }];

// Scripted harness: every cmux tree read waits for the test to release it with step(value), so a test
// controls exactly which build sees which tree. value: array = accepted tree, null = failed read.
function harness({ clock } = {}) {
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
    now: clock || Date.now,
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

test('append listener: called once per appended event; a throwing listener does not break the append or starve others', () => {
  const dir = mk();
  const seen = [];
  const off1 = eventlog.addAppendListener(() => { throw new Error('boom'); });
  const off2 = eventlog.addAppendListener((ev) => seen.push(ev.event));
  try {
    const ev = eventlog.appendEventSync(dir, { session_id: 's1', hook_event_name: 'Stop' }, 1000);
    assert.ok(ev, 'append returned the event');
    assert.deepEqual(seen, [ev.event]);
    const body = fs.readFileSync(eventlog.dayFile(eventlog.eventsDir(dir), 1000), 'utf8');
    assert.equal(body.trim().split('\n').length, 1, 'the line was written once');
    assert.equal(eventlog.appendEventSync(dir, { nope: 1 }, 1000), null);
    assert.equal(seen.length, 1, 'a rejected payload calls no listener');
  } finally { off1(); off2(); }
  eventlog.appendEventSync(dir, { session_id: 's1', hook_event_name: 'Stop' }, 2000);
  assert.equal(seen.length, 1, 'removed listener is not called');
});

test('no list reader (no GET for 30 s, no thread stream): the fast timer stops; one idle-period timer remains', async () => {
  let t = 1000000;
  const h = harness({ clock: () => t });
  const g = h.get(); await h.step(TREE(1)); await g;
  assert.equal(h.state.reads, 1);
  t += 31000;                      // reader gone: idle
  await step1(h);                  // the pending fast tick finds the snapshot due by the idle period and builds once
  await wait(120);                 // then re-arms the idle-period timer (not 25 ms)
  const before = h.state.reads;
  t += 16000;                      // a full idle refresh period later by the fake clock
  await wait(200);                 // the old 25 ms interval would have rebuilt by now
  assert.equal(h.state.reads, before, 'no 25 ms ticks while idle');
  assert.equal(h.waiters.length, 0);
  // a reader returning gets a build at once (GET path) and re-arms the fast loop
  const g2 = h.get();
  await step1(h);
  assert.equal((await g2).code, 200);
  await wait(60);
  t += 3000;
  await step1(h);                  // fast loop is back: due again after the clock moved, with no further GET
});

test('hook append (in-process listener) marks the list due; a build follows with no GET and a stream-only reader sees it', async () => {
  const h = harness();
  const dir = mk();
  const off = eventlog.addAppendListener(() => h.r.invalidateList({ ifRead: true }));
  try {
    h.ev(1, 'UserPromptSubmit');
    const g = h.get(); await h.step(TREE(1)); await g;
    const s = h.open('surface:1');
    await h.step(TREE(1));         // routing read
    await h.step(TREE(1));         // list build the open kicks (or the loop's)
    await wait(80);
    assert.deepEqual(types(s).filter((x) => x === 'status'), ['status'].slice(0, types(s).filter((x) => x === 'status').length));
    const nStatus = types(s).filter((x) => x === 'status').length;
    h.ev(1, 'Stop');               // the log row the build reads
    eventlog.appendEventSync(dir, { session_id: 'sess1', hook_event_name: 'Stop' });   // the in-process append
    await step1(h);                // a build starts right after the append (no GET issued)
    assert.ok(await until(() => types(s).filter((x) => x === 'status').length > nStatus), JSON.stringify(s.frames));
    s.close();
  } finally { off(); }
});

async function step1(h) { await h.step(TREE(1)); }

test('hook append with no reader marks due but starts no build', async () => {
  let t = 1000000;
  const h = harness({ clock: () => t });
  const g = h.get(); await h.step(TREE(1)); await g;
  t += 31000;
  await step1(h);                  // the pending fast tick builds once (idle period passed)
  await wait(120);
  const before = h.state.reads;
  h.r.invalidateList({ ifRead: true });
  await wait(100);
  assert.equal(h.state.reads, before);
});

test('invalidation coalesces with the build in flight (one read outstanding), then one follow-up build', async () => {
  const h = harness();
  const g = h.get(); await h.step(TREE(1)); await g;
  h.r.invalidateList();
  assert.ok(await until(() => h.waiters.length === 1));
  const reads = h.state.reads;
  h.r.invalidateList(); h.r.invalidateList(); h.r.invalidateList({ ifRead: true });
  await wait(100);
  assert.equal(h.waiters.length, 1, 'still one build in flight');
  assert.equal(h.state.reads, reads, 'no second concurrent tree read');
  await h.step(TREE(1));           // the in-flight build lands; a mid-build invalidation leaves it due
  assert.ok(await until(() => h.waiters.length === 1), 'one follow-up build starts on the next tick');
  assert.equal(h.state.reads, reads + 1);
});

test('GET during a build answers the last good snapshot at once', async () => {
  const h = harness();
  const g = h.get(); await h.step(TREE(1)); await g;
  h.r.invalidateList();
  assert.ok(await until(() => h.waiters.length === 1));
  const t0 = Date.now();
  const res = await h.get();       // the build is blocked on its tree read; the GET must not wait for it
  assert.equal(res.code, 200);
  assert.equal(res.json.sessions.length, 1);
  assert.ok(Date.now() - t0 < 500);
  assert.equal(h.waiters.length, 1, 'still the one build in flight');
});
