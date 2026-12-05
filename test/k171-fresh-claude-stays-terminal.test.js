'use strict';
// k171 — "Opening new terminal, then starting claude session in the pane, the pane suddenly goes blank".
// A fresh `claude` writes its transcript only at the first prompt. Until a transcript joins, the row stays a
// terminal (the app shows Claude's own screen); once the file exists it becomes the chat. A pane that had a
// chat keeps it for kindStickyMs while a /clear's new file does not exist yet.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createSessionRoutes, LIMITS } = require('../sessions/routes.js');

const mk = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'k171-')));
const line = (sid) => JSON.stringify({ type: 'user', sessionId: sid, message: { role: 'user', content: 'hi' } }) + '\n';

function routes() {
  const clock = { t: 1000 };
  const feed = { events: [] };
  const home = mk();
  const dir = path.join(home, '.claude', 'projects', '-w');
  fs.mkdirSync(dir, { recursive: true });
  const r = createSessionRoutes({
    machineId: 'mini', backend: 'cmux', home, now: () => clock.t, listSnapshotMs: 0,
    loadTree: async () => [{ ref: 'workspace:1', title: 'W', tabs: [{ id: 'S1', ref: 'surface:1', title: 'Terminal', type: 'terminal' }] }],
    procSnapshot: async () => ({ table: [], sessions: [] }),
    readEvents: async () => ({ events: feed.events, more: false }),
  });
  const kind = () => new Promise((resolve) => {
    let code = 0;
    r.handle({ method: 'GET', headers: {} }, { writeHead(c) { code = c; }, end: (b) => resolve(code === 200 ? JSON.parse(b).sessions[0].kind : `http_${code}`) }, new URL('http://x/cmux/sessions'));
  });
  // A hook event from the Claude running in S1, naming the transcript it will write.
  const hook = (event, sid) => { feed.events = [{ ts: Date.now(), surfaceId: 'S1', event, transcriptPath: path.join(dir, `${sid}.jsonl`), sessionId: sid }]; };
  const write = (sid) => fs.writeFileSync(path.join(dir, `${sid}.jsonl`), line(sid));
  return { kind, clock, hook, write };
}

test('k171: claude in front with no transcript yet stays a terminal (never an empty chat)', async () => {
  const { kind, hook } = routes();
  hook('SessionStart', 'fresh');           // claude started; its transcript file does not exist yet
  assert.equal(await kind(), 'terminal');
});

test('k171: the row becomes the chat once the transcript exists', async () => {
  const { kind, hook, write, clock } = routes();
  hook('SessionStart', 'fresh');
  assert.equal(await kind(), 'terminal');
  write('fresh');                          // first prompt written
  hook('UserPromptSubmit', 'fresh');
  clock.t += 1000;
  assert.equal(await kind(), 'claude');
});

test('k171: a /clear keeps the chat while the new transcript does not exist yet, within kindStickyMs', async () => {
  const { kind, hook, write, clock } = routes();
  write('old');
  hook('UserPromptSubmit', 'old');
  assert.equal(await kind(), 'claude');
  hook('SessionStart', 'new');             // /clear: new session id, file not written yet
  clock.t += 5000;
  assert.equal(await kind(), 'claude');
  clock.t += LIMITS.kindStickyMs;          // still no new file past the sticky window: Claude's screen again
  assert.equal(await kind(), 'terminal');
});
