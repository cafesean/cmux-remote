#!/usr/bin/env node
'use strict';
// HMX-216 RD2-g reopen check (p57 § 6.3.2: a fit stays one helper / one display; an open on the fitted display attaches
// to the helper that owns the fit). Opens viewer 1 with fit on display 1, opens viewer 2 on display 1 while the fit runs,
// then reads what the Bridge wrote to bridge.log during the run.
//
//   PASS (exit 0)          the attach-to-fit-owner line, a fit that started, no 'rd2 fit refused', one helper at most,
//                          video to both viewers (when the viewers ran)
//   FAIL (exit 1)          any of those missing; the lines are printed
//   INCONCLUSIVE (exit 2)  the fix was not exercised (viewer 2 refused by the server, no fit started, viewer 1 never
//                          welcomed); says why
//
// Modes
//   live     node scripts/rd2g-reopen-check.js                 env below; run on the Mac whose Bridge is under test
//   stub     node scripts/rd2g-reopen-check.js --stub [--two-devices] [--base <lib/x.js>] [--screens live|once]
//            in-process: the real lib/screen-ws.js + lib/ws.js + lib/screen-stream.js (or --base, an older copy that
//            lives in lib/), a fake helper and a fake Mac whose display 1 is the virtual display while a fit runs.
//            --screens: the helper's display list. live (default) = the helper as fixed (read from CoreGraphics on
//            every start); once = the 0.6.71 helper (NSScreen list as at process start: it never sees the virtual
//            display it made, answers display_gone, never 'started'). Bridge 0.6.71 = --base <760bf0e copy> --screens once
//   judge    node scripts/rd2g-reopen-check.js --judge <bridge.log excerpt>   (fixtures: test/fixtures/rd2g-reopen/fixed.txt, old.txt)
//
// Live env (credentials are never printed or logged):
//   HMX_SERVER       server base URL, http(s)://... (the viewer socket is <server>/api/cmux/screen/ws)
//   HMX_MACHINE      machine id of the Mac under test
//   HMX_V1_KEY       viewer 1 paired device key (the iPad that asks for fit)
//   HMX_V2_KEY       viewer 2 paired device key; absent = HMX_V1_KEY (the same device reopening)
//   HMX_V1_DEVICE    viewer 1 app install id (?device=), optional;  HMX_V2_DEVICE  same for viewer 2
//   HMX_V1_PTS       viewer 1 surface WxH@scale, default 1194x834@2 (an 11-inch iPad), sent with fit:true
//   HMX_V2_PTS       viewer 2 surface, default 393x852@3;  HMX_V2_FIT=1 sends fit:true for viewer 2 too (default 0;
//                    1 when HMX_V2_KEY is absent, since the same iPad reopens with its own ask)
//   HMX_HOLD_S       whole run, default 150;  HMX_V2_AT_S  viewer 2 opens at, default 30;  HMX_SETTLE_S  default 3
//   HMX_BRIDGE_LOG   default ~/Library/Application Support/HyprMux/logs/bridge.log
//   HMX_HELPER_COUNT 0 skips the pgrep count of hm-screen-stream processes (default on)
//
// Note (screen-ws § 13.0): the server holds ONE video viewer per machine. A second, different device is refused with
// Fallback{viewers} and never reaches the Bridge, so it cannot exercise this fix: that run ends INCONCLUSIVE. A second
// open from the SAME device replaces its viewer; that reopen (viewer 1 replaced at HMX_V2_AT_S) is the path the owner hit.
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { execFile } = require('child_process');
const { EventEmitter } = require('events');
const { PassThrough } = require('stream');

const WS_PATH = '/api/cmux/screen/ws';
const HELPER_BIN = 'hm-screen-stream';
const T_VIDEO = 1, T_META = 5;
const HEADER = 42;
const PING_MS = 1000;            // the app pings every 1 s (screen-ws SILENT_MS closes a quiet socket)
const HELPER_SAMPLE_MS = 2000;
const EVIDENCE_MAX = 40;
const DEF = { holdS: 150, v2AtS: 30, settleS: 3, v1Pts: '1194x834@2', v2Pts: '393x852@3' };
const STUB = { holdMs: 2500, v2AtMs: 500, settleMs: 300, physId: 5, virtId: 66, helperStartMs: 20 };   // a real helper answers its start op later, never inside the write

