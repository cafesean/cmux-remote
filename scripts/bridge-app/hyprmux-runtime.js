'use strict';
// p41 C3: entry point of the `hyprmux-runtime` binary inside HyprMux.app (Mac Catalyst desktop build).
// `bun build --compile` bundles this file together with cmux-remote's server.js and bridge.js (copied
// next to it at the pinned server.ref by scripts/mac/build-runtime.sh), so ONE binary serves three
// LaunchAgents registered by the app with SMAppService:
//
//   hyprmux-runtime server   cmux-remote server.js (UI + API on 127.0.0.1:$PORT)
//   hyprmux-runtime bridge   cmux-remote bridge.js (drives cmux; unix socket only, never TCP)
//   hyprmux-runtime tunnel   cloudflared, reading its token from a 0600 file (never argv, never env)
//
// LaunchAgent plists are static files in the bundle, so they cannot carry per-user paths. This entry
// resolves them at run time: the state dir is ~/Library/Application Support/HyprMux (written by the
// app on first run: .env 0600, run/ 0700, tunnel-token 0600), and the package root (public/, bin/) is
// Contents/Resources/server inside the same bundle as this binary.
const os = require('os');
const path = require('path');
const fs = require('fs');

// Security review 2026-11-06 (P2): the process environment beats .env (loadenv) and reaches every child, so
// `launchctl setenv HOST=0.0.0.0` or a path override could re-aim the agents. Keep only an allowlist; the
// paths below are fixed, never taken from the environment. PATH is fixed too (git/tmux may be in Homebrew).
const ENV_KEEP = new Set(['HOME', 'USER', 'LOGNAME', 'TMPDIR', 'LANG', 'SHELL', '__CF_USER_TEXT_ENCODING', 'HYPRMUX_LOGGED']);
for (const k of Object.keys(process.env)) if (!ENV_KEEP.has(k) && !k.startsWith('LC_')) delete process.env[k];
process.env.PATH = '/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin:/usr/local/bin';

const STATE_DIR = require('./lib/hm-home').bridgeStateDir();   // also read by bin/cmux-remote-pair.js
const CONTENTS = path.resolve(path.dirname(process.execPath), '..');
const RUNTIME = path.join(CONTENTS, 'MacOS', 'hyprmux-runtime');

function fail(code, detail) {
  console.error(`hyprmux-runtime: ${code}${detail ? `: ${detail}` : ''}`);
  // 78 = EX_CONFIG: launchd KeepAlive still retries, ThrottleInterval spaces the retries.
  process.exit(78);
}

function ownedPrivate(p, mode) {
  let st;
  try { st = fs.statSync(p); } catch (_) { return false; }
  return st.uid === process.getuid() && (st.mode & 0o077) === 0 && (mode === undefined || (st.mode & 0o777) === mode);
}

const mode = process.argv[2];
if (!['server', 'bridge', 'tunnel'].includes(mode)) fail('usage', 'hyprmux-runtime server|bridge|tunnel');
if (!ownedPrivate(STATE_DIR)) fail('state_dir_not_private', STATE_DIR);

// launchd gives an agent no terminal, and bun's console writes straight to fd 1/2, so the agent re-runs
// itself as a child whose stdout/stderr ARE the log file <state>/logs/<mode>.log (0600), and only
// forwards signals + the exit code. LIMIT: a log over LOG_MAX_BYTES is cut to empty when the agent
// starts (LIMITS.md "HyprMux desktop runtime log cap").
const LOG_MAX_BYTES = 5 * 1024 * 1024;
const { spawn } = require('child_process');

function openLog() {
  const logs = path.join(STATE_DIR, 'logs');
  fs.mkdirSync(logs, { recursive: true, mode: 0o700 });
  const file = path.join(logs, `${mode}.log`);
  let size = 0;
  try { size = fs.statSync(file).size; } catch (_) {}
  const fd = fs.openSync(file, size > LOG_MAX_BYTES ? 'w' : 'a', 0o600);
  if (size > LOG_MAX_BYTES) fs.writeSync(fd, `log cut at start: was ${size} bytes > ${LOG_MAX_BYTES}\n`);
  return fd;
}

// NY-HLTH: a free 127.0.0.1 port (listen on 0, read it, close). null when none could be had.
function freeLoopbackPort() {
  return new Promise((resolve) => {
    const srv = require('net').createServer();
    srv.once('error', () => resolve(null));
    srv.listen(0, '127.0.0.1', () => {
      const a = srv.address();
      const port = a && typeof a === 'object' ? a.port : null;
      srv.close(() => resolve(port || null));
    });
  });
}

