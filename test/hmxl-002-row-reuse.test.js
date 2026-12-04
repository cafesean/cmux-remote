'use strict';
// HMXL-002 (HMX-206, p49 A2.2): a list build describes only the rows whose inputs changed. Each row keeps a
// signature over every describe input and its immutable pre-enrichment data; the time-dependent stage and the
// cross-row steps (D299 redo, tmux-orphan fold, lineage) run every build and build fresh objects.
// Example values only; transcripts are real files in a temp home.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const { createSessionRoutes } = require('../sessions/routes.js');
const subagentsMod = require('../sessions/subagents.js');

const mk = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hmxl2-')));
const T0 = 1_700_000_000;
const urow = (n, t) => JSON.stringify({ type: 'user', uuid: `u-${n}`, timestamp: new Date((T0 + n) * 1000).toISOString(), message: { role: 'user', content: t } }) + '\n';
const arow = (n, t) => JSON.stringify({ type: 'assistant', uuid: `a-${n}`, timestamp: new Date((T0 + n) * 1000).toISOString(),
  message: { role: 'assistant', model: 'claude-example', content: [{ type: 'text', text: t }], usage: { input_tokens: 5, output_tokens: 1 } } }) + '\n';

// n event-joined panes surface:0..n-1, pane i holds session sess{i}. Mutable tree, events, clock.
function fixture(n, extra = {}) {
  const home = mk();
  const dir = path.join(home, '.claude', 'projects', '-w');
  fs.mkdirSync(dir, { recursive: true });
  const files = [];
  for (let i = 0; i < n; i++) {
    const f = path.join(dir, `sess${i}.jsonl`);
    fs.writeFileSync(f, urow(1, `q${i}`) + arow(2, `answer ${i}`));
    fs.utimesSync(f, T0 + i, T0 + i);
    files.push(f);
  }
  const clock = { now: Date.now() };
  const st = { tabs: Array.from({ length: n }, (_, i) => ({ id: `surface:${i}`, ref: `surface:${i}`, title: `pane ${i}`, type: 'terminal' })),
    events: [], procs: { table: [], sessions: [] }, lineage: null, unread: null };
  st.events = files.map((f, i) => ({ ts: clock.now - 60_000 + i, sessionId: `sess${i}`, event: 'Stop', transcriptPath: f, surfaceId: `surface:${i}`, cwd: '/w' }));
  const r = createSessionRoutes({ machineId: 'mac', backend: 'cmux', home, listSnapshotMs: 0, log: () => {}, now: () => clock.now,
    loadTree: async () => [{ ref: 'workspace:1', title: 'W', tabs: st.tabs }],
    procSnapshot: async () => st.procs,
    readEvents: async () => ({ events: st.events, more: false }),
    ...(extra.lineage ? { lineage: async (keys) => st.lineage || new Map() } : {}) });
  return { home, dir, files, st, clock, r, cleanup: () => fs.rmSync(home, { recursive: true, force: true }) };
}
const get = (r) => new Promise((resolve) => {
  let code = 0;
  r.handle({ method: 'GET', headers: {} }, { writeHead(c) { code = c; }, end: (b) => resolve({ code, json: JSON.parse(b) }) }, new URL('http://x/cmux/sessions'));
});
const rowOf = (l, sf) => l.json.sessions.find((s) => s.surface === sf);
const calls = (r) => r.cacheSizes().calls;

test('invocations: a first build describes every row; an unchanged build describes none; an append describes only that row', async () => {
  const fx = fixture(4);
  try {
    await get(fx.r);
    assert.deepStrictEqual(calls(fx.r), { initial: 4, redo: 0 });
    const b = await get(fx.r);
    assert.deepStrictEqual(calls(fx.r), { initial: 0, redo: 0 });
    assert.equal(b.json.sessions.length, 4);
    fs.appendFileSync(fx.files[1], arow(3, 'fresh answer'));
    const c = await get(fx.r);
    assert.deepStrictEqual(calls(fx.r), { initial: 1, redo: 0 });
    assert.match(rowOf(c, 'surface:1').preview, /fresh answer/);
    assert.match(rowOf(c, 'surface:2').preview, /answer 2/);
  } finally { fx.cleanup(); }
});

