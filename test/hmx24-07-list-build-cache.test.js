'use strict';
// HMX24-07 — the Bridge list build was too expensive on a Mac with many claude panes over a few large
// transcripts (~17 builds/min, median 884 ms, RSS growing). A build now reuses each unchanged
// transcript's parsed tail and usage (path + mtime + size), shares realpaths/mtimes once per build, drops
// state of closed panes, and concurrent/fresh list asks share one build. Output must stay byte-identical.
// Example values only; transcripts are real files in a temp home.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const { makeFixture, getList, rowsOf } = require('./helpers/hmx24-list-fixture.js');
const { createRowCache } = require('../sessions/rowcache.js');
const { LIMITS } = require('../config/limits.js');

const steps = (line) => Object.fromEntries(/steps=(\S+)/.exec(line)[1].split(',').map((kv) => kv.split(':')));
const SMALL = { panes: 12, transcripts: 4, bytes: 300 * 1024, eventPanes: 9 };

test('HMX24-07: a cached build answers byte-identical to an uncached one, first and second call', async () => {
  const fx = makeFixture(SMALL);
  try {
    const off = fx.routes({ rowCacheMax: 0 });
    const on = fx.routes();
    const a1 = JSON.stringify(rowsOf(await getList(off)));
    const b1 = JSON.stringify(rowsOf(await getList(on)));
    const b2 = JSON.stringify(rowsOf(await getList(on)));
    const a2 = JSON.stringify(rowsOf(await getList(off)));
    assert.ok(JSON.parse(a1).sessions.filter((s) => s.preview).length >= 9, 'fixture rows carry a status tail');
    assert.equal(b1, a1);
    assert.equal(b2, a2);
    assert.equal(b2, b1);
  } finally { fx.cleanup(); }
});

test('HMX24-07: an unchanged transcript is not read again; a changed one (mtime/size) is', async () => {
  const fx = makeFixture(SMALL);
  try {
    const lines = [];
    const on = fx.routes({ log: (l) => lines.push(l) });
    await getList(on);
    await getList(on);
    assert.ok(steps(lines[0])['rows.thread'] !== undefined && steps(lines[0])['rows.usage'] !== undefined, lines[0]);
    assert.equal(steps(lines[1])['rows.thread'], undefined, `second build re-read a tail: ${lines[1]}`);
    assert.equal(steps(lines[1])['rows.usage'], undefined, lines[1]);
    // Append a turn to one transcript: its rows are read again and match an uncached build.
    const row = JSON.stringify({ type: 'assistant', uuid: 'a-new', timestamp: new Date(1_700_000_900_000).toISOString(), sessionId: 'sess0',
      message: { role: 'assistant', model: 'claude-example-2', content: [{ type: 'text', text: 'a brand new answer' }], usage: { input_tokens: 7, output_tokens: 1 } } });
    fs.appendFileSync(fx.files[0], row + '\n');
    const b3 = await getList(on);
    assert.ok(steps(lines[2])['rows.thread'] !== undefined, lines[2]);
    assert.equal(JSON.stringify(rowsOf(b3)), JSON.stringify(rowsOf(await getList(fx.routes({ rowCacheMax: 0 })))));
    assert.ok(b3.body.sessions.some((s) => s.model === 'claude-example-2' && /brand new/.test(s.preview)), 'the new turn shows');
  } finally { fx.cleanup(); }
});

test('HMX24-07: a failed read is unknown, never a cached (stale) row, and is read again once readable', async () => {
  const fx = makeFixture(SMALL);
  try {
    const on = fx.routes();
    const off = fx.routes({ rowCacheMax: 0 });
    await getList(on);   // warm the cache with every transcript
    fs.chmodSync(fx.files[0], 0o000);
    const failed = JSON.stringify(rowsOf(await getList(on)));
    assert.equal(failed, JSON.stringify(rowsOf(await getList(off))), 'an unreadable transcript answers as without a cache');
    assert.ok(JSON.parse(failed).sessions.some((s) => s.surface === 'surface:0' && s.preview === ''), 'no cached tail served for it');
    fs.chmodSync(fx.files[0], 0o644);
    const back = JSON.stringify(rowsOf(await getList(on)));
    assert.equal(back, JSON.stringify(rowsOf(await getList(off))));
    assert.ok(JSON.parse(back).sessions.some((s) => s.surface === 'surface:0' && s.preview !== ''));
  } finally { try { fs.chmodSync(fx.files[0], 0o644); } catch (_) { /* gone */ } fx.cleanup(); }
});

