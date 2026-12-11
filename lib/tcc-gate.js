'use strict';
// tcc-gate.js — p56 S4c. No macOS privacy (TCC) prompt before the Bridge setup checklist asks for it.
//
// On a fresh Mac the runtime's own background work raised prompts at first launch, on top of the setup
// window: the 8 s Chrome "Allow remote debugging?" poll (osascript -> System Events = Automation prompt,
// and UI scripting needs Accessibility), and the start-up 1x1 capture probe (screencapture = Screen
// Recording prompt; after a reboot macOS 15 also asks to "bypass the system private window picker" for
// any legacy capture). Rule: BACKGROUND work that can raise a prompt runs only once its grant is KNOWN
// granted, read without prompting (rd-setup's read-only probe: CGPreflightScreenCaptureAccess, the
// window-name truth, AXIsProcessTrusted). Unknown grant = skip and log once. A viewer asking for the
// screen still captures on an unknown grant (D253 keeps only KNOWN missing off).

// Row of rd-setup's cached status -> true | false | null (unknown / no probe yet).
function permOf(status, id) {
  const p = status && Array.isArray(status.perms) ? status.perms.find((x) => x && x.id === id) : null;
  return p ? !!p.granted : null;
}

// Screen Recording per the window-name ground truth only (D189b): the preflight alone can lie.
function screenTruth(status) {
  const p = status && Array.isArray(status.perms) ? status.perms.find((x) => x && x.id === 'screen-recording') : null;
  return p && p.source === 'truth' ? !!p.granted : null;
}

// Background capture (start-up probe, dialog OCR on a server poll): only when Screen Recording is KNOWN granted.
const backgroundCaptureAllowed = (truth) => truth === true;

// One log line per reason change, never per poll.
function onceLogger(log) {
  let last = null;
  return (reason, msg) => { if (reason !== last) { last = reason; if (reason) log(msg); } };
}

// Chrome "Allow remote debugging?" scan gate. Scan only when
//   1. Accessibility is KNOWN granted (rd-setup probe; null = no probe yet -> kick one, skip), and
//   2. a window of the Chrome app is on screen (CGWindowList owner names: no Apple event, no prompt).
// Automation of System Events cannot be read from JXA without asking, so (2) keeps the osascript ->
// System Events run off a Mac that has no Chrome dialog to answer; on a Mac where Chrome is open and
// Accessibility already granted the checklist is past that row.
// axStatus() -> rd-setup cached status | null; refresh() kicks a read-only probe; chromeOnScreen() -> Promise<bool|null>.
function createChromePromptGate({ axStatus, refresh = () => {}, chromeOnScreen, log = console.log }) {
  const note = onceLogger(log);
  return async function gate() {
    let s = null; try { s = axStatus(); } catch (_) {}
    const ax = permOf(s, 'accessibility');
    if (ax !== true) {
      if (ax === null) { try { refresh(); } catch (_) {} }
      const reason = ax === null ? 'grant_unknown' : 'no_accessibility';
      note(reason, `chrome-prompt: not scanning, Accessibility ${ax === null ? 'unknown' : 'not granted'} (no System Events run until it is)`);
      return { ok: false, reason };
    }
    let on = null; try { on = await chromeOnScreen(); } catch (_) {}
    if (on !== true) { note('no_chrome', 'chrome-prompt: not scanning, no Chrome window on screen'); return { ok: false, reason: 'no_chrome' }; }
    note(null);
    return { ok: true };
  };
}

// JXA: is any on-screen window owned by an app whose name starts with argv[0]? Owner names need no grant.
const JXA_OWNER = `ObjC.import('CoreGraphics');
function run(argv){var p=argv[0]||'Google Chrome',w=ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo(1,0)))||[];
for(var i=0;i<w.length;i++){var o=w[i].kCGWindowOwnerName;if(o&&o.indexOf(p)===0)return 'yes';}return 'no';}`;
function chromeOnScreen({ app = process.env.CHROME_PROMPT_APP || 'Google Chrome', env, osa = '/usr/bin/osascript', timeout = 4000 } = {}) {
  const { execFile } = require('child_process');
  return new Promise((resolve) => {
    execFile(osa, ['-l', 'JavaScript', '-e', JXA_OWNER, app], { timeout, env }, (err, stdout) => {
      if (err) return resolve(null);
      const v = String(stdout).trim();
      resolve(v === 'yes' ? true : v === 'no' ? false : null);
    });
  });
}

module.exports = { permOf, screenTruth, backgroundCaptureAllowed, onceLogger, createChromePromptGate, chromeOnScreen, JXA_OWNER };