const RE = {
  attach: /screen-stream: display (\d+) is the fitted display of helper (\d+), attaching there/,
  refused: /rd2 fit refused\b/,
  fitStart: /rd2 fit start id=(\d+)/,
  evidence: /screen-stream:|rd2[ -]|screen-input: (control|refused)/,
};

// ---- judge: bridge.log lines of the run (+ what the viewers saw, when known) -> verdict ----
function judge(lines, run = {}) {
  const attach = lines.filter((l) => RE.attach.test(l));
  const refused = lines.filter((l) => RE.refused.test(l));
  const fitStarts = lines.filter((l) => RE.fitStart.test(l));
  const fitIds = [...new Set(fitStarts.map((l) => l.match(RE.fitStart)[1]))];
  const evidence = lines.filter((l) => RE.evidence.test(l)).slice(-EVIDENCE_MAX);
  const why = [], open = [];
  if (run.v2 && run.v2.fallback === 'viewers') open.push('viewer 2 refused by the server (Fallback viewers: one viewer per machine); it never reached the Bridge. Rerun with viewer 2 = the same device as viewer 1');
  if (run.v1 && !run.v1.welcome) open.push('viewer 1 never got a welcome' + (run.v1.close ? ' (closed ' + run.v1.close + ')' : ''));
  if (!fitStarts.length && !refused.length) open.push('no fit started (device fit pref off, not an iPad hello, Mac locked, or fit unsupported)');
  if (refused.length) why.push(refused.length + " 'rd2 fit refused' line(s)");
  if (!attach.length) why.push('no attach-to-fit-owner line');
  if (fitIds.length > 1) why.push('fits on ' + fitIds.length + ' displays (' + fitIds.join(',') + ')');
  if (run.helperMax != null && run.helperMax > 1) why.push(run.helperMax + ' helpers at once');
  // the 0.6.71 run: viewer 1 (the fit owner's viewer) saw frames=0 for 30 s, its helper answered display_gone each gen
  if (run.v1 && run.v1.welcome && !run.v1.frames) why.push('viewer 1 got no video (the fit owner never captured its display)');
  if (run.v2 && run.v2.welcome && !run.v2.frames) why.push('viewer 2 got no video');
  if (attach.length && fitIds.length === 1) {
    const ids = [...new Set(attach.map((l) => l.match(RE.attach)[1]))];
    if (ids.some((id) => id !== fitIds[0])) why.push('attach names display ' + ids.join(',') + ', fit runs on ' + fitIds[0]);
  }
  const verdict = why.length && !open.length ? 'FAIL' : open.length ? 'INCONCLUSIVE' : 'PASS';
  return { verdict, why, open, counts: { attach: attach.length, refused: refused.length, fitStarts: fitStarts.length, helperMax: run.helperMax == null ? null : run.helperMax }, evidence };
}
const EXIT = { PASS: 0, FAIL: 1, INCONCLUSIVE: 2 };

function report(res, run = {}) {
  const c = res.counts;
  const out = [res.verdict + ' rd2g-reopen: attach=' + c.attach + ' fitStart=' + c.fitStarts + ' fitRefused=' + c.refused + ' helpersMax=' + (c.helperMax == null ? 'n/a' : c.helperMax)];
  for (const k of ['v1', 'v2']) if (run[k]) out.push('  ' + k + ': ' + viewerLine(run[k]));
  for (const w of res.why) out.push('  fail: ' + w);
  for (const w of res.open) out.push('  not exercised: ' + w);
  if (res.verdict !== 'PASS' || process.env.HMX_VERBOSE) { out.push('  bridge.log lines:'); for (const l of res.evidence) out.push('    ' + l); }
  return out.join('\n');
}
function viewerLine(v) {
  const w = v.welcome;
  return [w ? 'welcome display=' + w.display + ' ' + w.w + 'x' + w.h + ' gen=' + w.gen : 'no welcome', 'frames=' + v.frames,
    v.fallback ? 'fallback=' + v.fallback : null, v.close ? 'closed=' + v.close : 'open-at-end'].filter(Boolean).join(' ');
}

