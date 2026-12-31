'use strict';
// p65 S1 (HMX-216) — agent menus in a HyprMux pane. Owner report 2026-12-31: Claude /plugins, /rewind and the Codex menus
// open in a pane, and HyprMux showed nothing. The Bridge now flags session.paneMenu while the pane shows the
// agent's own menu (a key-hint footer in its last non-blank rows, or an alternate screen), reads a pane fresh
// for a moment after a "/" send, and says menu: true|false on every grid answer. Grids were captured from
// scratch panes (procs.tmuxGrid) and carry example values only.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const menuparse = require('../public/menuparse.js');
const { createSessionRoutes } = require('../sessions/routes.js');
const { createChoiceReader, LIMITS: CHOICE } = require('../sessions/choice.js');

const GRIDS = path.join(__dirname, 'fixtures', 'grids');
const load = (n) => JSON.parse(fs.readFileSync(path.join(GRIDS, `p65-${n}.json`), 'utf8')).grid;
const tick = async (n = 3) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };
const OPTS = { footerTailRows: CHOICE.menuFooterTailRows };

const MENUS = { 'claude-plugins': 'footer', 'claude-rewind': 'footer', 'claude-model': 'footer', 'claude-resume': 'footer',
  'claude-trust': 'footer', 'claude-login': 'footer', 'codex-model': 'footer', 'codex-trust': 'footer', 'codex-update': 'footer',
  'codex-hooks': 'footer', 'codex-hooks-review': 'footer', 'codex-resume': 'altscreen' };
const NOT_MENUS = ['claude-prompt', 'codex-prompt', 'shell-esc-log'];

test('p65 S1 AC1-2: paneMenuOf flags every captured agent menu by its footer or alternate screen', () => {
  for (const [n, source] of Object.entries(MENUS)) assert.deepEqual(menuparse.paneMenuOf(load(n), OPTS), { source }, n);
});

test('p65 S1 AC1-2: a plain prompt, a shell and a log line saying "esc to cancel" above the tail are no menu', () => {
  for (const n of NOT_MENUS) assert.equal(menuparse.paneMenuOf(load(n), OPTS), null, n);
});

test('p65 S1 AC1: the footer counts only in the last menuFooterTailRows non-blank rows', () => {
  assert.equal(menuparse.paneMenuOf(load('shell-esc-log'), { footerTailRows: 8 }).source, 'footer', 'the log line is 8 non-blank rows up');
  assert.equal(menuparse.paneMenuOf(load('shell-esc-log'), { footerTailRows: CHOICE.menuFooterTailRows }), null);
});

test('p65 S1 AC7: a Codex numbered selector (› marker) parses as answer buttons', () => {
  const c = menuparse.menuChoice(load('codex-model'), { tailRows: CHOICE.choiceScreenTailRows });
  assert.ok(c, 'codex /model parses');
  assert.equal(c.options.length, 2);
  assert.equal(c.markedIndex, 0);
});

// A reader whose time and timers the test drives.
function rig(gridFor) {
  let t = 1000000;
  const timers = [];
  let reads = 0;
  const c = createChoiceReader({ readGrid: async (s) => { reads++; return gridFor(s); }, now: () => t,
    later: (fn) => { timers.push(fn); return null; } });
  return { c, reads: () => reads, adv: (ms) => { t += ms; }, fire: () => { while (timers.length) timers.shift()(); } };
}

test('p65 S1 AC4: without a "/" send or an open menu, paneMenuPeek reads no screen', async () => {
  const r = rig(() => load('claude-rewind'));
  for (let i = 0; i < 5; i++) { assert.equal(r.c.paneMenuPeek('S1'), null); r.adv(CHOICE.choiceScreenTtlMs); }
  await tick();
  assert.equal(r.reads(), 0);
});

test('p65 S1 AC3: a "/" send reads the pane once shortly after, and the next peek holds the menu', async () => {
  const r = rig(() => load('claude-plugins'));
  r.c.markSlash('S1');
  assert.equal(r.reads(), 0, 'the read waits slashReadDelayMs');
  r.fire();
  assert.equal(r.reads(), 1);
  await tick();
  assert.deepEqual(r.c.paneMenuPeek('S1'), { source: 'footer' });
});

test('p65 S1 AC3-4: while the flag is on the pane is re-read once per choiceScreenTtlMs, and the flag clears on the first read without a menu', async () => {
  let g = 'claude-rewind';
  const r = rig(() => load(g));
  r.c.markSlash('S1'); r.fire(); await tick();
  r.adv(CHOICE.slashFreshReadMs + 1);              // the slash window is over: the open menu alone keeps reading
  assert.deepEqual(r.c.paneMenuPeek('S1'), { source: 'footer' });
  assert.equal(r.reads(), 2, 'a re-read to see it close');
  r.c.paneMenuPeek('S1');
  assert.equal(r.reads(), 2, 'not again inside the TTL');
  await tick();
  g = 'claude-prompt';
  r.adv(CHOICE.choiceScreenTtlMs); r.c.paneMenuPeek('S1'); await tick();
  assert.equal(r.c.paneMenuPeek('S1'), null, 'closed');
  const n = r.reads();
  for (let i = 0; i < 4; i++) { r.adv(CHOICE.choiceScreenTtlMs); r.c.paneMenuPeek('S1'); }
  await tick();
  assert.equal(r.reads(), n, 'no reads once the menu closed');
});

