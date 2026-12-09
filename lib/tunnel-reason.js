'use strict';
// k37: the tunnel agent (hyprmux-runtime tunnel → cloudflared) says why it starts and why it stops, in core.log
// (the native Bridge's log, same line format as CoreLog: "<ISO8601 seconds>Z <event> k=v ..."). Before this its
// own stop paths wrote only to a stderr launchd discards, so a cloudflared "graceful shutdown due to signal
// terminated" had no visible sender.
//
// Start reason: each stop writes its reason to a marker file; the next start reads and removes it.
// prev=none = the previous run ended without saying why (SIGKILL, crash, reboot) or this is the first start.
const fs = require('fs');
const path = require('path');

function safe(v) {
  const kept = String(v).replace(/[^A-Za-z0-9._-]/g, '').slice(0, 64);
  return kept || 'unknown';
}

function line(event, fields, at = new Date()) {
  let s = `${at.toISOString().replace(/\.\d{3}Z$/, 'Z')} ${event}`;
  for (const [k, v] of fields) if (v !== undefined && v !== null) s += ` ${k}=${safe(v)}`;
  return s + '\n';
}

/** Append one line to <logsDir>/core.log (0600). Never throws: logging must not stop the tunnel. */
function append(logsDir, event, fields, at) {
  try {
    fs.mkdirSync(logsDir, { recursive: true, mode: 0o700 });
    fs.appendFileSync(path.join(logsDir, 'core.log'), line(event, fields, at), { mode: 0o600 });
  } catch (_) {}
}

/** The previous run's stop reason (and remove it), 'none' when it left none. */
function takeLastStop(markerPath) {
  let prev = 'none';
  try { prev = fs.readFileSync(markerPath, 'utf8').trim() || 'none'; } catch (_) {}
  try { fs.unlinkSync(markerPath); } catch (_) {}
  return prev;
}

function recordStop(markerPath, reason) {
  try {
    fs.mkdirSync(path.dirname(markerPath), { recursive: true, mode: 0o700 });
    fs.writeFileSync(markerPath, `${safe(reason)}\n`, { mode: 0o600 });
  } catch (_) {}
}

module.exports = { line, append, takeLastStop, recordStop, safe };