test('a reused build answers exactly what a never-cached router answers', async () => {
  const fx = fixture(3);
  try {
    await get(fx.r);
    const reused = await get(fx.r);
    assert.deepStrictEqual(calls(fx.r), { initial: 0, redo: 0 });
    const cold = createSessionRoutes({ machineId: 'mac', backend: 'cmux', home: fx.home, listSnapshotMs: 0, log: () => {},
      loadTree: async () => [{ ref: 'workspace:1', title: 'W', tabs: fx.st.tabs }],
      procSnapshot: async () => fx.st.procs, readEvents: async () => ({ events: fx.st.events, more: false }) });
    const fresh = await get(cold);
    const strip = (l) => l.json.sessions;
    assert.deepStrictEqual(strip(reused), strip(fresh));
  } finally { fx.cleanup(); }
});

test('rename with no transcript activity re-describes that row id and shows the new title', async () => {
  const fx = fixture(3);
  try {
    await get(fx.r);
    const r = await fx.r.rename({ sessionId: 'mac:surface:1', name: 'Renamed Example' });
    assert.equal(r.code, 200);
    const l = await get(fx.r);
    assert.deepStrictEqual(calls(fx.r), { initial: 1, redo: 0 });
    assert.equal(rowOf(l, 'surface:1').title, 'Renamed Example');
    assert.notEqual(rowOf(l, 'surface:0').title, 'Renamed Example');
    await get(fx.r);
    assert.deepStrictEqual(calls(fx.r), { initial: 0, redo: 0 }, 'dirty clears after the successful describe');
  } finally { fx.cleanup(); }
});

test('transient read failure then success with IDENTICAL file metadata: not reused after the failure, re-described, then reused', async () => {
  const fx = fixture(3);
  try {
    await get(fx.r);
    const st0 = fs.statSync(fx.files[0]);
    fs.chmodSync(fx.files[0], 0o000);
    const bad = await get(fx.r);
    assert.equal(rowOf(bad, 'surface:0').preview, '', 'unreadable: no stale cached tail');
    fs.chmodSync(fx.files[0], 0o644);
    const st1 = fs.statSync(fx.files[0]);
    assert.equal(st1.mtimeMs, st0.mtimeMs);
    assert.equal(st1.size, st0.size);
    const back = await get(fx.r);
    assert.deepStrictEqual(calls(fx.r), { initial: 1, redo: 0 });
    assert.match(rowOf(back, 'surface:0').preview, /answer 0/);
    await get(fx.r);
    assert.deepStrictEqual(calls(fx.r), { initial: 0, redo: 0 });
  } finally { try { fs.chmodSync(fx.files[0], 0o644); } catch (_) { /* gone */ } fx.cleanup(); }
});

test('rename + transient retry on the SAME row = ONE initial describe', async () => {
  const fx = fixture(3);
  try {
    await get(fx.r);
    fs.chmodSync(fx.files[2], 0o000);
    await get(fx.r);                       // failure: row 2 dirty
    fs.chmodSync(fx.files[2], 0o644);
    await fx.r.rename({ sessionId: 'mac:surface:2', name: 'Both Example' });   // and explicitly dirtied
    const l = await get(fx.r);
    assert.deepStrictEqual(calls(fx.r), { initial: 1, redo: 0 });
    assert.equal(rowOf(l, 'surface:2').title, 'Both Example');
  } finally { try { fs.chmodSync(fx.files[2], 0o644); } catch (_) { /* gone */ } fx.cleanup(); }
});

test('overlap: a row in both the initial pass and the D299 redo set is described twice and counted twice', async () => {
  const fx = fixture(0);
  try {
    // pane A holds sessX by hook event; pane B (same cwd, no event of its own) guesses the newest file = X, then redo finds Y.
    const x = path.join(fx.dir, 'sessX.jsonl');
    const y = path.join(fx.dir, 'sessY.jsonl');
    fs.writeFileSync(x, urow(1, 'worker') + arow(2, 'x answer'));
    fs.writeFileSync(y, urow(1, 'chief') + arow(2, 'y answer'));
    fs.utimesSync(y, T0, T0);
    fs.utimesSync(x, T0 + 500, T0 + 500);
    fx.st.tabs = [{ id: 'surface:A', ref: 'surface:A', title: 'a', type: 'terminal' }, { id: 'surface:B', ref: 'surface:B', title: 'b', type: 'terminal' }];
    fx.st.events = [{ ts: fx.clock.now - 5000, sessionId: 'sessX', event: 'Stop', transcriptPath: x, surfaceId: 'surface:A', cwd: '/w' },
      { ts: fx.clock.now - 4000, event: 'Notification', surfaceId: 'surface:B', cwd: '/w' }];
    const l = await get(fx.r);
    assert.deepStrictEqual(calls(fx.r), { initial: 2, redo: 1 }, 'initial 2 + redo 1');
    assert.match(rowOf(l, 'surface:B').preview, /y answer/);
    assert.match(rowOf(l, 'surface:A').preview, /x answer/);
    await get(fx.r);
    // A reused; B's initial guess (X) differs from its final (Y) so it is described again, then redone.
    assert.deepStrictEqual(calls(fx.r), { initial: 1, redo: 1 });
  } finally { fx.cleanup(); }
});

