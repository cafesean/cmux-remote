#!/usr/bin/env node
'use strict';
// The thing a Claude Code hook actually invokes. Reads the hook payload on stdin, appends one
// normalized NDJSON line to ~/.radar/events/<UTC-day>.ndjson, exits.
//
// This process runs INSIDE the operator's every Claude session, on Notification / UserPromptSubmit / Stop.
// That makes two rules absolute:
//
//   1. IT NEVER FAILS LOUDLY. Every path exits 0 with empty stdout. A hook that writes to stdout can
//      inject text into the session; a hook that exits non-zero can surface an error banner (and on
//      a decision hook like PermissionRequest, interfere with the permission flow itself). Radar is
//      an observer. An observer that can break the thing it observes is a defect, not a feature.
//   2. IT IS FAST AND BOUNDED. stdin is capped, the write is a single append, and pruning only runs
//      when the day rolls over (a readdir on every keystroke-adjacent hook would be silly).
//
// Install is human-gated — see radar/HOOK-INSTALL.md for the verbatim settings.json entries.
//
// Env:
//   RADAR_DIR   override ~/.radar (used by the tests)
//   RADAR_HOOK_DEBUG=1   write failures to ~/.radar/hook-receiver.log instead of swallowing them
const fs = require('fs');
const path = require('path');
const { appendEventSync, defaultRadarDir, eventsDir, pruneEvents, utcDay } = require('./eventlog');

const STDIN_CAP = 256 * 1024;   // hook payloads are small; tool_input on a big file is not

function debug(msg) {
  if (process.env.RADAR_HOOK_DEBUG !== '1') return;
  try {
    const dir = defaultRadarDir();
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, 'hook-receiver.log'), `${new Date().toISOString()} ${msg}\n`, 'utf8');
  } catch (_) { /* even the debug path stays silent */ }
}

// Prune at most once per UTC day, tracked by a stamp file. The receiver is the only process
// guaranteed to run on every machine that produces events, so it is the right place to do it —
// but it must cost nothing on the 99.9% of invocations where there is nothing to delete.
function maybePrune(radarDir, now) {
  const stamp = path.join(radarDir, '.events-pruned');
  const today = utcDay(now);
  try {
    if (fs.readFileSync(stamp, 'utf8').trim() === today) return;
  } catch (_) { /* missing stamp = first run today */ }
  try { fs.mkdirSync(radarDir, { recursive: true }); fs.writeFileSync(stamp, today, 'utf8'); } catch (_) { return; }
  pruneEvents({ eventsDir: eventsDir(radarDir), now }).catch((e) => debug(`prune: ${e && e.message}`));
}

// cmux exports the hosting tab's identity into every process it launches, so a hook fired by a
// session running in a cmux tab inherits it. Reading it here is the difference between Jump knowing
// the tab and Jump guessing from a cwd that three workspaces share. Empty for a session started
// outside cmux — recorded as absent, never faked.
//
// A session in a pane of cmux-remote's headless tmux backend (p18) has no CMUX_* ids, but tmux gives
// every pane TMUX_PANE=%N and the bridge puts CMUX_TMUX_EPOCH in the tmux server's environment. The
// two mint exactly the tab id the bridge's tree reports for that pane — pure arithmetic, no spawn.
// A real CMUX_SURFACE_ID still wins, so tmux running inside a cmux tab keeps the cmux identity.
function cmuxIdentity(env) {
  const e = env || {};
  const pick = (...names) => {
    for (const n of names) { const v = e[n]; if (typeof v === 'string' && v.trim()) return v.trim(); }
    return '';
  };
  let surfaceId = pick('CMUX_SURFACE_ID', 'SUPACODE_SURFACE_ID', 'CMUX_PANEL_ID');
  // DORMANT: radar is not supported on the tmux backend (owner, p18), so nothing acts on this id.
  if (!surfaceId) {
    try { surfaceId = require('../lib/tmux-ids').surfaceFromEnv(e); } catch (err) { debug(`tmux identity: ${err && err.message}`); }
  }
  return {
    surfaceId,
    tabId: pick('CMUX_TAB_ID', 'SUPACODE_TAB_ID'),
    workspaceId: pick('CMUX_WORKSPACE_ID', 'SUPACODE_WORKTREE_ID'),
  };
}

