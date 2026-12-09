'use strict';
// HMX216 proof: spawns per minute of the sessions list + thread streams on a fake tmux with N sessions,
// for 0, 1 and 3 clients. Each client polls GET /cmux/sessions every 2 s (as the app does) and holds one
// thread stream. Counts child_process spawns by command (lib/mem-attribution, the same counter as the
// bridge.log mem line) plus cmux tree reads (loadTree is injected, so they are counted here as cmux).
// Usage: node scripts/hmx216-poll-count.js [clients] [seconds]   (bun works too)
const path = require('path');
const fs = require('fs');
const os = require('os');
const root = path.join(__dirname, '..');
const fakeDir = path.join(root, 'test', 'fixtures', 'poll');
const sock = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'hmx216-')), 'default');
process.env.TMUX_BIN = path.join(fakeDir, 'tmux');
process.env.TMUX_SOCKET = sock;
process.env.FAKE_TMUX_SOCKET = sock;
process.env.FAKE_TMUX_SESSIONS = process.env.FAKE_TMUX_SESSIONS || '35';
const mem = require(path.join(root, 'lib', 'mem-attribution'));
mem.patchModules();
const { createSessionRoutes } = require(path.join(root, 'sessions', 'routes.js'));

const clients = Number(process.argv[2] || 0);
const seconds = Number(process.argv[3] || 30);
const N = Number(process.env.FAKE_TMUX_SESSIONS);
const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hmx216h-')));
fs.mkdirSync(path.join(home, '.claude', 'projects', '-w'), { recursive: true });
const tabs = Array.from({ length: N }, (_, i) => ({ id: `SURF-${i + 1}`, ref: `surface:${i + 1}`, title: `t${i + 1}`, type: 'terminal' }));
let cmuxReads = 0;
const r = createSessionRoutes({
  machineId: 'mini', backend: 'cmux', home, listWarm: true, listWarmStartMs: 10,
  sseHead: (res) => res.writeHead(200, { 'content-type': 'text/event-stream' }),
  log: () => {},
  loadTree: async () => { cmuxReads++; return [{ ref: 'workspace:1', title: 'W', tabs }]; },
  readEvents: async () => ({ events: [], more: false }),
});
const get = () => new Promise((resolve) => {
  r.handle({ method: 'GET', headers: {} }, { writeHead() {}, end: () => resolve() }, new URL('http://x/cmux/sessions'));
});
const closers = [];
const timers = [];
async function main() {
  await new Promise((ok) => setTimeout(ok, 1500));   // warm build, then start counting
  mem._reset && mem._reset();
  const base = { ...Object.fromEntries(mem._state.counters.spawns) };
  cmuxReads = 0;
  for (let c = 0; c < clients; c++) {
    await get();
    timers.push(setInterval(() => { get(); }, 2000));
    const h = {};
    r.handle({ method: 'GET', headers: {}, on: (e, fn) => { h[e] = fn; } },
      { writeHead() {}, write() {}, end() {}, on() {}, headersSent: true },
      new URL(`http://x/cmux/sessions/${encodeURIComponent(`mini:SURF-${c + 1}`)}/thread-stream`));
    closers.push(() => h.close && h.close());
  }
  const t0 = Date.now();
  await new Promise((ok) => setTimeout(ok, seconds * 1000));
  const mins = (Date.now() - t0) / 60000;
  const out = {};
  for (const [k, v] of mem._state.counters.spawns) out[k] = Math.round((v - (base[k] || 0)) / mins);
  out.cmux = (out.cmux || 0) + Math.round(cmuxReads / mins);
  const total = Object.values(out).reduce((a, b) => a + b, 0);
  console.log(JSON.stringify({ runtime: typeof Bun !== 'undefined' ? 'bun' : 'node', clients, sessions: N, perMin: out, total }));
  for (const t of timers) clearInterval(t);
  for (const c of closers) c();
  process.exit(0);
}
main();
