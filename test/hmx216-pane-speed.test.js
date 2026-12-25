'use strict';
// HMX-216 pane-speed: a close or a move answers as soon as cmux has done it. Before, every one of them
// waited on a fresh tree (tree + list-status per workspace + list-notifications) and a fresh layout
// before answering — ~1 s on Sean's Mac on top of the cmux command itself, and close-pane closed its
// tabs one spawn after another. The new state reaches the screen through the streams instead: the sessions
// list was already invalidated on 'finish', and now every open layout stream is woken then too, so an
// idle stream (10 s between reads) pushes the new geometry at once.
//
// A REAL bridge.js child (ephemeral port, private HOME) with a fake cmux whose list-status is SLOW
// (SLOW_MS) and whose close-surface takes CLOSE_MS: an answer that still waits on a tree, or closes tabs
// serially, is over the bound. Offline: synthetic ids, no real cmux, no network.
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const { bootBridge } = require('./helpers/bridge-child');

const SLOW_MS = 1500;    // list-status: what a fresh tree payload costs here
const CLOSE_MS = 300;    // one close-surface
const BOUND_MS = 1200;   // an answer that no longer waits on a tree, with the tabs closed in parallel

const WS = 'ccccccc1-1111-4111-8111-111111111111';
const P1 = 'ccccccc1-2222-4222-8222-222222222221';   // tabs A, B (active), C
const P2 = 'ccccccc1-2222-4222-8222-222222222222';   // tab D
const P3 = 'ccccccc1-2222-4222-8222-222222222223';   // tab E
const P4 = 'ccccccc1-2222-4222-8222-222222222224';   // tab F
const A = 'ccccccc1-3333-4333-8333-333333333331';
const B = 'ccccccc1-3333-4333-8333-333333333332';
const C = 'ccccccc1-3333-4333-8333-333333333333';
const D = 'ccccccc1-3333-4333-8333-333333333334';
const E = 'ccccccc1-3333-4333-8333-333333333335';
const F = 'ccccccc1-3333-4333-8333-333333333336';
const WS2 = 'ddddddd1-1111-4111-8111-111111111111';
const Q1 = 'ddddddd1-2222-4222-8222-222222222221';
const G = 'ddddddd1-3333-4333-8333-333333333331';

const sf = (id, ref, sel) => ({ id, ref, title: ref, type: 'terminal', selected: sel, selected_in_pane: sel });
const pane = (id, ref, index, sel, sfs) => ({ id, ref, index, focused: index === 0, selected_surface_id: sel, surfaces: sfs });
const TREE = () => ({ windows: [{ id: 'ffffffff-1111-4111-8111-111111111111', ref: 'window:1', workspaces: [
  { id: WS, ref: 'workspace:1', title: 'acme', selected: true, panes: [
    pane(P1, 'pane:1', 0, B, [sf(A, 'surface:1', false), sf(B, 'surface:2', true), sf(C, 'surface:3', false)]),
    pane(P2, 'pane:2', 1, D, [sf(D, 'surface:4', true)]),
    pane(P3, 'pane:3', 2, E, [sf(E, 'surface:5', true)]),
    pane(P4, 'pane:4', 3, F, [sf(F, 'surface:6', true)]),
  ] },
  { id: WS2, ref: 'workspace:2', title: 'solo', panes: [pane(Q1, 'pane:5', 0, G, [sf(G, 'surface:7', true)])] },
] }] });