// p41 D280: no cmux surface id (a tmux-hosted claude after a cmux.app restart keeps its launch env):
// the tmux pane and socket it runs in, straight from the env (no spawn). The bridge maps the pane to its
// tmux session and that session to the cmux pane showing it (sessions/detect.js latestSurfaceEvent).
function tmuxPaneOf(e) {
  const pane = typeof e.TMUX_PANE === 'string' ? e.TMUX_PANE.trim() : '';
  const socket = String(e.TMUX || '').split(',')[0].trim();
  return /^%\d+$/.test(pane) && socket ? { tmuxPane: pane, tmuxSocket: socket } : {};
}

// HMX-216 pwfix: the claude that fired this hook, so the bridge can tell a live session's event from history
// (sessions/procs.js hookEventLive). Nothing is spawned, as this runs inside every session: our parent counts only when it
// is a claude Claude Code itself names, i.e. it holds a ~/.claude/sessions/<pid>.json (or the one of its
// CLAUDE_CONFIG_DIR, a cswap account). A shell between us and claude, or no pid file: null, nothing recorded,
// and the bridge falls back on the pid files for the event's session.
function claudePidOf(ppid, opts) {
  const o = opts || {};
  const pid = Number(ppid);
  if (!Number.isInteger(pid) || pid <= 1) return null;
  const env = o.env || process.env;
  const home = o.home || require('os').homedir();
  const dirs = [env.CLAUDE_CONFIG_DIR, path.join(home, '.claude')].filter((d) => typeof d === 'string' && d.trim());
  for (const d of dirs) {
    try { if (fs.statSync(path.join(d.trim(), 'sessions', `${pid}.json`)).isFile()) return pid; } catch (_) { /* not this dir */ }
  }
  return null;
}

function handle(text) {
  let payload;
  try { payload = JSON.parse(text || '{}'); } catch (e) { return debug(`bad stdin json: ${e.message}`); }
  // Hook payload first, environment second: a payload that already names a surface wins, so a
  // replayed or forwarded event is never relabelled with THIS process's tab.
  const ident = cmuxIdentity(process.env);
  for (const k of ['surfaceId', 'tabId', 'workspaceId']) {
    if (ident[k] && !payload[k] && !payload[k === 'surfaceId' ? 'surface_id' : k === 'tabId' ? 'tab_id' : 'workspace_id']) payload[k] = ident[k];
  }
  const tp = ident.surfaceId ? {} : tmuxPaneOf(process.env);   // D280
  if (tp.tmuxPane && !payload.surfaceId && !payload.surface_id && !payload.tmuxPane) { payload.tmuxPane = tp.tmuxPane; payload.tmuxSocket = tp.tmuxSocket; }
  if (payload.claudePid == null) {
    try { const cp = claudePidOf(process.ppid); if (cp) payload.claudePid = cp; } catch (e) { debug(`claude pid: ${e && e.message}`); }
  }
  const now = Date.now();
  const radarDir = defaultRadarDir();
  try {
    const ev = appendEventSync(radarDir, payload, now);
    if (!ev) return debug(`payload lacked session_id/hook_event_name: ${text.slice(0, 200)}`);
  } catch (e) {
    return debug(`append: ${e && e.message}`);
  }
  maybePrune(radarDir, now);
}

function main() {
  let buf = '';
  let over = false;
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (c) => {
    if (over) return;
    buf += c;
    if (buf.length > STDIN_CAP) { over = true; buf = ''; debug('stdin over cap; dropped'); }
  });
  process.stdin.on('error', (e) => debug(`stdin: ${e && e.message}`));
  process.stdin.on('end', () => { if (!over) { try { handle(buf); } catch (e) { debug(`handle: ${e && e.message}`); } } });
}

if (require.main === module) {
  // Belt and braces: whatever happens above, this process exits 0 and prints nothing.
  process.on('uncaughtException', (e) => { debug(`uncaught: ${e && e.message}`); process.exit(0); });
  process.on('unhandledRejection', (e) => { debug(`unhandled: ${e && e.message}`); });
  process.exitCode = 0;
  main();
}

module.exports = { handle, maybePrune, cmuxIdentity, tmuxPaneOf, claudePidOf, STDIN_CAP };