// ---- viewer: the app's wire (hello, ready, ping, ack) on the server's screen socket ----
function parsePts(s) {
  const m = /^(\d+(?:\.\d+)?)x(\d+(?:\.\d+)?)@(\d+(?:\.\d+)?)$/.exec(String(s || ''));
  if (!m) throw new Error('bad pts ' + s + ' (want WxH@scale)');
  return { ptsW: Number(m[1]), ptsH: Number(m[2]), scale: Number(m[3]) };
}
function openViewer({ server, machine, key, device, pts, fit }) {
  const v = { welcome: null, frames: 0, fallback: null, close: null, gen: 0, errors: [] };
  const u = new URL(WS_PATH, server.replace(/^http/, 'ws'));
  u.searchParams.set('machine', machine); u.searchParams.set('display', '1');
  if (device) u.searchParams.set('device', device);
  const ws = new WebSocket(u, { headers: { authorization: 'Bearer ' + key } });
  ws.binaryType = 'arraybuffer';
  let pingId = 0, pingT = null;
  const send = (o) => { try { if (ws.readyState === 1) ws.send(JSON.stringify(o)); } catch (_) {} };
  ws.onopen = () => {
    send({ t: 'hello', v: 1, codecs: ['h264'], maxW: 3840, maxH: 3840, maxFps: 60, clientTs: Date.now() * 1000, ...pts, ...(fit ? { fit: true } : {}) });
    pingT = setInterval(() => send({ t: 'ping', id: ++pingId, clientTs: Date.now() * 1000 }), PING_MS);
  };
  ws.onmessage = (ev) => {
    if (typeof ev.data === 'string') {
      let m = null; try { m = JSON.parse(ev.data); } catch (_) { return; }
      if (m.t === 'welcome') { v.welcome = { display: m.display, w: m.w, h: m.h, gen: m.gen }; v.gen = m.gen; send({ t: 'ready', gen: m.gen }); }
      else if (m.t === 'reset') { v.gen = m.gen; send({ t: 'ready', gen: m.gen }); }
      else if (m.t === 'fallback') v.fallback = m.reason;
      else if (m.t === 'error') v.errors.push(m.code);
      return;
    }
    const b = Buffer.from(ev.data);
    if (b.length < HEADER || b[0] !== T_VIDEO) return;
    const gen = b.readUInt32BE(2), seq = b.readUInt32BE(6);
    if (gen !== v.gen) return;
    v.frames++; send({ t: 'ack', gen, seq });
  };
  ws.onerror = () => {};
  ws.onclose = (ev) => { clearInterval(pingT); if (!v.close) v.close = ev.code + (ev.reason ? ' ' + ev.reason : ''); };
  v.end = () => new Promise((res) => {
    clearInterval(pingT);
    if (ws.readyState === 3) return res();
    const t = setTimeout(res, 1000); ws.addEventListener('close', () => { clearTimeout(t); res(); });
    try { ws.close(1000, 'done'); } catch (_) { res(); }
  });
  return v;
}

// ---- the run ----
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function readFrom(file, offset) {
  let st; try { st = fs.statSync(file); } catch (_) { return []; }
  const from = st.size < offset ? 0 : offset;   // rotated or cut during the run: read it whole
  const fd = fs.openSync(file, 'r');
  try { const b = Buffer.alloc(st.size - from); fs.readSync(fd, b, 0, b.length, from); return b.toString('utf8').split('\n').filter(Boolean); }
  finally { fs.closeSync(fd); }
}
const sizeOf = (file) => { try { return fs.statSync(file).size; } catch (_) { return 0; } };
const pgrepCount = () => new Promise((res) => execFile('pgrep', ['-f', HELPER_BIN], (err, out) => res(err ? (err.code === 1 ? 0 : null) : String(out).split('\n').filter(Boolean).length)));