// Every mutating call is logged with its start and end time; close-surface / close-workspace edit the
// tree on disk so the reads after them (tree, rpc pane.list) see the change.
const FAKE_CMUX = '#!' + process.execPath + '\n' + String.raw`
'use strict';
const fs = require('fs');
const args = process.argv.slice(2);
const op = args[0] || '';
const flag = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : null; };
const TREE_FILE = process.env.FAKE_CMUX_TREE;
const read = () => JSON.parse(fs.readFileSync(TREE_FILE, 'utf8'));
const start = Date.now();
const done = (out) => {
  if (!['tree', 'rpc', 'list-status', 'list-notifications', '--version', 'ping', 'version', 'capabilities'].includes(op))
    fs.appendFileSync(process.env.FAKE_CMUX_LOG, JSON.stringify({ args, start, end: Date.now() }) + '\n');
  process.stdout.write(out, () => process.exit(0));
};
const later = (ms, fn) => setTimeout(fn, ms);
if (op === 'tree') return done(fs.readFileSync(TREE_FILE, 'utf8'));
if (op === 'list-status') return later(Number(process.env.FAKE_SLOW_MS), () => done(''));
if (op === 'list-notifications') return done('[]');
if (op === 'rpc' && args[1] === 'pane.list') {
  const want = Object.values(JSON.parse(args[2] || '{}'));
  let ws = null;
  for (const w of read().windows) for (const x of w.workspaces) if (want.includes(x.id) || want.includes(x.ref)) ws = x;
  const panes = ((ws && ws.panes) || []).map((p, i) => ({
    ref: p.ref, id: p.id, index: i, focused: i === 0, columns: 80, rows: 40,
    selected_surface_id: p.selected_surface_id, surface_ids: p.surfaces.map((s) => s.id), surface_refs: p.surfaces.map((s) => s.ref),
    pixel_frame: { x: i * 100, y: 0, width: 100, height: 100 },
  }));
  return done(JSON.stringify({ container_frame: { width: panes.length * 100, height: 100 }, panes }));
}
if (op === 'rpc') return done('{}');
if (op === 'close-surface') return later(Number(process.env.FAKE_CLOSE_MS), () => {
  const t = read(), id = flag('--surface');
  for (const w of t.windows) for (const x of w.workspaces) {
    for (const p of x.panes) p.surfaces = p.surfaces.filter((s) => s.id !== id);
    x.panes = x.panes.filter((p) => p.surfaces.length);
  }
  fs.writeFileSync(TREE_FILE, JSON.stringify(t));
  done('OK\n');
});
if (op === 'close-workspace') {
  const t = read(), id = flag('--workspace');
  for (const w of t.windows) w.workspaces = w.workspaces.filter((x) => x.id !== id);
  fs.writeFileSync(TREE_FILE, JSON.stringify(t));
  return done('OK\n');
}
done('OK\n');
`;

let bridge, dir, log, treeFile;
before(async () => {
  dir = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), 'hmx216-pane-speed-')));
  const bin = path.join(dir, 'fake-cmux');
  fs.writeFileSync(bin, FAKE_CMUX, { mode: 0o755 });
  treeFile = path.join(dir, 'tree.json');
  fs.writeFileSync(path.join(dir, 'procs.json'), JSON.stringify({ ps: '', tmuxSockets: [] }));
  log = path.join(dir, 'cmux.log');
  fs.writeFileSync(treeFile, JSON.stringify(TREE()));
  bridge = await bootBridge({ cwd: dir, env: {
    CMUX_BIN: bin, FAKE_CMUX_TREE: treeFile, FAKE_CMUX_LOG: log,
    FAKE_SLOW_MS: String(SLOW_MS), FAKE_CLOSE_MS: String(CLOSE_MS),
    HYPERMUX_PRIVATE_FILE: path.join(dir, 'cfg', 'private-surfaces.json'),
    P41_PROCS_FIXTURE: path.join(dir, 'procs.json'), NODE_ENV: 'test', COMPLETIONS_ENABLED: '0',
  } });
});
after(async () => { if (bridge) await bridge.stop(); if (dir) await fsp.rm(dir, { recursive: true, force: true }); });
beforeEach(() => { fs.writeFileSync(log, ''); fs.writeFileSync(treeFile, JSON.stringify(TREE())); });

const calls = () => fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
async function post(route, body) {
  const t0 = Date.now();
  const r = await fetch(bridge.base + route, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const t = await r.text(); let json = null; try { json = JSON.parse(t); } catch (_) {}
  return { status: r.status, json, ms: Date.now() - t0 };
}

test('close-pane: the tabs close in parallel and the answer does not wait on a fresh tree', async () => {
  const r = await post('/cmux/close-pane', { workspace: WS, pane: P1 });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.ok, true);
  assert.deepEqual([...r.json.closed].sort(), [A, B, C].sort());
  assert.ok(!('workspaces' in r.json), 'no tree in the answer: the streams carry it');
  assert.ok(r.ms < BOUND_MS, 'answered in ' + r.ms + ' ms');
  const closes = calls().filter((c) => c.args[0] === 'close-surface');
  assert.equal(closes.length, 3);
  for (const c of closes) assert.ok(c.args.includes('--force') && c.args.includes('--workspace'), JSON.stringify(c.args));
  // parallel: every close started before the first one ended
  assert.ok(Math.max(...closes.map((c) => c.start)) < Math.min(...closes.map((c) => c.end)), JSON.stringify(closes));
});

