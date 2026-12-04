'use strict';
// HMX28-02: `kill -USR2 <bridge pid>` writes ONE heap snapshot of the Bridge daemon into the Bridge logs dir, so two
// snapshots taken minutes apart on a busy Mac can be diffed (scripts/heap-diff.mjs) to find what retains memory.
//
// - File: <logs dir>/heap-<ISO time, ':' -> '-'>.heapsnapshot, mode 0600 (umask 077 while writing, chmod after).
// - API: require('v8').writeHeapSnapshot(path). Node and Bun (1.3.x) both have it and both write the V8 JSON format.
// - Log: one line `heap-snapshot path=<basename> bytes=<n> ms=<n>`; never the contents, never the full path.
// - Refusals (`heap-snapshot skipped reason=...`): busy (a snapshot is being written) and limit (the logs dir already
//   holds HEAP_SNAPSHOT_MAX_FILES heap files; LIMITS heapSnapshot.maxFiles). No disk fill from repeated signals.
const fs = require('fs');
const os = require('os');
const path = require('path');
const limits = require('../config/limits');

const HEAP_SNAPSHOT_MAX_FILES = limits.get('heapSnapshot', 'maxFiles');
const FILE_RE = /^heap-.*\.heapsnapshot$/;

// Same dir as bridge.log: the HyprMux runtime sets HYPRMUX_LOGS_DIR (<state>/logs); a hand install logs through
// scripts/lib/cmux-launchd.sh (CMUX_REMOTE_LOG_DIR, default ~/Library/Logs/cmux-remote). Relative values are ignored.
function logsDir(env = process.env, homeDir = os.homedir()) {
  for (const k of ['HYPRMUX_LOGS_DIR', 'CMUX_REMOTE_LOG_DIR']) {
    const v = env[k];
    if (typeof v === 'string' && v.trim() && path.isAbsolute(v)) return v;
  }
  return path.join(homeDir, 'Library', 'Logs', 'cmux-remote');
}

function fileName(date) {
  return `heap-${date.toISOString().replace(/:/g, '-')}.heapsnapshot`;
}

function countHeapFiles(dir, fsImpl = fs) {
  try { return fsImpl.readdirSync(dir).filter((n) => FILE_RE.test(n)).length; } catch (e) { if (e && e.code === 'ENOENT') return 0; throw e; }
}

/**
 * opts.dir: target dir. opts.write(path) -> path (sync or async); default v8.writeHeapSnapshot.
 * opts.maxFiles: default HEAP_SNAPSHOT_MAX_FILES. opts.log: one-line logger. opts.now: () => Date.
 * take() resolves { ok: true, file, bytes, ms } or { ok: false, reason }.
 */
function createHeapSnapshotter(opts = {}) {
  const dir = opts.dir || logsDir();
  const write = opts.write || ((p) => require('v8').writeHeapSnapshot(p));
  const maxFiles = opts.maxFiles === undefined ? HEAP_SNAPSHOT_MAX_FILES : opts.maxFiles;
  const log = opts.log || ((m) => console.log(m));
  const now = opts.now || (() => new Date());
  const fsImpl = opts.fs || fs;
  let busy = false;

  const skip = (reason) => { log(`heap-snapshot skipped reason=${reason}`); return { ok: false, reason }; };

  async function take() {
    if (busy) return skip('busy');
    let n;
    try { n = countHeapFiles(dir, fsImpl); } catch (e) { return skip(`dir_unreadable:${(e && e.code) || 'error'}`); }
    if (n >= maxFiles) return skip('limit');
    busy = true;
    try {
      // Let the signal handler return first; a second signal arriving meanwhile is refused as busy.
      await new Promise((r) => setImmediate(r));
      fsImpl.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const file = path.join(dir, fileName(now()));
      const t0 = Date.now();
      const prevMask = process.umask(0o077);
      let out;
      try { out = await write(file); } finally { process.umask(prevMask); }
      const written = typeof out === 'string' && out ? out : file;
      fsImpl.chmodSync(written, 0o600);
      const bytes = fsImpl.statSync(written).size;
      const ms = Date.now() - t0;
      log(`heap-snapshot path=${path.basename(written)} bytes=${bytes} ms=${ms}`);
      return { ok: true, file: written, bytes, ms };
    } catch (e) {
      log(`heap-snapshot failed reason=${(e && e.code) || 'error'}`);
      return { ok: false, reason: 'failed' };
    } finally {
      busy = false;
    }
  }

  return { take, dir };
}

/** Installs the SIGUSR2 handler on proc (default process). Returns the snapshotter. */
function install(opts = {}) {
  const proc = opts.process || process;
  const snap = createHeapSnapshotter(opts);
  proc.on('SIGUSR2', () => { snap.take().catch(() => {}); });
  return snap;
}

module.exports = { install, createHeapSnapshotter, logsDir, fileName, countHeapFiles, HEAP_SNAPSHOT_MAX_FILES };
