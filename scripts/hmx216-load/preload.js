'use strict';
// HMX216 round 2 proof only (never loaded in production): attribute every child_process spawn of a bridge.js
// child to its caller (first repo frame, file:line) + command + subcommand. osascript is counted, never run.
// Counts are written as JSON to HMX_CALLERS_OUT on SIGUSR2 and on exit.
const cp = require('child_process');
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..', '..');
const counts = new Map();
Error.stackTraceLimit = 40;
function caller() {
  const st = String(new Error().stack).split('\n').slice(2); const out = [];
  for (const l of st) {
    const m = /\(?(\/[^():]+):(\d+):\d+\)?\s*$/.exec(l);
    if (!m) continue;
    const f = m[1];
    if (!f.startsWith(ROOT) || f.includes('/scripts/hmx216-load/') || f.endsWith('lib/mem-attribution.js')) continue;
    out.push(`${path.relative(ROOT, f)}:${m[2]}`);
    if (out.length === 3) break;
  }
  return out.join('<') || '?';
}
function sub(args) {
  const a = Array.isArray(args) ? args.slice() : [];
  while (a.length && /^-/.test(String(a[0]))) { const f = a.shift(); if (f === '-S' || f === '-L') a.shift(); }
  if (a[0] === 'rpc') return `rpc ${a[1]}`;
  return String(a[0] || '').slice(0, 24);
}
for (const name of ['execFile', 'spawn']) {
  const orig = cp[name];
  cp[name] = function (cmd, args, ...rest) {
    const base = path.basename(String(cmd));
    const key = `${base === path.basename(process.env.CMUX_BIN || 'cmux') ? 'cmux' : base} ${sub(args)} @ ${caller()}`;
    counts.set(key, (counts.get(key) || 0) + 1);
    if (cmd === '/bin/ps' && process.env.HMX_FAKE_PS) return orig.call(this, process.env.HMX_FAKE_PS, args, ...rest);
    if (base === 'osascript' || base === 'screencapture') return orig.call(this, '/usr/bin/true', [], ...rest.filter((x) => typeof x === 'object' || typeof x === 'function'));
    return orig.call(this, cmd, args, ...rest);
  };
}
function dump() { try { fs.writeFileSync(process.env.HMX_CALLERS_OUT, JSON.stringify(Object.fromEntries(counts))); } catch (_) {} }
process.on('SIGUSR2', dump);
process.on('exit', dump);
