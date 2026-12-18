#!/usr/bin/env node
'use strict';
// HMX-216 diagnostic (read-only): for every cmux terminal surface where the Bridge finds a claude
// process, which step of the pane -> transcript join (sessions/join.js transcriptFor) works. A pane with
// claude in front and no join is drawn as a plain terminal (sessions/routes.js k171).
// Prints titles, booleans, entrypoint names and ids cut to 8 chars only: never argv, env or file text.
//
//   node scripts/diag-join.js            (run on the Mac whose panes look wrong)
const { execFileSync } = require('child_process');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const procs = require('../sessions/procs');
const join = require('../sessions/join');
const { latestSurfaceEvent } = require('../sessions/detect');

function tree() {
  const out = execFileSync(process.env.CMUX_BIN || 'cmux', ['tree', '--all', '--json', '--id-format', 'both'], { encoding: 'utf8', timeout: 15000 });
  const j = JSON.parse(out);
  const rows = [];
  for (const w of j.windows || []) for (const ws of w.workspaces || []) for (const p of ws.panes || []) for (const s of p.surfaces || []) {
    if (s.type && s.type !== 'terminal') continue;
    rows.push({ id: String(s.id || '').toUpperCase(), ref: s.ref, title: String(s.title || '').slice(0, 40) });
  }
  return rows;
}

// The first entrypoint value in the file's first 64 KB, or '-' (no row names one) / 'unreadable'.
async function headEntry(p) {
  let fh;
  try {
    fh = await fsp.open(p, 'r');
    const buf = Buffer.alloc(64 * 1024);
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    const m = /"entrypoint":"([a-z0-9_-]{1,20})"/.exec(buf.subarray(0, bytesRead).toString('utf8'));
    return m ? m[1] : '-';
  } catch (_) { return 'unreadable'; } finally { if (fh) await fh.close().catch(() => {}); }
}

const short = (s) => (s ? String(s).slice(0, 8) : '-');
// Program name only (basename of the first word, or of an interpreter's script): never the argv.
const prog = (args) => {
  const w = String(args || '').trim().split(/\s+/);
  const b = path.basename(w[0] || '');
  return /^(node|bun|python3?)$/.test(b) && w[1] ? `${b}:${path.basename(w.slice(1).find((x) => !x.startsWith('-')) || '')}` : b;
};
function startMs(pid) {
  try { return Date.parse(execFileSync('/bin/ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', timeout: 3000 }).trim()) || 0; } catch (_) { return 0; }
}
async function pidFile(pid) {
  try {
    const j = JSON.parse(await fsp.readFile(path.join(os.homedir(), '.claude', 'sessions', `${pid}.json`), 'utf8'));
    const at = Number(j.startedAt) || 0;
    const st = startMs(pid);
    return `file=y pidMatch=${Number(j.pid) === pid ? 'y' : 'n'} sess=${short(j.sessionId)} cwd=${typeof j.cwd === 'string' ? 'y' : 'n'} startedAt-procStart=${at && st ? Math.round((at - st) / 1000) + 's' : '?'}`;
  } catch (e) { return `file=${e && e.code === 'ENOENT' ? 'n' : 'unreadable'}`; }
}
// For a claude pane with no join: the found agent's ancestors and descendants, program names and pid-file
// state of every claude-kind process. Answers "which pid did the Bridge pick, and does it own a pid file".
async function explain(r, a) {
  const { kindOfCommand } = require('../sessions/detect');
  const snap = await procs.snapshot({});
  const t = snap.table;
  const up = [];
  for (let p = t.byPid.get(a.pid), n = 0; p && n < 6; p = t.byPid.get(p.ppid), n++) up.push(`${p.pid}:${prog(p.args)}`);
  console.log(`  ${short(r.id)} picked pid=${a.pid} prog=${prog(a.args)} ${await pidFile(a.pid)}`);
  console.log(`  ${short(r.id)} ancestors ${up.join(' <- ')}`);
  let level = [a.pid];
  for (let depth = 1; depth <= 4 && level.length; depth++) {
    const next = [];
    for (const pid of level) for (const c of t.kids.get(pid) || []) next.push(c);
    for (const c of next) {
      const p = t.byPid.get(c);
      const k = p && kindOfCommand(p.args);
      if (k === 'claude') console.log(`  ${short(r.id)} desc d${depth} pid=${c} prog=${prog(p.args)} ${await pidFile(c)}`);
    }
    level = next;
  }
}

(async () => {
  const home = os.homedir();
  const rows = tree();
  let agents = 0;
  let noJoin = 0;
  for (const r of rows) {
    let a = null;
    try { a = await procs.agentFor({ id: r.id }, {}); } catch (_) { a = 'error'; }
    if (a === 'error') { console.log(`${short(r.id)} ${String(r.ref || '').padEnd(14)} agentFor=error ${r.title}`); continue; }
    if (!a || a.kind !== 'claude') continue;
    agents++;
    const tp = a.transcriptPath || '';
    const pidFile = !!a.sessionId;
    const allowed = tp ? await join.isAllowedTranscriptPath(tp, {}) : false;
    let exists = false;
    try { exists = !!(tp && (await fsp.stat(tp)).isFile()); } catch (_) { exists = false; }
    const root = !tp ? '-' : tp.startsWith(path.join(home, '.claude') + path.sep) ? '~/.claude' : tp.includes('.claude-swap-backup') ? 'swap' : 'other';
    const entry = exists ? await headEntry(tp) : '-';
    let ev = null;
    try { ev = await latestSurfaceEvent({ id: r.id }, {}); } catch (_) { ev = null; }
    let j = null;
    try { j = await join.transcriptFor({ id: r.id }, { agentFor: (s) => procs.agentFor(s, {}) }); } catch (_) { j = null; }
    if (!j) noJoin++;
    if (!j || process.env.DIAG_EXPLAIN_ALL) await explain(r, a);
    console.log(`${short(r.id)} ${String(r.ref || '').padEnd(14)} pidFile=${pidFile ? 'y' : 'n'} sess=${short(a.sessionId)} root=${root} allowed=${allowed ? 'y' : 'n'} exists=${exists ? 'y' : 'n'} entry=${entry} event=${ev ? `${ev.event}/${short(ev.sessionId)}` : 'none'} join=${j ? `${j.via}/${short(j.sessionId)}` : 'NONE'} ${r.title}`);
  }
  console.log(`surfaces=${rows.length} claudeAgents=${agents} noJoin=${noJoin}`);
})().catch((e) => { console.error(`diag failed: ${(e && e.message) || e}`); process.exit(1); });
