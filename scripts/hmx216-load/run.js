'use strict';
// HMX216 round 2: the mini's client mix against a real bridge.js child on fake cmux/tmux/ps, spawns per minute by caller.
// Usage: node scripts/hmx216-load/run.js [seconds] [runtime=node|bun]
// Mix per minute (a busy Mac, measured): sessions list 35, screen 24, notifications 12,
// chrome-prompt 8, 2 layout streams, 4 thread streams (4 clients). 35 tmux sessions, a claude in each pane.
// Round 3: every claude row has a Stop event (your-turn, so the list reads its screen for a live menu), rows
// 1-8 show a numbered choice prompt, the tmux socket exists (hosted-tmux reads run for every surface read),
// and 4 panes have live output (a transcript line + a Stop event every 3 s).
// Story G: + /cmux/history on tmux-attached panes (6/min), the mini's tmux ~240/min driver.
const { spawn } = require('child_process');
const fs = require('fs'); const os = require('os'); const path = require('path');
const here = __dirname; const root = path.join(here, '..', '..');
const seconds = Number(process.argv[2] || 60); const rt = process.argv[3] || 'node';
const N = 35; const SECRET = 'hmx216';
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hmx216l-')));
const proj = path.join(tmp, '.claude', 'projects', '-w'); fs.mkdirSync(proj, { recursive: true });
for (let i = 1; i <= N; i++) fs.writeFileSync(path.join(proj, `${String(i).padStart(8, '0')}-1111-1111-1111-111111111111.jsonl`),
  JSON.stringify({ type: 'user', cwd: '/w', sessionId: 'x', timestamp: new Date().toISOString(), message: { role: 'user', content: 'hi' } }) + '\n');
const sock = path.join(tmp, 'tmux-sock'); fs.writeFileSync(sock, '');
const evDir = path.join(tmp, '.radar', 'events'); fs.mkdirSync(evDir, { recursive: true });
const tfile = (i) => path.join(proj, `${String(i).padStart(8, '0')}-1111-1111-1111-111111111111.jsonl`);
const tsid = (i) => `${String(i).padStart(8, '0')}-1111-1111-1111-111111111111`;
const evFile = () => path.join(evDir, `${new Date().toISOString().slice(0, 10)}.ndjson`);
const stopEv = (i, ts) => JSON.stringify({ ts, sessionId: tsid(i), event: 'Stop', transcriptPath: tfile(i), surfaceId: `00000000-0000-0000-0000-${String(i).padStart(12, '0')}`, cwd: '/w' }) + '\n';
{ const t0 = Date.now() - 60000; let ev = ''; for (let i = 1; i <= N; i++) ev += stopEv(i, t0 + i); fs.writeFileSync(evFile(), ev); } const out = path.join(tmp, 'callers.json');
const sid = (i) => `00000000-0000-0000-0000-${String(i).padStart(12, '0')}`;
const pre = path.join(here, 'preload.js');
const argv = rt === 'bun' ? ['--preload', pre, path.join(root, 'bridge.js')] : ['-r', pre, path.join(root, 'bridge.js')];
const child = spawn(rt === 'bun' ? 'bun' : process.execPath, argv, { cwd: tmp, stdio: ['ignore', 'pipe', 'pipe'], env: {
  PATH: process.env.PATH, HOME: tmp, TMPDIR: tmp, BRIDGE_PORT: '0', BRIDGE_HOST: '127.0.0.1', BRIDGE_SECRET: SECRET, BRIDGE_SOCKET: '',
  CMUX_BIN: path.join(here, 'fake-cmux'), TMUX_BIN: path.join(here, 'fake-tmux'), TMUX_SOCKET: sock, FAKE_TMUX_SOCKET: sock,
  FAKE_TMUX_SESSIONS: String(N), HMX_FAKE_PS: path.join(here, 'fake-ps'), HMX_CALLERS_OUT: out,
  GIT_PANEL_ENABLED: '0', COMPLETIONS_ENABLED: '0' } });