async function runScenario(o) {
  const offset = sizeOf(o.logFile);
  const run = { helperMax: null };
  let sampling = !!o.helperCount;
  const sampler = (async () => { while (sampling) { const n = await o.helperCount(); if (n != null) run.helperMax = Math.max(run.helperMax || 0, n); await sleep(o.sampleMs); } })();
  run.v1 = openViewer({ ...o.base, key: o.v1.key, device: o.v1.device, pts: o.v1.pts, fit: true });
  await sleep(o.v2AtMs);
  run.v2 = openViewer({ ...o.base, key: o.v2.key, device: o.v2.device, pts: o.v2.pts, fit: o.v2.fit });
  await sleep(Math.max(0, o.holdMs - o.v2AtMs));
  await Promise.all([run.v1.end(), run.v2.end()]);
  await sleep(o.settleMs);
  sampling = false; await sampler;
  if (o.afterRun) await o.afterRun(run);
  const res = judge(readFrom(o.logFile, offset), run);
  return { res, run };
}

function liveOpts(env) {
  const need = ['HMX_SERVER', 'HMX_MACHINE', 'HMX_V1_KEY'].filter((k) => !env[k]);
  if (need.length) throw new Error('missing env: ' + need.join(', ') + ' (see the header of this script)');
  const same = !env.HMX_V2_KEY;
  const num = (k, d) => (env[k] != null && env[k] !== '' ? Number(env[k]) : d);
  return {
    base: { server: env.HMX_SERVER, machine: env.HMX_MACHINE },
    v1: { key: env.HMX_V1_KEY, device: env.HMX_V1_DEVICE || null, pts: parsePts(env.HMX_V1_PTS || DEF.v1Pts) },
    v2: { key: env.HMX_V2_KEY || env.HMX_V1_KEY, device: (same ? env.HMX_V1_DEVICE : env.HMX_V2_DEVICE) || null,
      pts: parsePts(env.HMX_V2_PTS || (same ? env.HMX_V1_PTS || DEF.v1Pts : DEF.v2Pts)), fit: env.HMX_V2_FIT != null ? env.HMX_V2_FIT === '1' : same },
    holdMs: num('HMX_HOLD_S', DEF.holdS) * 1000, v2AtMs: num('HMX_V2_AT_S', DEF.v2AtS) * 1000, settleMs: num('HMX_SETTLE_S', DEF.settleS) * 1000,
    logFile: env.HMX_BRIDGE_LOG || path.join(os.homedir(), 'Library/Application Support/HyprMux/logs/bridge.log'),
    helperCount: env.HMX_HELPER_COUNT === '0' ? null : pgrepCount, sampleMs: HELPER_SAMPLE_MS,
  };
}

