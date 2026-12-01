'use strict';
// hmx k235 — a headless `claude -p` run started inside a pane inherits CMUX_SURFACE_ID, so its hook
// events name the pane. Its transcript (rows "entrypoint":"sdk-cli") must never become the pane's thread.
// Disk, events and clock are injected; paths and names are examples.
const test = require('node:test');
const assert = require('node:assert');
const { transcriptFor } = require('../sessions/join.js');

const NOW = Date.UTC(2026, 10, 30, 12, 0, 0);
const HOME = '/home/u';
const SURFACE = '7C1A0E52-1111-2222-3333-444455556666';
const DIR = `${HOME}/.claude/projects/-w`;
const CLI = `${DIR}/main.jsonl`;
const SDK = `${DIR}/side.jsonl`;

const row = (entry, extra) => JSON.stringify({ type: 'user', message: { role: 'user', content: extra || 'hi' }, uuid: 'u1', ...(entry ? { entrypoint: entry } : {}) });
const ev = (o) => ({ ts: NOW - 60_000, cwd: '/w', event: 'UserPromptSubmit', surfaceId: SURFACE, ...o });

// files: { path: { mtime, head } }; counts head reads per path.
function fakeFs(files) {
  const reads = {};
  return {
    reads,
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
    async head(p, n) { reads[p] = (reads[p] || 0) + 1; return files[p] ? files[p].head.slice(0, n) : null; },
  };
}
const deps = (fs, evs, o) => ({ now: () => NOW, home: HOME, fs, readEvents: async () => ({ events: evs, more: false }), ...o });
// The pane's own claude (process sessions file) + the headless run's newer hook event for the same surface.
const agentFor = async () => ({ sessionId: 'main', transcriptPath: CLI });
const sideEvent = (ts) => ev({ ts, sessionId: 'side', transcriptPath: SDK });

test('k235 case 1: the newer candidate is sdk-cli -> the thread stays on the cli transcript', async () => {
  const fs = fakeFs({
    [CLI]: { mtime: NOW - 30_000, head: `${row('cli')}\n` },
    [SDK]: { mtime: NOW - 1_000, head: `${row('sdk-cli', 'USER: x\\nASSISTANT: y')}\n` },
  });
  const j = await transcriptFor(SURFACE, deps(fs, [sideEvent(NOW - 1_000)], { agentFor }));
  assert.deepStrictEqual(j, { kind: 'claude', path: CLI, sessionId: 'main', via: 'process' });
});

test('k235 case 2: the sdk-cli transcript keeps growing (newer every poll) -> never flips; its head is read once', async () => {
  const files = {
    [CLI]: { mtime: NOW - 30_000, head: `${row('cli')}\n` },
    // A big headless prompt: the entrypoint comes after ~200 KB of message, past a 64 KB first-line read.
    [SDK]: { mtime: NOW - 1_000, head: `{"type":"queue-operation","operation":"enqueue"}\n${row('sdk-cli', 'x'.repeat(200_000))}\n` },
  };
  const fs = fakeFs(files);
  for (let i = 0; i < 5; i++) {
    files[SDK].mtime = NOW + i * 1000;
    files[SDK].head += `${row('sdk-cli')}\n`;
    const j = await transcriptFor(SURFACE, deps(fs, [sideEvent(NOW + i * 1000)], { agentFor }));
    assert.strictEqual(j.path, CLI, `poll ${i}`);
  }
  // k254: decided on the first poll and never read again; a 200 KB first row takes the 64 KB window, then the 1 MB one.
  assert.strictEqual(fs.reads[SDK], 2);
});

test('k235 a headless run is skipped by the cwd fallback too', async () => {
  const fs = fakeFs({
    [CLI]: { mtime: NOW - 30_000, head: `${row('cli')}\n` },
    [SDK]: { mtime: NOW - 1_000, head: `${row('sdk-cli')}\n` },
  });
  const j = await transcriptFor(SURFACE, deps(fs, [], { cwdFor: async () => '/w', startedAt: async () => NOW - 3_600_000 }));
  assert.deepStrictEqual(j, { kind: 'claude', path: CLI, sessionId: 'main', via: 'cwd' });
});

test('k235 case 3: an absent or unknown entrypoint behaves as today (newest wins)', async () => {
  for (const entry of [null, 'some-future-mode']) {
    const fs = fakeFs({
      [CLI]: { mtime: NOW - 30_000, head: `${row('cli')}\n` },
      [SDK]: { mtime: NOW - 1_000, head: `${row(entry)}\n` },
    });
    const j = await transcriptFor(SURFACE, deps(fs, [sideEvent(NOW - 1_000)], { agentFor }));
    assert.deepStrictEqual(j, { kind: 'claude', path: SDK, sessionId: 'side', via: 'event' }, String(entry));
  }
  // An fs without head (older injected deps) also behaves as today.
  const fs = fakeFs({ [CLI]: { mtime: NOW - 30_000, head: '' }, [SDK]: { mtime: NOW - 1_000, head: `${row('sdk-cli')}\n` } });
  delete fs.head;
  assert.strictEqual((await transcriptFor(SURFACE, deps(fs, [sideEvent(NOW - 1_000)], { agentFor }))).path, SDK);
});
