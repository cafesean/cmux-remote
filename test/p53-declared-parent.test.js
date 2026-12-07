'use strict';
// p53 S1 (HMXO-001): a task file's `parent:` goes out on the session row as read; a holder resolved through its
// line file also gets that file's `parent:` plus `line`. spawnedBy/continues/lead/lane unchanged. Example names only.
const test = require('node:test');
const { after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createTasks, LIMITS } = require('../lib/tasks.js');
const { createSessionRoutes } = require('../sessions/routes.js');

const dirs = [];
const mkdir = () => { const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'p53-'))); dirs.push(d); return d; };
after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });
const write = (dir, name, fm) => fs.writeFileSync(path.join(dir, `${name}.md`), `---\n${fm}\n---\nbody\n`);

function fixture() {
  const dir = mkdir();
  write(dir, 'worker-1', 'status: open\nfrom: chief-1\nparent: lead-a\nlane: team/w1');
  write(dir, 'worker-2', 'from: chief-1');                                          // no parent entry
  write(dir, 'lead-a', 'line: lead-a\nparent: chief\nlane: team/lead\nfrom: chief-1');   // line file with parent
  write(dir, 'lead-b', 'line: lead-b\nparent: chief');                              // line file: parent only
  write(dir, 'worker-bad-1', `parent: ../etc`);
  write(dir, 'worker-bad-2', 'parent: Lead-A');
  write(dir, 'worker-bad-3', `parent: ${'a'.repeat(LIMITS.nameMax + 1)}`);
  write(dir, 'worker-self-1', 'parent: worker-self-1\nlead: lead-a');
  write(dir, 'lead-c', 'line: lead-c\nparent: lead-c-3\nlane: team/lead');          // parent names one holder
  return dir;
}

test('own-file parent; line-file parent on a holder; invalid and self parent ignored', async () => {
  const t = createTasks({ dir: fixture() });
  const m = await t.lineage(['worker-1', 'worker-2', 'lead-a', 'lead-a-7', 'lead-b-2', 'worker-bad-1', 'worker-bad-2',
    'worker-bad-3', 'worker-self-1', 'lead-c-3', 'lead-c-4']);
  assert.deepEqual(Object.fromEntries(m), {
    'worker-1': { spawnedBy: 'chief-1', lane: 'team/w1', parent: 'lead-a' },
    'worker-2': { spawnedBy: 'chief-1' },
    'lead-a': { lane: 'team/lead', parent: 'chief' },                        // line file under its own name
    'lead-a-7': { lane: 'team/lead', parent: 'chief', viaLine: true },       // holder: the line's parent
    'lead-b-2': { parent: 'chief', viaLine: true },                          // parent alone resolves a holder
    'worker-bad-1': {},
    'worker-bad-2': {},
    'worker-bad-3': {},
    'worker-self-1': { lead: 'lead-a' },
    'lead-c-3': { lane: 'team/lead', viaLine: true },                        // never the holder's own name
    'lead-c-4': { lane: 'team/lead', parent: 'lead-c-3', viaLine: true },
  });
});

function routes(lineage, tabs) {
  const r = createSessionRoutes({
    machineId: 'mac-a', backend: 'cmux', home: mkdir(), listSnapshotMs: 0, lineage,
    loadTree: async () => [{ ref: 'workspace:1', title: 'W', tabs: tabs.map((t, i) => ({ id: `surface:${i + 1}`, ref: `surface:${i + 1}`, title: t, type: 'terminal' })) }],
    procSnapshot: async () => ({ table: [], sessions: [] }),
  });
  return () => new Promise((resolve) => {
    r.handle({ method: 'GET', headers: {} }, { writeHead() {}, end: (b) => resolve(JSON.parse(b)) }, new URL('http://x/cmux/sessions'));
  });
}
const pick = (s) => Object.fromEntries(['taskName', 'spawnedBy', 'continues', 'lead', 'lane', 'parent', 'line']
  .filter((k) => k in s).map((k) => [k, s[k]]));

test('route: rows carry parent; line-resolved rows carry parent + line and no taskName', async () => {
  const dir = fixture();
  write(dir, 'lead-d', 'line: lead-d');                                             // line file, no fields
  const tabs = ['worker-1', 'worker-2', 'lead-a-7', 'lead-b-2', 'lead-d-5', 'worker-self-1', 'worker-bad-2', 'other-9'];
  const body = await routes(createTasks({ dir }).lineage, tabs)();
  const by = Object.fromEntries(body.sessions.map((s) => [s.title, pick(s)]));
  assert.deepEqual(by, {
    'worker-1': { taskName: 'worker-1', spawnedBy: 'chief-1', lane: 'team/w1', parent: 'lead-a' },
    'worker-2': { taskName: 'worker-2', spawnedBy: 'chief-1' },
    'lead-a-7': { lane: 'team/lead', parent: 'chief', line: 'lead-a' },
    'lead-b-2': { parent: 'chief', line: 'lead-b' },
    'lead-d-5': { line: 'lead-d' },
    'worker-self-1': { taskName: 'worker-self-1', lead: 'lead-a' },
    'worker-bad-2': { taskName: 'worker-bad-2' },
    'other-9': {},
  });
  assert.ok(body.sessions.every((s) => !('viaLine' in s)), 'viaLine stays internal');
});