// ---- stub: real screen-ws + ws + screen-stream, fake helper, fake Mac ----
async function stubRun({ basePath = null, twoDevices = false, screens = 'live', holdMs = STUB.holdMs, v2AtMs = STUB.v2AtMs, logFile = null } = {}) {
  if (screens !== 'live' && screens !== 'once') throw new Error('bad --screens ' + screens + ' (live | once)');
  const lib = path.join(__dirname, '..', 'lib');
  const S = require(basePath ? path.resolve(basePath) : path.join(lib, 'screen-stream.js'));
  const { createScreenWs } = require(path.join(lib, 'screen-ws.js'));
  const wsLib = require(path.join(lib, 'ws.js'));
  const file = logFile || path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rd2g-')), 'bridge.log');
  const stamp = (l) => fs.appendFileSync(file, new Date().toISOString() + ' ' + l + '\n');
  const world = { virtual: null, live: 0, max: 0, nextVirt: STUB.virtId, watchers: new Set() };   // the Mac: the virtual display exists while one helper's fit runs
  const PHYS = { displayId: STUB.physId, w: 2880, h: 1800, displayW: 2880, displayH: 1800, ptsW: 1440, ptsH: 900, originX: 0, originY: 0, scale: 2, fps: 30, axTrusted: true, control: false, focusSecure: false };
  // The helper's display list: 'live' = the helper as fixed (CoreGraphics, read on every start); 'once' = the 0.6.71 helper
  // (NSScreen.screens, AppKit's list as it was when the process first read it: the virtual display the helper makes
  // later never shows in it, so its fit start answers display_gone and never 'started'; owner's Mac mini 2026-12-29).
  function fakeHelper() {
    const p = new EventEmitter();
    p.stdin = new PassThrough(); p.stdout = new PassThrough(); p.stderr = new PassThrough(); p.pid = 40000 + world.max;
    world.live++; world.max = Math.max(world.max, world.live);
    const seen = new Set([STUB.physId].concat(world.virtual ? [world.virtual.id] : []));   // read at process start
    let seq = 0, gone = false, capturing = null;   // capturing: { gen, id } while a capture runs
    let pending = [];                              // grants of a gen whose capture has not started (the helper's ledger keeps them)
    const frameFor = (gen, grantId) => p.stdout.write(S.frame(S.encodePacket({ type: T_VIDEO, flags: 1, gen, seq: ++seq, grantId }, Buffer.alloc(16))));
    const meta = (m) => p.stdout.write(S.frame(S.encodePacket({ type: T_META, gen: m.gen }, Buffer.from(JSON.stringify(m)))));
    const onVirtualGone = (id) => { if (!gone && capturing && capturing.id === id) { meta({ kind: 'error', code: 'capture_stopped', gen: capturing.gen, source: 'status' }); capturing = null; } };
    world.watchers.add(onVirtualGone);
    const endFit = (reason) => {
      if (!world.virtual || world.virtual.owner !== p) return;
      const id = world.virtual.id; world.virtual = null; p.stderr.write('rd2 restore ok reason=' + reason + '\n');
      for (const w of world.watchers) w(id);
    };
    const exit = () => { if (gone) return; gone = true; world.live--; world.watchers.delete(onVirtualGone); endFit('stop'); setImmediate(() => p.emit('exit', 0)); };
    p.kill = exit;
    let buf = '';
    p.stdin.on('data', (d) => {
      buf += String(d); let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        let op; try { op = JSON.parse(line); } catch (_) { continue; }
        if (op.op === 'start') setTimeout(() => started(op), STUB.helperStartMs);
        else if (op.op === 'grant' && !gone) {             // no capture, no frame: the grant waits in the ledger
          if (capturing && capturing.gen === op.gen) frameFor(op.gen, op.grantId); else pending.push(op);
        } else if (op.op === 'stop') exit();
      }
    });
    const exists = (id) => id === STUB.physId || !!(world.virtual && world.virtual.id === id);
    function started(op) {
      if (gone) return;
      capturing = null;
      let target = op.displayId;
      if (op.fit) {
        if (world.virtual && world.virtual.owner === p) target = world.virtual.id;              // same fit on a new gen: kept, no line
        else if (world.virtual) p.stderr.write('rd2 fit refused reason=createRefused\n');       // macOS: one virtual display
        else {
          world.virtual = { owner: p, id: world.nextVirt++, ptsW: op.fit.ptsW, ptsH: op.fit.ptsH, scale: op.fit.scale };
          target = world.virtual.id;
          p.stderr.write('rd2 fit start id=' + target + ' ' + op.fit.ptsW + 'x' + op.fit.ptsH + ' hidpi=1\n');
        }
      } else endFit('no_fit');
      const listed = exists(target) && (screens === 'live' || seen.has(target));
      if (!listed) { meta({ kind: 'display_gone', gen: op.gen }); return; }
      capturing = { gen: op.gen, id: target };
      const v = world.virtual && world.virtual.id === target ? world.virtual : null;
      meta({ kind: 'started', gen: op.gen, displayId: target, nativeW: v ? v.ptsW * v.scale : 2880, nativeH: v ? v.ptsH * v.scale : 1800, ptsW: v ? v.ptsW : 1440, ptsH: v ? v.ptsH : 900, scale: 2 });
      const due = pending.filter((g) => g.gen === op.gen); pending = [];
      setImmediate(() => { for (const g of due) if (!gone && capturing && capturing.gen === g.gen) frameFor(g.gen, g.grantId); });
    }
    return p;
  }
  const ss = S.createScreenStream({ spawn: fakeHelper, lookup: () => ({ bin: '/stub/' + HELPER_BIN }), flags: { view: true, control: false }, log: stamp, lockState: async () => null, env: {} });
  const KEYS = { 'stub-key-ipad': 'dev-ipad', 'stub-key-phone': 'dev-phone' };
  const bearer = (req) => { const h = String(req.headers.authorization || ''); return h.startsWith('Bearer ') ? h.slice(7) : ''; };
  const serverLog = [];
  const sw = createScreenWs({
    serverToken: () => 'stub', authed: (req) => !!KEYS[bearer(req)], findMachine: (id) => (id === 'stub-mac' ? { id } : null),
    accept: wsLib.accept, refuse: wsLib.refuse, log: (l) => serverLog.push(l), kbps: () => 100000,
    deviceOf: (ctx) => KEYS[bearer(ctx.req)] || null,
    fitWant: (ctx, h) => (h.fit && h.ptsW ? { ptsW: h.ptsW, ptsH: h.ptsH, scale: h.scale, serial: 7 } : null),
    bridge: {
      open(m, q, onChunk, onEnd) {
        const a = ss.attach(Number(q.displayId), q.gen, { write: (b) => onChunk(b) }, { start: q.fit ? { fit: q.fit } : {} });
        if (!a.ok) { setImmediate(() => onEnd(a.status || 503)); return { close() {} }; }
        return { close: () => a.detach() };
      },
      op: async (m, op) => { const r = await ss.op(op); return { status: r.status, json: async () => r.body || {} }; },
      input: async (m, body) => ss.input(body),
      info: async (m, display) => (Number(display) === 1 && world.virtual ? { ...PHYS, displayId: world.virtual.id, w: 2388, h: 1668, displayW: 2388, displayH: 1668, ptsW: 1194, ptsH: 834 } : { ...PHYS }),
    },
  });
  const srv = http.createServer((req, res) => { res.writeHead(404); res.end(); });
  srv.on('upgrade', (req, sock, head) => sw.handleUpgrade(req, sock, head));
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const server = 'http://127.0.0.1:' + srv.address().port;
  try {
    const out = await runScenario({
      base: { server, machine: 'stub-mac' },
      v1: { key: 'stub-key-ipad', device: null, pts: parsePts(DEF.v1Pts) },
      v2: twoDevices ? { key: 'stub-key-phone', device: null, pts: parsePts(DEF.v2Pts), fit: false } : { key: 'stub-key-ipad', device: null, pts: parsePts(DEF.v1Pts), fit: true },
      holdMs, v2AtMs, settleMs: STUB.settleMs, logFile: file,
      helperCount: async () => world.live, sampleMs: Math.max(20, Math.floor(v2AtMs / 10)),
    });
    out.run.helperMax = Math.max(out.run.helperMax || 0, world.max);
    out.res = judge(readFrom(file, 0), out.run);
    out.logFile = file; out.serverLog = serverLog;
    return out;
  } finally { ss.stopAll(); await new Promise((r) => srv.close(r)); }
}