test('p65 S1 AC3: inside the slash window a waiting row skips the unchanged-row reuse', async () => {
  const r = rig(() => load('codex-model'));
  await r.c.choiceFor({ status: 'your-turn', surface: 'S1', screen: 'peek', stamp: 'a' }); await tick();
  r.adv(CHOICE.choiceScreenTtlMs);
  await r.c.choiceFor({ status: 'your-turn', surface: 'S1', screen: 'peek', stamp: 'a' });
  assert.equal(r.reads(), 1, 'unchanged row: reused');
  r.c.markSlash('S1');
  await r.c.choiceFor({ status: 'your-turn', surface: 'S1', screen: 'peek', stamp: 'a' });
  assert.equal(r.reads(), 2, 'slash window: read again');
});

// One claude pane; `working` = a local slash command fired UserPromptSubmit (status reads working).
function setup(status, readGrid) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'p65-')));
  const dir = path.join(home, '.claude', 'projects', '-w');
  fs.mkdirSync(dir, { recursive: true });
  const t = Date.now() - 5000;
  const f = path.join(dir, 's0.jsonl');
  fs.writeFileSync(f, JSON.stringify({ type: 'user', uuid: '00000000-0000-4000-8000-000000000001', timestamp: new Date(t).toISOString(), message: { role: 'user', content: 'go' } }) + '\n');
  const events = [{ ts: t, sessionId: 's0', event: 'UserPromptSubmit', transcriptPath: f, surfaceId: 'surface:0', cwd: '/w' }];
  if (status === 'needs-you') events.push({ ts: t + 1000, sessionId: 's0', event: 'Notification', notificationType: 'permission_prompt', transcriptPath: f, surfaceId: 'surface:0', cwd: '/w' });
  const lines = [];
  const r = createSessionRoutes({ machineId: 'mac', backend: 'cmux', home, listSnapshotMs: 0, log: (s) => lines.push(s),
    loadTree: async () => [{ ref: 'workspace:1', title: 'W', tabs: [{ id: 'surface:0', ref: 'surface:0', title: 't0', type: 'terminal' }] }],
    readEvents: async () => ({ events, more: false }),
    procSnapshot: async () => ({ table: [], sessions: [] }),
    readGrid });
  return { r, lines };
}
const get = (r, url) => new Promise((resolve) => {
  r.handle({ method: 'GET', headers: {} }, { writeHead() {}, end: (b) => resolve(JSON.parse(b)) }, new URL(`http://x${url}`));
});
const waitMs = (ms) => new Promise((res) => setTimeout(res, ms));

test('p65 S1 AC3+6+8: a "/" send on a working claude row flags paneMenu on the next list build, logs on/off once each', async () => {
  const saved = CHOICE.slashReadDelayMs;
  CHOICE.slashReadDelayMs = 0;
  try {
    let g = 'claude-rewind';
    let reads = 0;
    const { r, lines } = setup('working', async () => { reads++; return load(g); });
    const a = await get(r, '/cmux/sessions');
    assert.equal(a.sessions[0].status, 'working');
    assert.equal(a.sessions[0].paneMenu, undefined);
    assert.equal(reads, 0, 'a working row is not read without a "/" send');
    r.markSlash('surface:0');
    await waitMs(5); await tick();
    const b = await get(r, '/cmux/sessions');
    assert.equal(b.sessions[0].paneMenu && b.sessions[0].paneMenu.v, 1);
    assert.equal(b.sessions[0].paneMenu.source, 'footer');
    assert.ok(Number.isFinite(b.sessions[0].paneMenu.since));
    await get(r, '/cmux/sessions');
    assert.equal(lines.filter((x) => x.startsWith('pane-menu: surface=surface:0 on source=footer')).length, 1, 'one on line');
    g = 'claude-prompt';
    await waitMs(CHOICE.choiceScreenTtlMs + 20);
    await get(r, '/cmux/sessions'); await tick();
    const c = await get(r, '/cmux/sessions');
    assert.equal(c.sessions[0].paneMenu, undefined, 'cleared');
    assert.equal(lines.filter((x) => /^pane-menu: surface=surface:0 off ms=\d+$/.test(x)).length, 1, 'one off line');
  } finally { CHOICE.slashReadDelayMs = saved; }
});

test('p65 S1: a numbered menu that has answer buttons is not flagged (the buttons cover it)', async () => {
  const { r } = setup('needs-you', async () => load('claude-login'));
  await get(r, '/cmux/sessions'); await tick();
  const b = await get(r, '/cmux/sessions');
  assert.equal(b.sessions[0].choice && b.sessions[0].choice.source, 'menu');
  assert.equal(b.sessions[0].paneMenu, undefined);
});

test('p65 S1: a waiting row showing an unnumbered menu is flagged without a "/" send (opened at the Mac keyboard)', async () => {
  const { r } = setup('needs-you', async () => load('claude-plugins'));
  await get(r, '/cmux/sessions'); await tick();
  const b = await get(r, '/cmux/sessions');
  assert.equal(b.sessions[0].paneMenu && b.sessions[0].paneMenu.source, 'footer');
});

test('p65 S1 AC9: nothing here sends a key', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'sessions', 'choice.js'), 'utf8');
  const fn = src.slice(src.indexOf('function markSlash'), src.indexOf('// input: {status, lastMsgs'));
  assert.ok(fn.length > 0 && !/pressKey|sendText|send-keys/.test(fn));
});
