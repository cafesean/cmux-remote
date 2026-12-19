'use strict';
// RD-2 fit to this device (HMX-216 p57 § 6.3.1, RD2-c / RD2-e), Bridge side.
// - Watchdog: on helper exit and at Bridge start, when a journal is on disk, run
//   `hm-screen-stream --fit-restore <journal>` (RestoreDecision: owner alive + display online = wait; else replay
//   the saved layout and delete it; unreadable = discard + log, change nothing). Past fitRestoreTimeoutMs the
//   child is killed and `rd2-restore-failed` is logged (journal kept for the next pass).
// - Gate: `hm-screen-stream --fit-probe` once per Bridge run -> 'available' | 'unsupported' for /screen/info.
// - Request: the start op's fit object, only when the device pref fitToDevice is true (default false).
const fs = require('fs');
const { execFile } = require('child_process');
const cfg = require('../config/limits');

const JOURNAL_NAME = 'rd2-journal.json';

function createFitWatchdog(o = {}) {
  const log = o.log || ((m) => console.error(m));
  const exists = o.exists || ((p) => { try { return fs.statSync(p).isFile(); } catch (_) { return false; } });
  const run = o.execFile || execFile;
  const lookup = o.lookup || (() => ({ error: 'helper_missing' }));
  const timeoutMs = o.timeoutMs != null ? o.timeoutMs : cfg.get('screenFit', 'fitRestoreTimeoutMs');
  const journalPath = o.journalPath;
  let probed = null;
  let inFlight = null;

  function exec(args, ms) {
    return new Promise((resolve) => {
      const L = lookup();
      if (L.error) return resolve({ code: null, out: '', error: L.error });
      run(L.bin, args, { timeout: ms, killSignal: 'SIGKILL', encoding: 'utf8' }, (err, stdout) => {
        const code = err ? (typeof err.code === 'number' ? err.code : null) : 0;
        resolve({ code, out: String(stdout || ''), error: err && (err.killed || err.signal) ? 'timeout' : null });
      });
    });
  }

  // reason: 'helper_exit' | 'bridge_start'. -> 'none' | 'restored' | 'wait' | 'failed' (never rejects).
  function check(reason) {
    if (!journalPath || !exists(journalPath)) return Promise.resolve('none');
    if (inFlight) return inFlight;
    inFlight = exec(['--fit-restore', journalPath], timeoutMs).then((r) => {
      let outcome = null; try { outcome = JSON.parse(r.out.trim().split('\n').pop()).outcome; } catch (_) {}
      if (r.code === 0) { log(`rd2 watchdog ${reason} outcome=${outcome || 'ok'}`); return 'restored'; }
      if (r.code === 3) return 'wait';
      log(`rd2-restore-failed reason=${reason} cause=${r.error || 'exit_' + r.code}`);
      return 'failed';
    }).finally(() => { inFlight = null; });
    return inFlight;
  }

  // -> 'available' | 'unsupported', cached for this Bridge run (a macOS update restarts the Bridge).
  async function availability() {
    if (probed) return probed;
    const r = await exec(['--fit-probe'], timeoutMs);
    let v = null; try { v = JSON.parse(r.out.trim()).fit; } catch (_) {}
    probed = v === 'available' ? 'available' : 'unsupported';
    return probed;
  }

  // Start-op fit object, or null: a want (fitWant) + this Bridge's gate, journal and the LIMITS rows (Q3: the helper
  // has no size constants of its own and refuses a fit object without them).
  function finish(want) {
    if (!want || probed !== 'available' || !journalPath) return null;
    return { ...want, journal: journalPath, minShortEdgePt: cfg.get('screenFit', 'fitMinShortEdgePt'),
      maxLongEdgePt: cfg.get('screenFit', 'fitMaxLongEdgePt'), refreshHz: cfg.get('screenFit', 'fitRefreshHz') };
  }
  // dev = the device record (pairing), view = hello {ptsW, ptsH, scale}, serial per device (pairing.fitSerial).
  function request(dev, view, serial) { return finish(fitWant(dev, view, serial)); }

  return { check, availability, request, finish, get journalPath() { return journalPath; } };
}

const num = (v) => typeof v === 'number' && Number.isFinite(v);
const okPts = (v) => num(v) && v >= 1 && v <= 8192;   // = screen-ws LIMITS.MAX_DIM
const okScale = (v) => num(v) && v > 0 && v <= 8;
const okSerial = (v) => Number.isInteger(v) && v >= 1 && v <= 0xffffffff;

// Server side (holds the device record): the device's half of a fit, or null. Only when the device pref is on
// (absent = off), the hello carried usable points and the device has a serial (Q5, stored at first fit).
function fitWant(dev, view, serial) {
  if (!dev || dev.fitToDevice !== true || !view || !okPts(view.ptsW) || !okPts(view.ptsH) || !okSerial(serial)) return null;
  return { ptsW: view.ptsW, ptsH: view.ptsH, scale: okScale(view.scale) ? view.scale : 1, serial };
}
// Server -> Bridge on GET /cmux/screen/video: the want as query keys, and back. No keys = no fit.
function wantToQuery(want) {
  return want ? { fitW: String(want.ptsW), fitH: String(want.ptsH), fitScale: String(want.scale), fitSerial: String(want.serial) } : {};
}
function wantFromQuery(sp) {
  if (!sp.has('fitW')) return null;
  const w = Number(sp.get('fitW')), h = Number(sp.get('fitH')), sc = Number(sp.get('fitScale')), serial = Number(sp.get('fitSerial'));
  if (!okPts(w) || !okPts(h) || !okScale(sc) || !okSerial(serial)) return null;
  return { ptsW: w, ptsH: h, scale: sc, serial };
}

module.exports = { createFitWatchdog, JOURNAL_NAME, fitWant, wantToQuery, wantFromQuery };
