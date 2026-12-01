'use strict';
// hmx k254b — a list build with ~100 panes took seconds: every pane with no process/hook join fell back to
// the cwd join, and each one listed and stat'ed every transcript in its project dir (plus every cswap
// account dir) on its own. A list build now lists each dir once (names + mtimes) and every pane in the
// build filters that one listing by its own start time and excludes. Single-row reads keep the old path.
// Disk, events and clock are injected; paths and ids are examples.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const { transcriptFor } = require('../sessions/join.js');
const { createSessionRoutes } = require('../sessions/routes.js');

const NOW = Date.UTC(2026, 10, 30, 12, 0, 0);
const HOME = '/home/u';
const DIR = `${HOME}/.claude/projects/-w`;
const SWAP_DIR = `${HOME}/.claude-swap-backup/sessions/1-a@example.test/projects/-w`;
const row = (entry) => JSON.stringify({ type: 'user', message: { role: 'user', content: 'hi' }, uuid: 'u1', entrypoint: entry });

// files: { path: { mtime, text } }; counts readdir per dir and stat per path.
function fakeFs(files) {
  const dirs = {};
  const stats = {};
  return {
    dirs, stats,
    async readdir(dir) {
      dirs[dir] = (dirs[dir] || 0) + 1;
      const d = dir.replace(/\/$/, '') + '/';
      const out = new Set();
      for (const n of Object.keys(files)) if (n.startsWith(d)) out.add(n.slice(d.length).split('/')[0]);
      if (!out.size) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return [...out];
    },
    async realpath(p) { return p; },
    async stat(p) { stats[p] = (stats[p] || 0) + 1; return { mtimeMs: files[p] ? files[p].mtime : 0 }; },
    async firstLine() { return null; },
    async head(p, n) { return files[p] ? files[p].text.slice(0, n) : null; },
  };
}

// F transcripts across ~/.claude and one cswap account dir: cli sessions, headless runs, sub-agent threads.
function transcripts() {
  const files = {};
  for (let i = 0; i < 30; i++) files[`${DIR}/s${i}.jsonl`] = { mtime: NOW - 60_000 + i * 1000, text: `${row(i % 3 === 0 ? 'sdk-cli' : 'cli')}\n` };
  for (let i = 0; i < 10; i++) files[`${SWAP_DIR}/w${i}.jsonl`] = { mtime: NOW - 45_500 + i * 1000, text: `${row('cli')}\n` };
  files[`${DIR}/agent-x.jsonl`] = { mtime: NOW, text: `${row('cli')}\n` };
  return files;
}
const F = 41;   // every listed file, agent-* included (it is listed but never a candidate)

// K panes in one cwd, each with its own start time and D299 excludes.
const K = 12;
const sinceOf = (i) => NOW - 60_000 + (i % 4) * 9_000;
const excludesOf = (i) => (i % 3 === 0 ? new Set(['s29', 'w9']) : i % 3 === 1 ? new Set(['s28']) : undefined);
const paneDeps = (f, i, shared) => {
  const d = { now: () => NOW, home: HOME, fs: f, readEvents: async () => ({ events: [], more: false }),
    cwdFor: async () => '/w', startedAt: async () => sinceOf(i) };
  if (shared) Object.assign(d, shared);
  const x = excludesOf(i);
  return x ? { ...d, excludeSessionIds: x } : d;
};

test('k254b: one list build lists each project dir once and stats each transcript once, not once per pane', async () => {
  // What each pane joins with today's per-pane listing (no build memo).
  const want = [];
  for (let i = 0; i < K; i++) want.push(await transcriptFor(`surface:${i}`, paneDeps(fakeFs(transcripts()), i)));
  assert.ok(want.every(Boolean), 'every pane finds a transcript');
  assert.ok(new Set(want.map((j) => j.sessionId)).size > 1, 'excludes and start times change the pick');

  const f = fakeFs(transcripts());
  const build = { dirListing: new Map() };
  const got = await Promise.all(Array.from({ length: K }, (_, i) => transcriptFor(`surface:${i}`, paneDeps(f, i, build))));
  assert.deepStrictEqual(got, want, 'the join per pane is unchanged');
  for (const [dir, n] of Object.entries(f.dirs)) assert.ok(n <= 1, `${dir} listed ${n} times in one build`);
  const statted = Object.values(f.stats).reduce((a, b) => a + b, 0);
  assert.ok(statted <= F, `stats in one build: ${statted} (K×F would be ${K * F})`);
});

