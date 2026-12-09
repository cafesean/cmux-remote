'use strict';
// HMX216 r3: the list build's choice peek skips the screen read for a row that did not change, and git branch
// reads are single-flight per cwd.
const test = require('node:test');
const assert = require('node:assert/strict');
const choice = require('../sessions/choice');
const { createGitInfo } = require('../sessions/statusline');
const LIMITS = require('../config/limits').LIMITS.choice;
const tick = () => new Promise((r) => setTimeout(r, 0));

test('menuPeek: unchanged stamp reuses the last read until choicePeekUnchangedMs; a new stamp reads at once', async () => {
  assert.equal(LIMITS.choicePeekUnchangedMs, 60000);
  let t = 1000000; let reads = 0;
  const r = choice.createChoiceReader({ now: () => t, readGrid: async () => { reads++; return null; } });
  const peek = (stamp) => r.choiceFor({ status: 'your-turn', lastMsgs: [], surface: 'S1', screen: 'peek', stamp });
  await peek('a'); await tick(); assert.equal(reads, 1);
  for (let i = 0; i < 5; i++) { t += 10000; await peek('a'); await tick(); }
  assert.equal(reads, 1, 'six builds in 50 s, row unchanged: one read');
  await peek('b'); await tick(); assert.equal(reads, 2, 'a new event/message: read at once');
  t += LIMITS.choicePeekUnchangedMs; await peek('b'); await tick(); assert.equal(reads, 3, 'older than the window: re-read');
  await peek(null); await tick(); assert.equal(reads, 4, 'no stamp: old behaviour, a read per peek');
});

test('gitInfo: concurrent asks for one cwd share one git read', async () => {
  let runs = 0;
  const gitInfo = createGitInfo({ git: async (args) => { runs++; await tick(); return args.includes('--abbrev-ref') ? 'main' : '/r/repo'; } });
  const out = await Promise.all(Array.from({ length: 35 }, () => gitInfo('/r/repo')));
  assert.equal(runs, 2, 'branch + toplevel once for 35 rows');
  for (const v of out) assert.deepEqual(v, { branch: 'main', repo: 'repo' });
  await gitInfo('/r/repo'); assert.equal(runs, 2, 'cached');
});
