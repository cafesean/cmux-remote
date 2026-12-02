'use strict';
// hmx k254c (HMX-192 k254) — a list build waited on a LIVE screen read for every waiting row (rows.choice,
// capped at choiceScreenTimeoutMs): builds run every few seconds, so the shared read had always expired and
// every build re-read every waiting pane. The list build now peeks: it answers the menu from the last
// COMPLETED read of that surface and starts a refresh read in the background (at most one in flight per
// surface). Single-row reads still wait for a live read. tree and unread run at once.
// Disk is a temp dir, events and screens are injected; ids and paths are examples.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createSessionRoutes } = require('../sessions/routes.js');
const { createChoiceReader, LIMITS: CHOICE } = require('../sessions/choice.js');

const GRIDS = path.join(__dirname, 'fixtures', 'grids');
const load = (n) => JSON.parse(fs.readFileSync(path.join(GRIDS, `${n}.json`), 'utf8')).grid;
const tick = () => new Promise((r) => setImmediate(r));
const deferred = () => { let resolve; const p = new Promise((r) => { resolve = r; }); return { p, resolve }; };

// N cmux panes, each a claude session waiting on a permission prompt.
function setup(n, extra = {}) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'k254c-')));
  const dir = path.join(home, '.claude', 'projects', '-w');
  fs.mkdirSync(dir, { recursive: true });
  const t = Date.now() - 5000;
  const events = [];
  const tabs = [];
  for (let i = 0; i < n; i++) {
    const sid = `s${i}`;
    const f = path.join(dir, `${sid}.jsonl`);
    fs.writeFileSync(f, JSON.stringify({ type: 'user', uuid: `00000000-0000-4000-8000-00000000000${i}`, timestamp: new Date(t).toISOString(), message: { role: 'user', content: 'go' } }) + '\n');
    events.push({ ts: t, sessionId: sid, event: 'UserPromptSubmit', transcriptPath: f, surfaceId: `surface:${i}`, cwd: '/w' });
    events.push({ ts: t + 1000, sessionId: sid, event: 'Notification', notificationType: 'permission_prompt', transcriptPath: f, surfaceId: `surface:${i}`, cwd: '/w' });
    tabs.push({ id: `surface:${i}`, ref: `surface:${i}`, title: `t${i}`, type: 'terminal' });
  }
  const lines = [];
  const r = createSessionRoutes({ machineId: 'mac', backend: 'cmux', home, listSnapshotMs: 0, log: (s) => lines.push(s),
    loadTree: async () => [{ ref: 'workspace:1', title: 'W', tabs }],
    readEvents: async () => ({ events, more: false }),
    procSnapshot: async () => ({ table: [], sessions: [] }),
    ...extra });
  return { r, lines };
}
const get = (r, url) => new Promise((resolve) => {
  r.handle({ method: 'GET', headers: {} }, { writeHead() {}, end: (b) => resolve(JSON.parse(b)) }, new URL(`http://x${url}`));
});
const stepsOf = (line) => Object.fromEntries(line.match(/ steps=(\S+) /)[1].split(',').map((kv) => { const [k, v] = kv.split(':'); return [k, Number(v)]; }));

test('k254c (a): a list build never waits on a screen read that never settles', async () => {
  let reads = 0;
  const { r, lines } = setup(3, { readGrid: () => { reads++; return new Promise(() => {}); } });
  const t0 = Date.now();
  const l = await get(r, '/cmux/sessions');
  const ms = Date.now() - t0;
  assert.ok(l.sessions.every((s) => s.status === 'needs-you'), JSON.stringify(l.sessions.map((s) => s.status)));
  assert.ok(l.sessions.every((s) => !s.choice || s.choice.source !== 'menu'), 'no live menu without a completed read');
  assert.ok(ms < CHOICE.choiceScreenTimeoutMs / 2, `build took ${ms} ms`);
  const steps = stepsOf(lines.find((x) => x.startsWith('list-build ')));
  assert.ok((steps['rows.choice'] || 0) < CHOICE.choiceScreenTimeoutMs / 4, `rows.choice ${steps['rows.choice']} ms`);
  assert.equal(reads, 3, 'one background read per waiting surface');
  await get(r, '/cmux/sessions');
  assert.equal(reads, 3, 'a second build starts no read while one is in flight');
});

