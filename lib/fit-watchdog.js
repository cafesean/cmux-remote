'use strict';
// RD-2 fit to this device (HMX-216 p57 § 6.3.1, RD2-c / RD2-e), Bridge side.
// - Watchdog: on helper exit and at Bridge start, when a journal is on disk, run
//   `hm-screen-stream --fit-restore <journal>` (RestoreDecision: owner alive + display online = wait; else replay
//   the saved layout and delete it; unreadable = discard + log, change nothing). Past fitRestoreTimeoutMs the
//   child is killed and `rd2-restore-failed` is logged (journal kept for the next pass).
// - Gate: `hm-screen-stream --fit-probe` once per Bridge run (started at Bridge start, RD2-h) -> 'available' |
//   'unsupported' for /screen/info and the video open (finishReady waits for it, bounded).
// - Request: the start op's fit object when the hello asks (fit: true, an iPad) and the device pref fitToDevice is not
//   false (HMX-216 RD-FIT: absent = on); a device whose pref was set true by hand fits on any hello with points.
const fs = require('fs');
const path = require('path');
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
  // The journal's parent folder must exist before the helper writes it (a clean install has no ~/.config/cmux-remote;
  // the helper's write then fails and fit is refused). Made here, mode 0700, so every caller is covered. The journal
  // path itself never moves (a restore on an updated Mac must find an old journal). Failure = one log line, no fit.
  const mkdir = o.mkdir || ((d) => fs.mkdirSync(d, { recursive: true, mode: 0o700 }));
  let dirOk = !!journalPath;
  if (journalPath) {
    try { mkdir(path.dirname(journalPath)); } catch (e) {
      dirOk = false;
      log(`rd2 fit journal dir unavailable dir=${path.dirname(journalPath)} cause=${(e && e.code) || (e && e.message) || 'error'}`);
    }
  }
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

  // -> 'available' | 'unsupported', cached for this Bridge run (a macOS update restarts the Bridge). One probe in
  // flight at a time (Bridge start, /screen/info and a video open share it). RD2-h: a probe that timed out is
  // 'unsupported' for that caller but not cached, so the next caller probes again.
  let probing = null;
  function availability() {
    if (probed) return Promise.resolve(probed);
    if (probing) return probing;
    probing = exec(['--fit-probe'], timeoutMs).then((r) => {
      let v = null; try { v = JSON.parse(r.out.trim()).fit; } catch (_) {}
      const a = v === 'available' ? 'available' : 'unsupported';
      if (r.error !== 'timeout') probed = a;
      return a;
    }).finally(() => { probing = null; });
    return probing;
  }

  // Start-op fit object, or null: a want (fitWant) + this Bridge's gate, journal and the LIMITS rows (Q3: the helper
  // has no size constants of its own and refuses a fit object without them).
  function finish(want) {
    if (!want || probed !== 'available' || !journalPath || !dirOk) return null;
    return { ...want, journal: journalPath, minShortEdgePt: cfg.get('screenFit', 'fitMinShortEdgePt'),
      maxLongEdgePt: cfg.get('screenFit', 'fitMaxLongEdgePt'), refreshHz: cfg.get('screenFit', 'fitRefreshHz') };
  }
  // RD2-h: finish() for the video open. A want that arrives before the gate is known (no /screen/info yet, Bridge
  // start probe still running) waits for the probe, bounded by fitRestoreTimeoutMs, instead of dropping the fit.
  // No want, or the gate already known: answers at once, same as finish().
  function finishReady(want) {
    if (!want || probed || !journalPath) return Promise.resolve(finish(want));
    let t = null;
    const bound = new Promise((resolve) => { t = setTimeout(resolve, timeoutMs); });   // cleared on the probe answer
    return Promise.race([availability().catch(() => null), bound]).then(() => { clearTimeout(t); return finish(want); });
  }
  // dev = the device record (pairing), view = hello {ptsW, ptsH, scale}, serial per device (pairing.fitSerial).
  function request(dev, view, serial) { return finish(fitWant(dev, view, serial)); }

  return { check, availability, request, finish, finishReady, get journalPath() { return journalPath; } };
}

const num = (v) => typeof v === 'number' && Number.isFinite(v);
const okPts = (v) => num(v) && v >= 1 && v <= 8192;   // = screen-ws LIMITS.MAX_DIM
const okScale = (v) => num(v) && v > 0 && v <= 8;
const okSerial = (v) => Number.isInteger(v) && v >= 1 && v <= 0xffffffff;

// Server side (holds the device record): the device's half of a fit, or null. Only when the hello asked (fit: true) or the
// device pref was set true by hand, the pref is not false (absent = on), the hello carried usable points and the device has
// a serial (Q5, stored at first fit). HMX-216 RD-FIT: the pref used to default off and nothing set it, so no iPad ever fit.
function fitWant(dev, view, serial) {
  if (!dev || dev.fitToDevice === false || !view || !(dev.fitToDevice === true || view.fit === true) || !okPts(view.ptsW) || !okPts(view.ptsH) || !okSerial(serial)) return null;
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