test('close-pane: an unknown pane is still 404 no_such_pane (the refusal path: p41-d40-move-pane k171)', async () => {
  const r = await post('/cmux/close-pane', { workspace: WS, pane: 'ccccccc1-2222-4222-8222-999999999999' });
  assert.equal(r.status, 404);
  assert.equal(r.json.error, 'no_such_pane');
});

test('close-pane on the last pane closes the workspace and answers at once', async () => {
  const r = await post('/cmux/close-pane', { workspace: WS2, pane: Q1 });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.closedWorkspace, WS2);
  assert.equal(r.json.layout, null);
  assert.ok(!('workspaces' in r.json));
  assert.ok(r.ms < BOUND_MS, 'answered in ' + r.ms + ' ms');
});

test('close-tab and close-workspace answer without a fresh tree', async () => {
  let r = await post('/cmux/close-tab', { surface: D });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.closed, D);
  assert.ok(!('workspaces' in r.json));
  assert.ok(r.ms < BOUND_MS, 'close-tab answered in ' + r.ms + ' ms');
  r = await post('/cmux/close-workspace', { workspace: WS2 });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.ok(!('workspaces' in r.json));
  assert.ok(r.ms < BOUND_MS, 'close-workspace answered in ' + r.ms + ' ms');
});

test('move-pane and drop-surface answer once cmux has moved, without a fresh tree or layout', async () => {
  let r = await post('/cmux/move-pane', { workspace: WS, pane: P1, target: P2, edge: 'left' });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.deepEqual(r.json.moved, [A, C, B]);
  assert.ok(!('workspaces' in r.json) && !('layout' in r.json));
  assert.ok(r.ms < BOUND_MS, 'move-pane answered in ' + r.ms + ' ms');
  r = await post('/cmux/drop-surface', { workspace: WS, surface: E, pane: P2, edge: 'right' });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.ok, true);
  assert.ok(!('workspaces' in r.json) && !('layout' in r.json));
  assert.ok(r.ms < BOUND_MS, 'drop-surface answered in ' + r.ms + ' ms');
});

// The layout stream reads every 700 ms while the geometry moves and every 10 s once it sat still for 4
// reads. A write must not wait for that 10 s read: it wakes the stream when it has answered.
test('a pane write wakes an idle layout stream: the new geometry is pushed at once', async () => {
  const ctl = new AbortController();
  const res = await fetch(bridge.base + '/cmux/layout-stream?workspace=' + WS, { signal: ctl.signal });
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  const frames = [];
  const pump = (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return;
        buf += dec.decode(value, { stream: true });
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const ev = buf.slice(0, i); buf = buf.slice(i + 2);
          const d = ev.split('\n').find((l) => l.startsWith('data: '));
          if (d) frames.push({ at: Date.now(), f: JSON.parse(d.slice(6)) });
        }
      }
    } catch (_) { /* aborted */ }
  })();
  try {
    const t0 = Date.now();
    while (!frames.length && Date.now() - t0 < 3000) await new Promise((r) => setTimeout(r, 50));
    assert.equal(frames.length, 1, 'first frame');
    assert.equal(frames[0].f.panes.length, 4);
    await new Promise((r) => setTimeout(r, 4200));   // 5 unchanged reads: the stream is idle (next read in 10 s)
    assert.equal(frames.length, 1, 'no change, no frame');
    const t1 = Date.now();
    const r = await post('/cmux/close-pane', { workspace: WS, pane: P4 });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    while (frames.length < 2 && Date.now() - t1 < 2500) await new Promise((r2) => setTimeout(r2, 25));
    assert.equal(frames.length, 2, 'the close was pushed by the stream within 2.5 s, not on the 10 s idle read');
    assert.equal(frames[1].f.panes.length, 3);
    assert.ok(!frames[1].f.panes.some((p) => p.id === P4));
  } finally {
    ctl.abort();
    await pump;
  }
});
