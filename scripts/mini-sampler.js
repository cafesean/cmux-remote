'use strict';
// HMXL-009 (p49 sec 6): read-only before/after sampler for a release. Reads bridge.log lines the Bridge already
// writes (`mem ... spawns= spawnsBy= streams= inflightOld=` once a minute, `list-build ms=...` per build) plus the
// load average, prints a table, and exits 1 when spawns/min or list-builds/min exceed config/limits.js releaseGate.
// It never touches the Bridge, a socket or a session; it only reads the log file.
//
//   node scripts/mini-sampler.js --log <bridge.log> [--minutes 30] [--label before|after] [--save <dir>]
//        [--compare <before.json>] [--watch] [--end <ISO time>]
//   --minutes N   window length (default releaseGate.defaultMinutes); first releaseGate.warmupMin minutes dropped
//   --end T       window ends at T (default: the last timestamp in the log, so a finished run can be re-read)
//   --watch       wait N minutes first (live run), then read the window ending now
//   --save DIR    write <label>.json (numbers only, no session text); --compare prints before | after columns
// Exit: 0 gates pass, 1 a gate exceeded, 2 bad usage or no data in the window.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { LIMITS } = require('../config/limits');

const TS = /^(\d{4}-\d{2}-\d{2}T[\d:.]+Z)\s+(.*)$/;

function pct(sorted, p) {
  if (!sorted.length) return null;
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
}
function sumCounts(csv) {          // "cmux:3,tmux:4" -> 7 ; "-" or "" -> 0
  let n = 0;
  for (const part of (csv || '').split(',')) {
    const m = /:(\d+)$/.exec(part.trim());
    if (m) n += Number(m[1]);
  }
  return n;
}
function field(line, name) {
  const m = new RegExp('(?:^| )' + name + '=(\\S*)').exec(line);
  return m ? m[1] : null;
}
function parseLog(text) {
  const rows = [];
  for (const raw of text.split('\n')) {
    const m = TS.exec(raw);
    if (!m) continue;
    const t = Date.parse(m[1]);
    if (Number.isNaN(t)) continue;
    rows.push({ t, line: m[2] });
  }
  return rows;
}

function analyze(rows, { minutes, warmupMin, endMs }) {
  if (!rows.length) return null;
  const end = endMs == null ? rows[rows.length - 1].t : endMs;
  const start = end - minutes * 60000;
  const from = start + warmupMin * 60000;
  const win = rows.filter((r) => r.t > from && r.t <= end);
  const spanMin = Math.max((end - from) / 60000, 1e-9);
  let spawns = 0, memLines = 0, builds = 0, treeReadsFirst = null, treeReadsLast = null;
  const ms = [], streams = [], inflightOld = [], spawnsBy = new Map();
  for (const { line } of win) {
    if (line.startsWith('mem ')) {
      memLines++;
      spawns += sumCounts(field(line, 'spawns'));
      const s = Number(field(line, 'streams')); if (Number.isFinite(s)) streams.push(s);
      const io = field(line, 'inflightOld');
      inflightOld.push(io && io !== '-' ? io.split(',').length : 0);
      for (const part of (field(line, 'spawnsBy') || '').split(',')) {
        const m = /^(.*):(\d+)$/.exec(part);
        if (m) spawnsBy.set(m[1], (spawnsBy.get(m[1]) || 0) + Number(m[2]));
      }
    } else if (line.startsWith('list-build ')) {
      builds++;
      const m = /^list-build ms=(\d+)/.exec(line); if (m) ms.push(Number(m[1]));
      const tr = Number(field(line, 'treeReads'));
      if (Number.isFinite(tr)) { if (treeReadsFirst == null) treeReadsFirst = tr; treeReadsLast = tr; }
    }
  }
  ms.sort((a, b) => a - b);
  const top = [...spawnsBy.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([k, v]) => `${k}:${v}`).join(' ');
  return {
    windowMin: Number(spanMin.toFixed(2)), memLines, lines: win.length,
    spawnsPerMin: Number((spawns / spanMin).toFixed(1)),
    listBuildsPerMin: Number((builds / spanMin).toFixed(2)),
    listBuildMsP50: pct(ms, 50), listBuildMsMax: ms.length ? ms[ms.length - 1] : null,
    treeReadsDelta: treeReadsFirst == null ? null : treeReadsLast - treeReadsFirst,
    streamsMax: streams.length ? Math.max(...streams) : null,
    inflightOldMax: inflightOld.length ? Math.max(...inflightOld) : null,
    spawnsByTop: top || null,
  };
}