// NY-HLTH: write a small JSON file 0600 by rename (a reader never sees half a file).
function writePrivateJson(file, obj) {
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(obj), { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (_) { try { fs.unlinkSync(tmp); } catch (_) {} }
}

function supervise(cmd, args, env, stdio, onSignal, onExit) {
  const child = spawn(cmd, args, { env, stdio });
  for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(sig, () => { if (onSignal) onSignal(sig); child.kill(sig); });
  // HMX28-02: SIGUSR2 (heap snapshot) reaches the bridge child; unhandled here it would end the supervisor.
  if (mode === 'bridge') process.on('SIGUSR2', () => child.kill('SIGUSR2'));
  child.on('exit', (code, signal) => {
    if (onExit) onExit(code, signal);
    process.exit(code === null ? (signal === 'SIGTERM' ? 0 : 1) : code);
  });
  child.on('error', (e) => fail('spawn_failed', e.code));
}

const logged = process.stdout.isTTY || process.env.HYPRMUX_LOGGED === '1';

function readEnvPort() {
  try {
    const m = fs.readFileSync(path.join(STATE_DIR, '.env'), 'utf8').match(/^PORT=(\d{4,5})$/m);
    return m ? Number(m[1]) : 0;
  } catch (_) { return 0; }
}

/** True when the TCP listener on 127.0.0.1:port belongs to this user AND its executable is this bundle's runtime. */
function portIsOurs(port) { return portCheck(port) === 'ok'; }

/** k37: 'ok', a positive foreign read (no_listener, listener_not_runtime) or UNKNOWN (lsof_timeout, lsof_error,
 *  runtime_missing). Classification lives in lib/tunnel-owner.js; an unknown read never stops a running tunnel. */
function portCheck(port) {
  const { execFileSync } = require('child_process');
  const run = (bin, args) => {
    try { return { status: 'ok', out: execFileSync(bin, args, { encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'pipe'] }) }; } catch (e) {
      if (e && (e.code === 'ETIMEDOUT' || e.signal === 'SIGTERM')) return { status: 'timeout', out: '' };
      // lsof exits 1 with nothing on stderr when it ran and matched nothing; anything else is a failed read.
      if (e && e.status === 1 && !String(e.stderr || '').trim()) return { status: 'nomatch', out: String(e.stdout || '') };
      return { status: 'error', out: '' };
    }
  };
  return require('./lib/tunnel-owner').classify(port, { run, realpath: fs.realpathSync, runtime: RUNTIME, uid: process.getuid() });
}