async function main(argv) {
  const arg = (k) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : null; };
  if (argv.includes('-h') || argv.includes('--help')) { process.stdout.write(fs.readFileSync(__filename, 'utf8').split('\nconst fs')[0] + '\n'); return 0; }
  if (arg('--judge')) { const res = judge(fs.readFileSync(arg('--judge'), 'utf8').split('\n').filter(Boolean)); console.log(report(res)); return EXIT[res.verdict]; }
  if (argv.includes('--stub')) {
    const { res, run, logFile } = await stubRun({ basePath: arg('--base'), twoDevices: argv.includes('--two-devices'), screens: arg('--screens') || 'live', logFile: arg('--log') });
    console.log(report(res, run)); console.log('  stub bridge.log: ' + logFile); return EXIT[res.verdict];
  }
  const o = liveOpts(process.env);
  console.log('rd2g-reopen: viewer 1 (fit) now, viewer 2 at ' + o.v2AtMs / 1000 + ' s' + (process.env.HMX_V2_KEY ? ' (second device)' : ' (same device reopening)') + ', run ' + o.holdMs / 1000 + ' s; reading ' + o.logFile);
  const { res, run } = await runScenario(o);
  console.log(report(res, run)); return EXIT[res.verdict];
}

module.exports = { judge, report, stubRun, parsePts, RE };
if (require.main === module) main(process.argv.slice(2)).then((c) => process.exit(c), (e) => { console.error('rd2g-reopen: ' + e.message); process.exit(3); });