test('subagent-only and status-line-only changes re-describe their row', async () => {
  const fx = fixture(3);
  const L = subagentsMod.LIMITS;
  const saved = [L.subagentCountTtlMs, L.subagentCountTtlIdleMs];
  L.subagentCountTtlMs = 0; L.subagentCountTtlIdleMs = 0;
  try {
    await get(fx.r);
    const sd = path.join(fx.dir, 'sess1', 'subagents');
    fs.mkdirSync(sd, { recursive: true });
    fs.writeFileSync(path.join(sd, 'agent-a0123456789abcdef0.jsonl'), urow(1, 'sub work'));
    fs.writeFileSync(path.join(sd, 'agent-a0123456789abcdef0.meta.json'), JSON.stringify({ agentType: 'example', description: 'd', toolUseId: 't1' }));
    const l = await get(fx.r);
    assert.deepStrictEqual(calls(fx.r), { initial: 1, redo: 0 });
    assert.ok(rowOf(l, 'surface:1').subagents.total >= 1, JSON.stringify(rowOf(l, 'surface:1').subagents));
    await get(fx.r);
    assert.deepStrictEqual(calls(fx.r), { initial: 0, redo: 0 });
    const sl = path.join(fx.home, '.claude', 'statusline');
    fs.mkdirSync(sl, { recursive: true });
    fs.writeFileSync(path.join(sl, 'sess2.json'), JSON.stringify({ v: 1, sessionId: 'sess2', writtenAt: '2026-01-01T00:00:00.000Z', branch: 'example-branch' }));
    const l2 = await get(fx.r);
    assert.deepStrictEqual(calls(fx.r), { initial: 1, redo: 0 });
    assert.equal(rowOf(l2, 'surface:2').statusLine.branch, 'example-branch');
  } finally { [L.subagentCountTtlMs, L.subagentCountTtlIdleMs] = saved; fx.cleanup(); }
});

test('a reused row ages: status (statusFor(now)) changes with no file change', async () => {
  const fx = fixture(2);
  try {
    fs.writeFileSync(fx.files[0], urow(1, 'do the thing'));     // a user turn with no Stop: working
    fx.st.events[0] = { ...fx.st.events[0], event: 'UserPromptSubmit', ts: fx.clock.now - 1000 };
    const a = await get(fx.r);
    assert.equal(rowOf(a, 'surface:0').status, 'working');
    const realNow = Date.now;
    Date.now = () => realNow() + 31 * 60 * 1000;                 // past workingMaxMs; same files, same events
    let b;
    try { b = await get(fx.r); } finally { Date.now = realNow; }
    assert.equal(rowOf(b, 'surface:0').status, 'idle');
    assert.deepStrictEqual(calls(fx.r), { initial: 0, redo: 0 }, 'aged without a describe');
  } finally { fx.cleanup(); }
});

test('reuse then a transcript append keeps the delta cache: bytes read stay near the appended bytes', async () => {
  const fx = fixture(2);
  const real = fsp.open;
  let bytes = 0;
  try {
    const big = path.join(fx.dir, 'sess0.jsonl');
    let body = '';
    for (let i = 0; i < 400; i++) body += urow(10 + i, `question ${i} ${'q'.repeat(400)}`) + arow(10 + i, `answer ${i} ${'a'.repeat(400)}`);
    fs.writeFileSync(big, body);
    await get(fx.r);
    await get(fx.r);                                             // reused: must re-register its row-cache keys
    assert.deepStrictEqual(calls(fx.r), { initial: 0, redo: 0 });
    const add = arow(9000, 'appended answer');
    fs.appendFileSync(big, add);
    fsp.open = async (...a) => {
      const fh = await real.apply(fsp, a);
      const rd = fh.read.bind(fh);
      fh.read = async (...x) => { const r = await rd(...x); bytes += r.bytesRead; return r; };
      return fh;
    };
    const l = await get(fx.r);
    assert.deepStrictEqual(calls(fx.r), { initial: 1, redo: 0 });
    assert.match(rowOf(l, 'surface:0').preview, /appended answer/);
    assert.ok(bytes < add.length + 64 * 1024, `read ${bytes} B for ${add.length} B appended (a full 256 KB tail would be far more)`);
    assert.ok(bytes < 128 * 1024);
  } finally { fsp.open = real; fx.cleanup(); }
});