test('k254c (b): the next list build shows the menu from the last completed read', async () => {
  const { r } = setup(1, { readGrid: async () => load('a14-permission') });
  const first = await get(r, '/cmux/sessions');
  assert.ok(!first.sessions[0].choice || first.sessions[0].choice.source !== 'menu', 'first build: no completed read yet');
  await tick();
  const second = await get(r, '/cmux/sessions');
  assert.equal(second.sessions[0].choice && second.sessions[0].choice.source, 'menu');
});

test('k254c (b): peek answers the last completed parse, never for a session that is not waiting', async () => {
  const c = createChoiceReader({ readGrid: async () => load('a14-permission') });
  assert.equal(await c.choiceFor({ status: 'needs-you', surface: 'S1', screen: 'peek' }), null, 'nothing read yet');
  await tick();
  const p = await c.choiceFor({ status: 'needs-you', surface: 'S1', screen: 'peek' });
  const live = await c.choiceFor({ status: 'needs-you', surface: 'S1', screen: true, fresh: true });
  assert.equal(p.source, 'menu');
  assert.deepEqual(p, live, 'peek = the same choice a live read gives');
  assert.equal(await c.choiceFor({ status: 'working', surface: 'S1', screen: 'peek' }), null);
});

test('k254c (c): peek starts at most one read per surface while one is in flight', async () => {
  const pending = [];
  const c = createChoiceReader({ readGrid: () => { const d = deferred(); pending.push(d); return d.p; } });
  await c.choiceFor({ status: 'needs-you', surface: 'S1', screen: 'peek' });
  await c.choiceFor({ status: 'needs-you', surface: 'S1', screen: 'peek' });
  await c.choiceFor({ status: 'needs-you', surface: 'S2', screen: 'peek' });
  assert.equal(pending.length, 2, 'S1 once, S2 once');
  pending[0].resolve(load('a14-permission'));
  await tick(); await tick();
  const p = await c.choiceFor({ status: 'needs-you', surface: 'S1', screen: 'peek' });
  assert.equal(p && p.source, 'menu', 'the completed read answers');
  assert.equal(pending.length, 3, 'and a refresh read starts for S1');
  await c.choiceFor({ status: 'needs-you', surface: 'S1', screen: 'peek' });
  assert.equal(pending.length, 3, 'not a second one while the refresh is in flight');
});

test('k254c (d): a single-row read still waits for the live screen read', async () => {
  const DELAY = 300;
  let reads = 0;
  const { r } = setup(1, { readGrid: async () => { reads++; await new Promise((res) => setTimeout(res, DELAY)); return load('a14-permission'); } });
  const t0 = Date.now();
  await get(r, '/cmux/sessions/mac%3Asurface%3A0/thread');
  assert.ok(Date.now() - t0 >= DELAY - 20, `thread answered in ${Date.now() - t0} ms, before the screen read`);
  assert.ok(reads >= 1);
  const c = createChoiceReader({ readGrid: async () => load('a14-permission') });
  assert.equal((await c.choiceFor({ status: 'needs-you', surface: 'S1' })).source, 'menu', 'screen:true reads live on the first call');
});

test('k254c (e): tree and unread run at once', async () => {
  const at = {};
  const { r, lines } = setup(1, {
    loadTree: async () => { at.treeStart = Date.now(); await new Promise((res) => setTimeout(res, 100)); at.treeEnd = Date.now(); return [{ ref: 'workspace:1', title: 'W', tabs: [{ id: 'surface:0', ref: 'surface:0', title: 't', type: 'terminal' }] }]; },
    unreadBySurface: async () => { at.unreadStart = Date.now(); await new Promise((res) => setTimeout(res, 100)); return new Set(); },
  });
  await get(r, '/cmux/sessions');
  assert.ok(at.unreadStart < at.treeEnd, `unread started ${at.unreadStart - at.treeStart} ms after tree, tree took ${at.treeEnd - at.treeStart} ms`);
  assert.match(lines.find((x) => x.startsWith('list-build ')), /^list-build ms=\d+ steps=tree:\d+,private:\d+,unread:\d+,describe:\d+(,[a-z.]+:\d+)* sessions=1 ok$/);
});