if (mode === 'tunnel') {
  const tokenFile = path.join(STATE_DIR, 'tunnel-token');
  const cloudflared = path.join(CONTENTS, 'MacOS', 'cloudflared');
  // Clean env: the child gets no HyprMux secrets, only what cloudflared needs.
  const env = { HOME: os.homedir(), PATH: '/usr/bin:/bin:/usr/sbin:/sbin', TUNNEL_TOKEN_FILE: tokenFile };
  // Security review 2026-11-06 (P1): 127.0.0.1 ports are shared by every user on the Mac. If another user
  // takes our port while our server is down, phones (through this tunnel) would hand it their device keys.
  // So cloudflared only runs while the listener on PORT is this bundle's own runtime, checked at start and
  // every TUNNEL_OWNER_CHECK_MS (LIMITS.md "HyprMux tunnel listener check"); a running tunnel stops only after
  // OWNER_MISS_LIMIT consecutive foreign reads (lib/tunnel-owner.js).
  const TUNNEL_OWNER_CHECK_MS = 10 * 1000;
  // k37: every start and stop of this agent writes one core.log line (reason + caller) before it acts. launchd
  // discards this supervisor's stderr, so console.error alone left cloudflared's stops without a sender.
  const reason = require('./lib/tunnel-reason');
  const logsDir = path.join(STATE_DIR, 'logs');
  const marker = path.join(logsDir, 'tunnel-last-stop');
  const log = (event, fields) => reason.append(logsDir, event, fields.concat([['pid', process.pid], ['ppid', process.ppid]]));
  const stop = (why, fields) => { log('tunnel-agent-stop', [['reason', why]].concat(fields)); reason.recordStop(marker, why); };
  // HMX-216 p56: a condition that clears by itself (the token is written by sign-in, PORT by the core, our server
  // restarts after an ensure) WAITS: exit 75 so launchd KeepAlive relaunches after ThrottleInterval. Never the fail
  // path (exit 78 = EX_CONFIG): launchd does not relaunch a job that exits 78, so the tunnel never started on a fresh
  // Mac when it was first launched in the same second sign-in wrote its token (fresh-VM proof s7sig4e: runs = 1).
  // A waiting agent relaunches every ThrottleInterval: log the first wait of a run of waits only.
  const wait = (why, detail) => {
    console.error(`hyprmux-runtime: tunnel waits (${why}${detail ? `: ${detail}` : ''})`);
    const prev = reason.takeLastStop(marker);
    if (prev !== `${why}_wait`) log('tunnel-agent-wait', [['reason', why], ['detail', detail || '-'], ['prev', prev], ['caller', 'start_check']]);
    reason.recordStop(marker, `${why}_wait`);
    process.exit(75);
  };
  if (!ownedPrivate(tokenFile, 0o600)) wait('no_tunnel_token');
  const port = readEnvPort();
  if (!port) wait('no_port');
  const atStart = portCheck(port);
  if (atStart !== 'ok') wait('port_not_ours', atStart);
  log('tunnel-agent-start', [['prev', reason.takeLastStop(marker)], ['caller', 'launchd']]);
  const fd = logged ? null : openLog();
  let selfStop = false;
  // NY-HLTH: cloudflared's metrics listener on a loopback port picked here and written to <state>/tunnel-metrics.json
  // ({ port, pid }, 0600), so the health check reads ha_connections (the local signal, tools:cmux) instead of curling
  // the public host from this Mac. No free port: cloudflared picks its own and the check falls back to healthz.
  const metricsFile = path.join(STATE_DIR, 'tunnel-metrics.json');
  try { fs.unlinkSync(metricsFile); } catch (_) {}
  freeLoopbackPort().then((metricsPort) => {
    const metricsArgs = metricsPort ? ['--metrics', `127.0.0.1:${metricsPort}`] : [];
    // k252: http2, not QUIC: on networks that block UDP (the mini) QUIC made the tunnel drop and re-register every few
    // minutes; http2 held. LIMITS-free (a transport choice, not a cap).
    supervise(cloudflared, ['tunnel', '--no-autoupdate', '--protocol', 'http2', ...metricsArgs, 'run'], env, fd === null ? 'inherit' : ['ignore', fd, fd],
      (sig) => { if (!selfStop) stop('signal', [['sig', sig], ['caller', 'external']]); },
      (code, sig) => { if (!selfStop) log('tunnel-agent-exit', [['code', code === null ? '-' : code], ['sig', sig || '-']]); });
    if (metricsPort) writePrivateJson(metricsFile, { port: metricsPort, pid: process.pid });
    // k37: a timed-out or failed read is unknown and never stops the tunnel; only OWNER_MISS_LIMIT consecutive
    // positive foreign reads do (lib/tunnel-owner.js). Every miss and unknown read writes a core.log line with the count.
    const ownerTick = require('./lib/tunnel-owner').ownerCheck({
      check: () => portCheck(port),
      log,
      stop: (why, misses) => {
        console.error(`hyprmux-runtime: port ${port} no longer served by this HyprMux (${why}, ${misses} checks); stopping the tunnel`);
        selfStop = true;
        stop('port_not_ours', [['detail', why], ['count', misses], ['caller', 'owner_check']]);
        process.kill(process.pid, 'SIGTERM');   // supervise() forwards it to cloudflared, then exits
      },
    });
    setInterval(ownerTick, TUNNEL_OWNER_CHECK_MS).unref();
  });
} else if (!logged) {
  const fd = openLog();
  supervise(process.execPath, [mode], Object.assign({}, process.env, { HYPRMUX_LOGGED: '1' }), ['ignore', fd, fd]);
} else {
  // Bridge socket dir: cmux-remote refuses socket paths with spaces ("Application Support" has one), so
  // the socket lives in ~/Library/Caches/com.hyprmux.bridge/run (0700). Caches can be purged: recreate.
  const runDir = path.join(os.homedir(), 'Library', 'Caches', 'com.hyprmux.bridge', 'run');
  fs.mkdirSync(runDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(runDir, 0o700);
  process.chdir(STATE_DIR);   // loadenv.js reads the .env in the CWD
  if (!ownedPrivate(path.join(STATE_DIR, '.env'), 0o600)) fail('env_not_private');
  if (!process.env.HYPERMUX_PKG_ROOT) process.env.HYPERMUX_PKG_ROOT = path.join(CONTENTS, 'Resources', 'server');
  // D128: the account scripts run in cmux panes on Macs without node; the bridge points at wrappers that
  // set HYPERMUX_NODE to the bundled runtime (Resources/server/node-compat/node) before the real script.
  // p54: the server needs it too: the Assistant launches through the same hypermux-claude wrapper (lib/assistant.js launcherPath).
  if (!process.env.HYPERMUX_BIN_DIR) process.env.HYPERMUX_BIN_DIR = path.join(CONTENTS, 'Resources', 'server', 'hyprmux-bin');
  // Uploads (files dropped into a session): default ~/HyprMux-Uploads. The old default ~/Downloads/cmux-remote fails
  // where ~/Downloads is privacy-protected for a background agent or is an alias file (seen on some Macs: ENOTDIR).
  // No spaces: the path is typed into the agent's prompt. A user's own UPLOAD_DIR line in .env still wins.
  if (mode === 'bridge') {
    const dflt = require('./lib/hm-home').bridgeUploadDefault(fs.readFileSync(path.join(STATE_DIR, '.env'), 'utf8'));
    if (dflt) process.env.UPLOAD_DIR = dflt;
  }
  // HMX28-02: heap snapshots land next to bridge.log (fixed path, never from the environment).
  if (mode === 'bridge') process.env.HYPRMUX_LOGS_DIR = path.join(STATE_DIR, 'logs');
  if (mode === 'bridge') require('./bridge.js');
  else require('./server.js');
}