test('HMX24-07 single-flight: concurrent asks share one build; an ask inside freshMs answers the last build', async () => {
  const fx = makeFixture({ panes: 3, transcripts: 1, bytes: 10 * 1024, eventPanes: 2 });
  try {
    let trees = 0;
    const base = fx.routes();
    void base;
    const count = (extra) => {
      const r = fx.routes(extra);
      return r;
    };
    // Concurrent: every GET builds (listSnapshotMs 0) yet five at once share the one in flight.
    let r = count({ loadTree: async () => { trees++; await new Promise((res) => setTimeout(res, 50)); return [{ ref: 'workspace:1', title: 'W', tabs: [{ id: 'surface:0', ref: 'surface:0', title: 't', type: 'terminal' }] }]; } });
    const all = await Promise.all(Array.from({ length: 5 }, () => getList(r)));
    assert.equal(trees, 1, 'one build for five concurrent asks');
    assert.ok(all.every((x) => x.code === 200));
    // Freshness: the snapshot loop default (config listBuild.freshMs); asks right after a build reuse it.
    trees = 0;
    r = count({ listSnapshotMs: undefined, loadTree: async () => { trees++; return [{ ref: 'workspace:1', title: 'W', tabs: [] }]; } });
    await getList(r);
    for (let i = 0; i < 4; i++) await getList(r);
    assert.equal(trees, 1, 'asks inside freshMs answer the last build');
  } finally { fx.cleanup(); }
});

test('HMX24-07 memory: closed panes and gone transcripts leave the kept maps', async () => {
  const fx = makeFixture({ panes: 40, transcripts: 10, bytes: 64 * 1024, eventPanes: 30 });
  try {
    const r = fx.routes();
    await getList(r);
    const big = r.cacheSizes();
    assert.ok(big.kindMemo >= 30 && big.rowCache >= 30, JSON.stringify(big));
    fx.setPanes(2);
    await getList(r);
    const small = r.cacheSizes();
    assert.ok(small.kindMemo <= 2, `kindMemo kept closed panes: ${JSON.stringify(small)}`);
    assert.ok(small.rowCache <= 4, `rowCache kept gone transcripts: ${JSON.stringify(small)}`);
  } finally { fx.cleanup(); }
});

test('HMX24-07 rowcache: (mtime, size) validates, LRU bound, null never stored, max 0 = off', () => {
  const c = createRowCache({ max: 2 });
  const st = { mtimeMs: 1, size: 10 };
  c.set('a', '/p/a', st, { v: 1 });
  assert.deepEqual(c.get('a', st), { v: 1 });
  assert.equal(c.get('a', { mtimeMs: 2, size: 10 }), undefined, 'mtime changed');
  c.set('a', '/p/a', st, { v: 1 });
  assert.equal(c.get('a', { mtimeMs: 1, size: 11 }), undefined, 'size changed');
  c.set('n', '/p/n', st, null);
  assert.equal(c.size, 0, 'a failed read (null) is not stored');
  c.set('a', '/p/a', st, 1); c.set('b', '/p/b', st, 2); c.get('a', st); c.set('c', '/p/c', st, 3);
  assert.equal(c.size, 2);
  assert.equal(c.get('b', st), undefined, 'least recently used left first');
  c.retain(new Set(['c']));
  assert.equal(c.size, 1);
  const off = createRowCache({ max: 0 });
  off.set('a', '/p/a', st, 1);
  assert.equal(off.get('a', st), undefined);
  assert.equal(LIMITS.listBuild.freshMs, 10000);   // HMX216
  assert.equal(LIMITS.listBuild.rowCacheMax, 256);
});