let log = ''; child.stderr.on('data', (d) => { log += d; });
const H = { 'x-bridge-secret': SECRET };
const read = () => { try { return JSON.parse(fs.readFileSync(out, 'utf8')); } catch (_) { return {}; } };
const snap = async () => { try { fs.unlinkSync(out); } catch (_) {} child.kill('SIGUSR2'); for (let k = 0; k < 50 && !fs.existsSync(out); k++) await new Promise((r) => setTimeout(r, 20)); await new Promise((r) => setTimeout(r, 50)); return read(); };
(async () => {
  const port = await new Promise((resolve, reject) => { let o = ''; const t = setTimeout(() => reject(new Error('no listen ' + o + log)), 20000);
    child.stdout.on('data', (d) => { o += d; const m = /bridge on [^:]+:(\d+)/.exec(o); if (m) { clearTimeout(t); resolve(Number(m[1])); } }); });
  const base = `http://127.0.0.1:${port}`;
  const get = (p) => fetch(base + p, { headers: H }).then((r) => r.text()).catch(() => {});
  const aborts = [];
  const hold = (p) => { const ac = new AbortController(); aborts.push(ac); fetch(base + p, { headers: H, signal: ac.signal }).then((r) => r.body && r.body.getReader().read().then(function pump(x) { if (!x.done) return r.body.getReader; })).catch(() => {}); };
  await get('/cmux/sessions'); await new Promise((r) => setTimeout(r, 4000));
  const timers = []; let k = 0;
  const every = (perMin, fn) => timers.push(setInterval(fn, 60000 / perMin));
  for (let c = 1; c <= 4; c++) hold(`/cmux/sessions/${encodeURIComponent(`local:${sid(c)}`)}/thread-stream`);
  for (let c = 1; c <= 2; c++) hold(`/cmux/layout-stream?workspace=workspace:${c}`);
  const t0snap = await snap(); const t0 = Date.now();
  every(35, () => get('/cmux/sessions'));
  every(24, () => get(`/cmux/screen?surface=${sid((k++ % N) + 1)}`));
  every(12, () => get('/cmux/notifications'));
  // Story G (mini shape): Claude runs in tmux sessions attached by cmux panes (each session's CMUX_SURFACE_ID names its
  // surface), so an opened/scrolled pane reads its history through the hosted tmux socket. 6/min with 3-4 clients.
  every(6, () => get(`/cmux/history?surface=${sid((k++ % N) + 1)}&rows=200`));
  every(8, () => get('/cmux/chrome-prompt'));
  every(20, () => { for (let i = 1; i <= 4; i++) {   // live output on 4 panes
    fs.appendFileSync(tfile(i), JSON.stringify({ type: 'assistant', cwd: '/w', sessionId: tsid(i), timestamp: new Date().toISOString(), message: { role: 'assistant', content: [{ type: 'text', text: 'step' }] } }) + '\n');
    fs.appendFileSync(evFile(), stopEv(i, Date.now()));
  } });
  await new Promise((r) => setTimeout(r, seconds * 1000));
  const end = await snap(); const mins = (Date.now() - t0) / 60000;
  for (const t of timers) clearInterval(t); for (const a of aborts) a.abort();
  const rows = Object.keys(end).map((key) => [key, Math.round((end[key] - (t0snap[key] || 0)) / mins)]).filter((r) => r[1] > 0).sort((a, b) => b[1] - a[1]);
  const byCmd = {}; for (const [key, v] of rows) { const c = key.split(' ')[0]; byCmd[c] = (byCmd[c] || 0) + v; }
  const total = rows.reduce((a, r) => a + r[1], 0);
  console.log(JSON.stringify({ runtime: rt, perMin: byCmd, total }));
  for (const [key, v] of rows) console.log(String(v).padStart(5), key);
  child.kill('SIGTERM'); setTimeout(() => process.exit(0), 300);
})().catch((e) => { console.error(String(e).slice(0, 2000)); child.kill('SIGKILL'); process.exit(1); });
