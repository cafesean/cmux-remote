#!/usr/bin/env node
// hmx k254c — bench the sessions list build against the LOCAL cmux, read-only.
//
//   node scripts/bench-list-build.mjs [runs=20] [gapMs=1000]
//   CMUX_BIN=/path/to/cmux node scripts/bench-list-build.mjs 30
//
// Runs the real buildList (sessions/routes.js, GET /cmux/sessions with the snapshot loop off) N times,
// gapMs apart, on one routes instance (so the per-surface screen cache carries across builds, as in the
// bridge), and prints min/median/max of the build's `ms` and the median of every step from the
// `list-build ms=… steps=…` log line. It only runs read-only cmux commands (tree, list-notifications,
// rpc terminal.replay): it never sends keys, never writes a file, never prints screen or session text.
import { createRequire } from 'node:module';
import { execFile } from 'node:child_process';
import os from 'node:os';

const require = createRequire(import.meta.url);
const { createSessionRoutes } = require('../sessions/routes.js');

const RUNS = Number(process.argv[2]) || 20;
const GAP_MS = Number(process.argv[3]) || 1000;
const CMUX = process.env.CMUX_BIN || 'cmux';

const cmux = (args, timeout) => new Promise((resolve) => {
  execFile(CMUX, args, { timeout, maxBuffer: 64 * 1024 * 1024 }, (err, out) => resolve(err ? null : out));
});

async function loadTree() {
  const out = await cmux(['tree', '--all', '--json', '--id-format', 'both'], 12000);
  if (out == null) return null;
  let data;
  try { data = JSON.parse(out); } catch (_) { return null; }
  const workspaces = [];
  for (const win of data.windows || []) {
    for (const ws of win.workspaces || []) {
      const tabs = [];
      for (const pane of ws.panes || []) {
        for (const sf of pane.surfaces || []) {
          tabs.push({ id: sf.id || sf.ref, ref: sf.ref, title: (sf.title || sf.ref || '').trim(), type: sf.type || 'terminal' });
        }
      }
      workspaces.push({ ref: ws.ref, title: ws.title || ws.ref, tabs });
    }
  }
  return workspaces;
}

async function unreadBySurface() {
  const out = await cmux(['list-notifications', '--json'], 4000);
  let list = [];
  try { list = JSON.parse(out || '[]'); } catch (_) { list = []; }
  const by = new Map();
  for (const n of Array.isArray(list) ? list : []) if (n && !n.is_read && n.surface_id) by.set(n.surface_id, {});
  return by;
}

// Same grid shape the bridge's gridPayload hands the choice reader (no scrollback cut needed for timing).
async function readGrid(surface) {
  const out = await cmux(['rpc', 'terminal.replay', JSON.stringify({ surface_id: surface })], 4000);
  if (out == null) return null;
  try {
    const d = JSON.parse(out);
    const rg = d && d.render_grid;
    if (!rg || !Array.isArray(rg.row_spans)) return null;
    const sb = rg.scrollback_rows || 0;
    const spans = [...(rg.scrollback_spans || []), ...rg.row_spans.map((s) => ({ ...s, row: s.row + sb }))];
    return { seq: d.seq, grid: { columns: rg.columns, rows: sb + (rg.rows || 0), styles: rg.styles || [], spans, cursor: rg.cursor } };
  } catch (_) { return null; }
}

const lines = [];
const routes = createSessionRoutes({
  machineId: 'bench', backend: 'cmux', home: os.homedir(), listSnapshotMs: 0,
  log: (s) => { if (s.startsWith('list-build ')) lines.push(s); },
  loadTree, unreadBySurface, readGrid,
});
const build = () => new Promise((resolve) => {
  const res = { writeHead() {}, end: () => resolve() };
  routes.handle({ method: 'GET', headers: {} }, res, new URL('http://bench.example.test/cmux/sessions'));
});

const median = (a) => { const s = [...a].sort((x, y) => x - y); const m = s.length >> 1; return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2); };
for (let i = 0; i < RUNS; i++) {
  await build();
  process.stderr.write(`\r${i + 1}/${RUNS}`);
  if (i < RUNS - 1) await new Promise((r) => setTimeout(r, GAP_MS));
}
process.stderr.write('\n');

const ms = [];
const steps = {};
let sessions = 0;
for (const l of lines) {
  const m = /^list-build ms=(\d+) steps=(\S*) sessions=(\d+)/.exec(l);
  if (!m) continue;
  ms.push(Number(m[1]));
  sessions = Number(m[3]);
  for (const kv of m[2].split(',').filter(Boolean)) {
    const [k, v] = kv.split(':');
    (steps[k] = steps[k] || []).push(Number(v));
  }
}
if (!ms.length) { console.log('no list-build lines (is cmux reachable? set CMUX_BIN)'); process.exit(1); }
console.log(`builds=${ms.length} sessions=${sessions} ms min=${Math.min(...ms)} median=${median(ms)} max=${Math.max(...ms)}`);
console.log(`step medians: ${Object.entries(steps).map(([k, v]) => `${k}=${median(v)}`).join(' ')}`);
