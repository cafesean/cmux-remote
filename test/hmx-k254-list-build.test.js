'use strict';
// hmx k254 — the sessions list went Offline on a Mac with thousands of headless `claude -p` transcripts in
// one project dir: the cwd join head-read every one of them (1 MB each) on every list build, because the
// entrypoint cache (2000) was smaller than the dir and evicted every entry each pass. A join now reads a
// small head window first, newest candidates first, at most CWD_HEAD_READS_MAX uncached heads per resolve,
// and every list build logs one timing line. Disk, events and clock are injected; paths are examples.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { transcriptFor, LIMITS: JOIN } = require('../sessions/join.js');
const { createSessionRoutes } = require('../sessions/routes.js');

const NOW = Date.UTC(2026, 10, 30, 12, 0, 0);
const HOME = '/home/u';
const DIR = `${HOME}/.claude/projects/-w`;
const BIG = 2 * 1024 * 1024;   // a 2 MB transcript: the head windows must stay far below it
const row = (entry) => JSON.stringify({ type: 'user', message: { role: 'user', content: 'hi' }, uuid: 'u1', entrypoint: entry });

// files: { path: { mtime, text } }; counts head reads and bytes handed out per path.
function fakeFs(files) {
  const reads = {};
  const bytes = {};
  return {
    reads, bytes,
    async readdir(dir) {
      const d = dir.replace(/\/$/, '') + '/';
      const out = new Set();
      for (const n of Object.keys(files)) if (n.startsWith(d)) out.add(n.slice(d.length).split('/')[0]);
      if (!out.size) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return [...out];
    },
    async realpath(p) { return p; },
    async stat(p) { return { mtimeMs: files[p] ? files[p].mtime : 0 }; },
    async firstLine() { return null; },
    async head(p, n) {
      reads[p] = (reads[p] || 0) + 1;
      const s = files[p] ? files[p].text.slice(0, n) : null;
      bytes[p] = (bytes[p] || 0) + (s ? s.length : 0);
      return s;
    },
  };
}
const sum = (o) => Object.values(o).reduce((a, b) => a + b, 0);
const deps = (f) => ({ now: () => NOW, home: HOME, fs: f, readEvents: async () => ({ events: [], more: false }),
  cwdFor: async () => '/w', startedAt: async () => 0 });

// 2500 headless runs (more than the old 2000-entry cache), a few of them 2 MB, plus the pane's own older cli transcript.
function manyHeadless() {
  const files = {};
  const pad = 'x'.repeat(BIG);
  for (let i = 0; i < 2500; i++) {
    const big = i % 500 === 0;
    files[`${DIR}/h${i}.jsonl`] = { mtime: NOW - 10_000 + i, text: `${row('sdk-cli')}\n${big ? pad : ''}` };
  }
  files[`${DIR}/main.jsonl`] = { mtime: NOW - 20_000, text: `${row('cli')}\n${'y'.repeat(BIG)}` };
  return files;
}

test('k254: a cwd join over 2500 headless transcripts reads a bounded head per file and caps uncached reads per resolve', async () => {
  const f = fakeFs(manyHeadless());
  const t0 = Date.now();
  const first = await transcriptFor('surface:1', deps(f));
  assert.equal(first, null, 'the read budget runs out before the pane\'s own (older) transcript is reached');
  assert.ok(Object.keys(f.reads).length <= JOIN.cwdHeadReadsMax, `uncached heads read: ${Object.keys(f.reads).length}`);
  for (const [p, b] of Object.entries(f.bytes)) assert.ok(b <= JOIN.headlessHeadFirst, `${p} read ${b} bytes`);
  // Later resolves finish the scan from the cache and find the pane's transcript.
  let j = null;
  for (let i = 0; i < 2500 / JOIN.cwdHeadReadsMax + 2 && !j; i++) j = await transcriptFor('surface:1', deps(f));
  assert.deepStrictEqual(j, { kind: 'claude', path: `${DIR}/main.jsonl`, sessionId: 'main', via: 'cwd' });
  assert.ok(Date.now() - t0 < 5000, `took ${Date.now() - t0} ms`);
  // Steady state: every head is decided and cached; another resolve reads nothing.
  const before = sum(f.reads);
  const again = await transcriptFor('surface:1', deps(f));
  assert.equal(again.path, `${DIR}/main.jsonl`);
  assert.equal(sum(f.reads), before, 'a resolve with every head cached reads no head again');
  for (const [p, b] of Object.entries(f.bytes)) assert.ok(b <= JOIN.headlessHeadFirst, `${p} read ${b} bytes in total`);
});

test('k254: an entrypoint past the first head window is still found in the full window', async () => {
  const lead = JSON.stringify({ type: 'summary', summary: 'z'.repeat(100 * 1024) });   // a first row longer than the first window
  const f = fakeFs({
    [`${DIR}/main.jsonl`]: { mtime: NOW - 20_000, text: `${row('cli')}\n` },
    [`${DIR}/late.jsonl`]: { mtime: NOW - 1_000, text: `${lead}\n${row('sdk-cli')}\n` },
  });
  const j = await transcriptFor('surface:1', deps(f));
  assert.equal(j.path, `${DIR}/main.jsonl`, 'the newer run is still recognised as headless');
  assert.equal(f.reads[`${DIR}/late.jsonl`], 2, 'first window, then the full window');
});

test('k254: a codex rollout first line is read once, not on every cwd join', async () => {
  const CX = `${HOME}/.codex/sessions/2026/11/30`;
  const files = {};
  for (let i = 0; i < 50; i++) files[`${CX}/rollout-2026-11-30T10-00-${String(i).padStart(2, '0')}-x.jsonl`] = { mtime: NOW - 5_000, text: '' };
  const f = fakeFs(files);
  let lines = 0;
  f.firstLine = async () => { lines++; return JSON.stringify({ type: 'session_meta', payload: { cwd: '/elsewhere', id: 'r' } }); };
  await transcriptFor('surface:1', deps(f));
  const first = lines;
  assert.equal(first, 50);
  await transcriptFor('surface:1', deps(f));
  assert.equal(lines, first, 'the second join reads no first line again');
});

test('k254: every list build logs one timing line', async () => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'k254-')));
  const lines = [];
  const r = createSessionRoutes({
    machineId: 'mac', backend: 'cmux', home, listSnapshotMs: 0, log: (s) => lines.push(s),
    loadTree: async () => [{ ref: 'workspace:1', title: 'W', tabs: [{ id: 'surface:1', ref: 'surface:1', title: 't', type: 'terminal' }] }],
    procSnapshot: async () => ({ table: [], sessions: [] }),
    readEvents: async () => ({ events: [], more: false }),
  });
  const get = () => new Promise((resolve) => {
    r.handle({ method: 'GET', headers: {} }, { writeHead() {}, end: (b) => resolve(JSON.parse(b)) }, new URL('http://x/cmux/sessions'));
  });
  await get();
  await get();
  const build = lines.filter((l) => l.startsWith('list-build '));
  assert.equal(build.length, 2, lines.join('\n'));
  assert.match(build[0], /^list-build ms=\d+ steps=tree:\d+,private:\d+,unread:\d+,describe:\d+(,[a-z.]+:\d+)* sessions=1 ok$/);
});