test('k254b: the codex walk lists each day dir once and stats each rollout once per build', async () => {
  const CX = `${HOME}/.codex/sessions/2026/11/30`;
  const files = {};
  for (let i = 0; i < 40; i++) files[`${CX}/rollout-2026-11-30T10-00-${String(i).padStart(2, '0')}-x.jsonl`] = { mtime: NOW - 5_000, text: '' };
  const meta = JSON.stringify({ type: 'session_meta', payload: { cwd: '/elsewhere', id: 'r' } });
  const want = [];
  for (let i = 0; i < K; i++) { const g = fakeFs(files); g.firstLine = async () => meta; want.push(await transcriptFor(`surface:${i}`, paneDeps(g, i))); }
  const f = fakeFs(files);
  f.firstLine = async () => meta;
  const build = { dirListing: new Map() };
  const got = await Promise.all(Array.from({ length: K }, (_, i) => transcriptFor(`surface:${i}`, paneDeps(f, i, build))));
  assert.deepStrictEqual(got, want);
  for (const [dir, n] of Object.entries(f.dirs)) assert.ok(n <= 1, `${dir} listed ${n} times in one build`);
  for (const [p, n] of Object.entries(f.stats)) assert.ok(n <= 1, `${p} stat'ed ${n} times in one build`);
});

test('k254b: a read with no build memo keeps listing on its own (no cross-read cache)', async () => {
  const f = fakeFs(transcripts());
  await transcriptFor('surface:1', paneDeps(f, 1));
  await transcriptFor('surface:1', paneDeps(f, 1));
  assert.equal(f.dirs[DIR], 2);
});

test('k254b: a routes list build lists the shared project dir once for every pane in it', async () => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'k254b-')));
  const dir = path.join(home, '.claude', 'projects', '-w');
  fs.mkdirSync(dir, { recursive: true });
  const t = Math.floor(Date.now() / 1000) - 600;
  for (let i = 0; i < 20; i++) {
    const p = path.join(dir, `s${i}.jsonl`);
    fs.writeFileSync(p, `${row('cli')}\n`);
    fs.utimesSync(p, t + i, t + i);
  }
  const tabs = Array.from({ length: 8 }, (_, i) => ({ id: `surface:${i}`, ref: `surface:${i}`, title: 't', type: 'terminal' }));
  const events = tabs.map((tab) => ({ ts: Date.now() - 1000, event: 'Notification', surfaceId: tab.id, cwd: '/w' }));
  const r = createSessionRoutes({ machineId: 'mac', backend: 'cmux', home, listSnapshotMs: 0, log: () => {},
    loadTree: async () => [{ ref: 'workspace:1', title: 'W', tabs }],
    procSnapshot: async () => ({ table: [], sessions: [] }),
    readEvents: async () => ({ events, more: false }) });
  const get = () => new Promise((resolve) => {
    r.handle({ method: 'GET', headers: {} }, { writeHead() {}, end: (b) => resolve(JSON.parse(b)) }, new URL('http://x/cmux/sessions'));
  });
  const realReaddir = fsp.readdir;
  const realStat = fsp.stat;
  const dirs = {};
  const stats = {};
  fsp.readdir = (p, ...a) => { dirs[p] = (dirs[p] || 0) + 1; return realReaddir(p, ...a); };
  fsp.stat = (p, ...a) => { stats[p] = (stats[p] || 0) + 1; return realStat(p, ...a); };
  let body;
  try { body = await get(); } finally { fsp.readdir = realReaddir; fsp.stat = realStat; }
  assert.equal(body.sessions.length, 8);
  assert.equal(dirs[dir], 1, `project dir listed ${dirs[dir]} times in one build`);
  const newest = path.join(dir, 's19.jsonl');
  for (let i = 0; i < 19; i++) {
    const p = path.join(dir, `s${i}.jsonl`);
    assert.ok((stats[p] || 0) <= 1, `${p} stat'ed ${stats[p]} times in one build`);
  }
  assert.ok(stats[newest] >= 1);
});