function gate(r, g = LIMITS.releaseGate) {
  const fails = [];
  if (r.spawnsPerMin > g.spawnsPerMin) fails.push(`spawns/min ${r.spawnsPerMin} > ${g.spawnsPerMin}`);
  if (r.listBuildsPerMin > g.listBuildsPerMin) fails.push(`list-build/min ${r.listBuildsPerMin} > ${g.listBuildsPerMin}`);
  return fails;
}

const ROWS = [
  ['window min', 'windowMin'], ['mem lines', 'memLines'], ['spawns/min', 'spawnsPerMin'],
  ['list-build/min', 'listBuildsPerMin'], ['list-build ms p50', 'listBuildMsP50'], ['list-build ms max', 'listBuildMsMax'],
  ['treeReads delta', 'treeReadsDelta'], ['streams max', 'streamsMax'], ['inflightOld max', 'inflightOldMax'],
  ['top spawn sites', 'spawnsByTop'],
];
function table(after, before, load) {
  const cell = (r, k) => (r == null || r[k] == null ? '-' : String(r[k]));
  const out = [before ? 'metric | before | after' : 'metric | value'];
  for (const [label, k] of ROWS) out.push(before ? `${label} | ${cell(before, k)} | ${cell(after, k)}` : `${label} | ${cell(after, k)}`);
  out.push(`load avg (1/5/15, at read) | ${load.map((x) => x.toFixed(2)).join(' ')}`);
  return out.join('\n');
}

function parseArgs(argv) {
  const a = { minutes: LIMITS.releaseGate.defaultMinutes };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k === '--watch') a.watch = true;
    else if (['--log', '--minutes', '--label', '--save', '--compare', '--end'].includes(k)) a[k.slice(2)] = argv[++i];
    else return { error: `unknown arg ${k}` };
  }
  a.minutes = Number(a.minutes);
  if (!a.log || !(a.minutes > LIMITS.releaseGate.warmupMin)) return { error: `need --log and --minutes > ${LIMITS.releaseGate.warmupMin}` };
  return a;
}

async function main(argv, out = console.log) {
  const a = parseArgs(argv);
  if (a.error) { console.error(a.error); return 2; }
  if (a.watch) await new Promise((r) => setTimeout(r, a.minutes * 60000));
  let text;
  try { text = fs.readFileSync(a.log, 'utf8'); } catch (e) { console.error(`cannot read log: ${e.code || e.message}`); return 2; }
  const endMs = a.end ? Date.parse(a.end) : (a.watch ? Date.now() : null);
  const res = analyze(parseLog(text), { minutes: a.minutes, warmupMin: LIMITS.releaseGate.warmupMin, endMs });
  if (!res || res.lines === 0) { console.error('no log lines in the window'); return 2; }
  const load = os.loadavg();
  let before = null;
  if (a.compare) {
    try { before = JSON.parse(fs.readFileSync(a.compare, 'utf8')).result; } catch (e) { console.error('cannot read --compare file'); return 2; }
  }
  out(table(res, before, load));
  if (a.save) {
    fs.mkdirSync(a.save, { recursive: true });
    fs.writeFileSync(path.join(a.save, `${a.label || 'run'}.json`), JSON.stringify({ label: a.label || 'run', load, result: res }, null, 2));
  }
  const fails = gate(res);
  out(fails.length ? `GATE FAIL: ${fails.join('; ')}` : 'GATE PASS');
  return fails.length ? 1 : 0;
}

if (require.main === module) main(process.argv.slice(2)).then((c) => process.exit(c));
module.exports = { parseLog, analyze, gate, table, main, sumCounts };