test('tree read still runs every build, even when every row is reused', async () => {
  const fx = fixture(2);
  let trees = 0;
  const r = createSessionRoutes({ machineId: 'mac', backend: 'cmux', home: fx.home, listSnapshotMs: 0, log: () => {}, now: () => fx.clock.now,
    loadTree: async () => { trees++; return [{ ref: 'workspace:1', title: 'W', tabs: fx.st.tabs }]; },
    procSnapshot: async () => fx.st.procs, readEvents: async () => ({ events: fx.st.events, more: false }) });
  try {
    await get(r); await get(r); await get(r);
    assert.equal(trees, 3);
    assert.deepStrictEqual(calls(r), { initial: 0, redo: 0 });
  } finally { fx.cleanup(); }
});

test('lineage deletion on a reused row clears the fields; the previous published snapshot object is unchanged', async () => {
  const fx = fixture(2, { lineage: true });
  const stringify = JSON.stringify;
  const seen = [];
  try {
    const r = createSessionRoutes({ machineId: 'mac', backend: 'cmux', home: fx.home, listSnapshotMs: 60_000, log: () => {}, now: () => fx.clock.now,
      lineage: async (keys) => (fx.st.lineage ? new Map(keys.map((k) => [k, { spawnedBy: 'chief-example', continues: 'older-example' }])) : new Map()),
      loadTree: async () => [{ ref: 'workspace:1', title: 'W', tabs: fx.st.tabs }],
      procSnapshot: async () => fx.st.procs, readEvents: async () => ({ events: fx.st.events, more: false }) });
    JSON.stringify = function (v, ...rest) { if (v && Array.isArray(v.sessions) && v.machineId) seen.push({ arr: v.sessions, copy: stringify(v.sessions) }); return stringify(v, ...rest); };
    fx.st.lineage = true;
    const a = await get(r);
    assert.ok(rowOf(a, 'surface:0').taskName);
    assert.equal(rowOf(a, 'surface:0').spawnedBy, 'chief-example');
    fx.st.lineage = false;
    r.invalidateList();
    await new Promise((ok) => setTimeout(ok, 50));
    const b = await get(r);
    assert.deepStrictEqual(calls(r), { initial: 0, redo: 0 });
    assert.equal(rowOf(b, 'surface:0').taskName, undefined);
    assert.equal(rowOf(b, 'surface:0').spawnedBy, undefined);
    assert.equal(rowOf(b, 'surface:0').continues, undefined);
    assert.ok(seen.length >= 2);
    assert.equal(stringify(seen[0].arr), seen[0].copy, 'the first published sessions array was not mutated by the next build');
  } finally { JSON.stringify = stringify; fx.cleanup(); }
});

test('repeated identical folds do not accumulate aliases; alias removal on a reused row clears the field', async () => {
  const fx = fixture(1);
  try {
    const orphan = { id: 'surface:orphan', ref: '%7', title: 'x-orph', type: 'terminal', tmuxPane: '%7', tmuxSocket: '/s' };
    fx.st.tabs = [fx.st.tabs[0], orphan];
    fx.st.events.push({ ts: fx.clock.now - 1000, sessionId: 'sess0', event: 'Stop', transcriptPath: fx.files[0], surfaceId: '%7', cwd: '/w' });
    fx.st.procs = { table: [], sessions: [{ socket: '/s', name: 'x-orph', attached: 0, epoch: 1, created: 1, surfaceId: null, clientPids: [], panes: [{ id: '%7', pid: 5, active: true, cwd: '/w' }] }] };
    for (let i = 0; i < 3; i++) {
      const l = await get(fx.r);
      assert.deepStrictEqual(rowOf(l, 'surface:0').aliases, ['mac:surface:orphan'], `build ${i}`);
      assert.equal(l.json.sessions.length, 1);
    }
    assert.deepStrictEqual(calls(fx.r), { initial: 0, redo: 0 }, 'the survivor was reused, not described');
    fx.st.tabs = [fx.st.tabs[0]];
    const l = await get(fx.r);
    assert.equal(rowOf(l, 'surface:0').aliases, undefined, 'alias gone with the orphan');
  } finally { fx.cleanup(); }
});
