'use strict';
// HMX24-07 fixture: a Mac with many claude panes over a few large transcripts, like a busy Mac's mix (most
// panes in one cwd). Example values only. Panes 0..eventPanes-1 join by hook event; the rest have only a
// cwd event and take the cwd fallback, so both join paths run. Transcripts are real files on disk.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createSessionRoutes } = require('../../sessions/routes.js');

const T0 = 1_700_000_000_000;   // fixed timestamps: status never depends on the clock
function transcriptText(n, bytes) {
  const out = [];
  let size = 0;
  for (let i = 0; size < bytes; i++) {
    const ts = new Date(T0 + i * 1000).toISOString();
    const u = JSON.stringify({ type: 'user', uuid: `u-${n}-${i}`, timestamp: ts, sessionId: `sess${n}`, entrypoint: 'cli',
      message: { role: 'user', content: `question ${i} ${'q'.repeat(200)}` } });
    const a = JSON.stringify({ type: 'assistant', uuid: `a-${n}-${i}`, timestamp: ts, sessionId: `sess${n}`,
      message: { role: 'assistant', model: 'claude-example', content: [{ type: 'text', text: `answer ${i} ${'a'.repeat(1800)}` }],
        usage: { input_tokens: 10 + i, cache_read_input_tokens: 1000, cache_creation_input_tokens: 0, output_tokens: 5 } } });
    out.push(u, a);
    size += u.length + a.length + 2;
  }
  return out.join('\n') + '\n';
}

function makeFixture({ panes = 40, transcripts = 10, bytes = 2 * 1024 * 1024, eventPanes = 30 } = {}) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hmx24-')));
  const dir = path.join(home, '.claude', 'projects', '-w');
  fs.mkdirSync(dir, { recursive: true });
  const files = [];
  for (let n = 0; n < transcripts; n++) {
    const f = path.join(dir, `sess${n}.jsonl`);
    fs.writeFileSync(f, transcriptText(n, bytes));
    const t = (T0 / 1000) + n;
    fs.utimesSync(f, t, t);
    files.push(f);
  }
  let tabs = Array.from({ length: panes }, (_, i) => ({ id: `surface:${i}`, ref: `surface:${i}`, title: `pane ${i}`, type: 'terminal' }));
  const EV = Date.now() - 10 * 60 * 1000;   // hook events must sit inside the 6 h event window
  const events = tabs.map((t, i) => (i < eventPanes
    ? { ts: EV + i, sessionId: `sess${i % transcripts}`, event: 'Stop', transcriptPath: files[i % transcripts], surfaceId: t.id, cwd: '/w' }
    : { ts: EV + i, event: 'Notification', surfaceId: t.id, cwd: '/w' }));
  return {
    home, dir, files,
    setPanes(n) { tabs = tabs.slice(0, n); },
    routes(extra = {}) {
      return createSessionRoutes({ machineId: 'mac', backend: 'cmux', home, listSnapshotMs: 0, log: () => {},
        loadTree: async () => [{ ref: 'workspace:1', title: 'W', tabs }],
        procSnapshot: async () => ({ table: null, sessions: [] }),
        readEvents: async () => ({ events, more: false }),
        ...extra });
    },
    cleanup() { fs.rmSync(home, { recursive: true, force: true }); },
  };
}

function getList(r) {
  return new Promise((resolve) => {
    let code = 0;
    r.handle({ method: 'GET', headers: {} }, { writeHead(c) { code = c; }, end: (b) => resolve({ code, body: JSON.parse(b) }) }, new URL('http://x/cmux/sessions'));
  });
}
// The list body without the per-answer timing fields.
const rowsOf = (res) => { const { snapshotAt, snapshotAge, ...rest } = res.body; return rest; };

module.exports = { makeFixture, getList, rowsOf };
