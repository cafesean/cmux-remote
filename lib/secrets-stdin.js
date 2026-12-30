// p62 S2: secrets over stdin, and a child env that never carries a secret.
//
// HYPERMUX_SECRETS_ON_STDIN=1 (the HyperMux Server helper): the parent writes ONE JSON line,
//   {"SERVER_TOKEN":"…","BRIDGE_SECRET":"…","CMUX_MACHINE_SECRET":"…"}, to our stdin. We read it
//   (5 s deadline, else exit 78 = EX_CONFIG), keep the values in this module only, and delete every
//   secret name from process.env, so nothing spawned later can inherit them and `ps -E` shows none.
// Unset (hand installs: .env + launchd): values come from process.env exactly as before, and
//   process.env is left alone (in-process readers such as radar keep working).
// Either mode: every spawn passes env: childEnv(...), which strips the secret names.
// p62 D83: CMUX_SOCKET_PASSWORD (cmux socket auth) is scoped, not shared: childEnv() strips it like
//   any secret; only spawns of the cmux CLI itself use cmuxChildEnv(), which adds it back. In stdin
//   mode the scrub stashes it here first, so the cmux CLI still authenticates.
//
// Never log a value. Error messages name keys only.

const LOADABLE = ['SERVER_TOKEN', 'BRIDGE_SECRET', 'CMUX_MACHINE_SECRET'];
const SECRET_NAMES = ['SERVER_TOKEN', 'BRIDGE_SECRET', 'CMUX_MACHINE_SECRET', 'CMUX_MACHINE_ACCESS_SECRET',
  'TUNNEL_TOKEN', 'HYPERMUX_SECRETS_ON_STDIN', 'CMUX_SOCKET_PASSWORD'];
// Secret names the cmux CLI (and only it) needs in its env. Values come from process.env (or the
// stdin-mode stash), never from a caller's extra.
const CMUX_SCOPED = ['CMUX_SOCKET_PASSWORD'];
const isSecretName = (k) => SECRET_NAMES.includes(k) || /^BRIDGE_SECRET_/.test(k);
const EX_CONFIG = 78;
const MAX_LINE = 64 * 1024;

const store = Object.create(null);
const cmuxStash = Object.create(null);   // CMUX_SCOPED values saved before scrubProcessEnv()
let loaded = false;
let fromStdin = false;

const stdinRequested = (env = process.env) => env.HYPERMUX_SECRETS_ON_STDIN === '1';
// true until loadSecrets() has run in stdin mode: server.js/bridge.js defer their whole body.
const pending = () => !loaded && stdinRequested();

function scrubProcessEnv() {
  for (const k of CMUX_SCOPED) if (process.env[k]) cmuxStash[k] = process.env[k];
  for (const k of Object.keys(process.env)) if (isSecretName(k)) delete process.env[k];
}

function fail(msg, exit) {
  process.stderr.write(`secrets: ${msg}\n`);
  exit(EX_CONFIG);
}

// opts.require: the role's own secret names, passed explicitly by each entry (server.js:
//   ['SERVER_TOKEN'], bridge.js: ['BRIDGE_SECRET']). In stdin mode each must be present and
//   non-blank, else exit 78: a truncated or buggy helper write must never start an unauthenticated
//   server (p62 G1 H1). No filename guess: in a `bun build --compile` binary the entry is not
//   server.js/bridge.js (D62). A name outside LOADABLE fails closed (a typo must not drop the check).
//   No/empty opts.require: at least ONE non-blank secret. Env mode is unchanged (hand installs).
// opts (test seams): stdin, timeoutMs, exit.
function loadSecrets(opts = {}) {
  if (loaded) return Promise.resolve(snapshot());
  if (!stdinRequested()) {
    for (const k of LOADABLE) store[k] = process.env[k] || '';
    loaded = true;
    return Promise.resolve(snapshot());
  }
  const stdin = opts.stdin || process.stdin;
  const timeoutMs = opts.timeoutMs || 5000;
  const exit = opts.exit || ((c) => process.exit(c));
  const required = Array.isArray(opts.require) ? opts.require.slice() : [];
  const badReq = required.find((k) => !LOADABLE.includes(k));
  if (badReq !== undefined) { fail(`required secret name ${JSON.stringify(String(badReq)).slice(0, 40)} is not loadable`, exit); return new Promise(() => {}); }
  const decoder = new (require('string_decoder').StringDecoder)('utf8');   // L2: split multibyte safe
  return new Promise((resolve) => {
    let buf = '';
    let bytes = 0;
    let done = false;
    const finish = (line, why) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      stdin.removeListener('data', onData);
      stdin.removeListener('end', onEnd);
      stdin.removeListener('error', onEnd);
      try { stdin.pause(); if (typeof stdin.destroy === 'function') stdin.destroy(); } catch (_) {}
      if (line == null) return fail(why || 'no secrets line on stdin', exit);
      let obj;
      try { obj = JSON.parse(line); } catch (_) { return fail('stdin secrets line is not JSON', exit); }
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return fail('stdin secrets line is not a JSON object', exit);
      for (const k of Object.keys(obj)) {
        if (!LOADABLE.includes(k)) return fail(`unknown secret key ${JSON.stringify(k).slice(0, 40)}`, exit);
        if (typeof obj[k] !== 'string') return fail(`secret ${k} is not a string`, exit);
      }
      if (!required.length && !LOADABLE.some((k) => typeof obj[k] === 'string' && obj[k].trim())) {
        return fail('no non-blank secret in the stdin secrets line', exit);
      }
      for (const k of required) {
        if (typeof obj[k] !== 'string' || !obj[k].trim()) return fail(`required secret ${k} is missing or blank`, exit);
      }
      for (const k of LOADABLE) store[k] = obj[k] || '';
      scrubProcessEnv();
      loaded = true;
      fromStdin = true;
      resolve(snapshot());
    };
    const onData = (chunk) => {
      // L1: the cap is on TOTAL bytes, checked before the newline, so one big chunk cannot slip by.
      bytes += Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(String(chunk));
      buf += Buffer.isBuffer(chunk) ? decoder.write(chunk) : String(chunk);
      const nl = buf.indexOf('\n');
      if ((nl >= 0 ? Buffer.byteLength(buf.slice(0, nl)) : bytes) > MAX_LINE) { buf = ''; return finish(null, 'stdin secrets line is over the size cap'); }
      if (nl >= 0) return finish(buf.slice(0, nl));
    };
    const onEnd = () => finish(buf.trim() ? buf : null);
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      try { stdin.pause(); if (typeof stdin.destroy === 'function') stdin.destroy(); } catch (_) {}
      fail(`no secrets on stdin within ${timeoutMs} ms`, exit);
    }, timeoutMs);
    stdin.on('data', onData);
    stdin.on('end', onEnd);
    stdin.on('error', onEnd);
    if (typeof stdin.resume === 'function') stdin.resume();
  });
}

function snapshot() { const o = {}; for (const k of LOADABLE) o[k] = store[k] || ''; return o; }

// The value for a secret name. Before loadSecrets() (env mode callers that never call it), falls
// back to process.env so nothing changes for hand installs.
function get(name) {
  if (loaded) return store[name] || '';
  return process.env[name] || '';
}

// Copy of process.env (plus extra) with every secret name removed. extra cannot re-add one.
function childEnv(extra) {
  const e = { ...process.env, ...(extra || {}) };
  for (const k of Object.keys(e)) if (isSecretName(k)) delete e[k];
  return e;
}

// childEnv(extra) plus the cmux socket auth names. ONLY for spawns whose executable is the cmux CLI
// (bridge.js CMUX_ENV, scripts/capture-grid.js); test/p62-d83-socket-scope.test.js enforces that.
function cmuxChildEnv(extra) {
  const e = childEnv(extra);
  for (const k of CMUX_SCOPED) {
    const v = process.env[k] || cmuxStash[k];
    if (v) e[k] = v;
  }
  return e;
}

// p64: cmux's own socket password file (cmux writes it 0600 when Settings holds a socket password; its CLI reads
// it the same way, CMUX_SOCKET_PASSWORD_FILE naming another path). Read once at Bridge start so a Mac whose Bridge env
// has no CMUX_SOCKET_PASSWORD can still reach the cmux socket. Kept in this module only: never logged, never put in
// any child env (cmuxChildEnv adds the env value only; the cmux CLI reads the file itself). Refused unless it is a
// regular file (no symlink) owned by this user with no group/other bits; one line, no line break inside.
// Missing or refused = no password from the file; the state names why (health row, fill on cmux panes off).
const CMUX_PASSWORD_FILE_MAX = 4096;
const cmuxFile = { password: '', state: 'not_read' };
function cmuxPasswordFilePath(env = process.env, home = require('os').homedir()) {
  return env.CMUX_SOCKET_PASSWORD_FILE || require('path').join(home, '.local', 'state', 'cmux', 'socket-control-password');
}
function loadCmuxSocketPasswordFile(opts = {}) {
  const fs = opts.fs || require('fs');
  const file = opts.file || cmuxPasswordFilePath();
  const uid = typeof opts.uid === 'number' ? opts.uid : (typeof process.getuid === 'function' ? process.getuid() : -1);
  cmuxFile.password = '';
  const set = (state) => { cmuxFile.state = state; return state; };
  let st;
  try { st = fs.lstatSync(file); } catch (e) { return set(e && e.code === 'ENOENT' ? 'missing' : 'unreadable'); }
  if (!st.isFile()) return set('not_file');
  if (st.uid !== uid) return set('owner');
  if ((st.mode & 0o077) !== 0) return set('mode');
  if (st.size > CMUX_PASSWORD_FILE_MAX) return set('bad_value');
  let v;
  try { v = fs.readFileSync(file, 'utf8'); } catch (_) { return set('unreadable'); }
  v = v.replace(/\r?\n$/, '');
  if (!v) return set('empty');
  if (/[\r\n\0]/.test(v)) return set('bad_value');
  cmuxFile.password = v;
  return set('ok');
}
// Where the cmux socket password comes from: 'env' | 'file' | the file's refusal ('missing', 'mode', 'owner',
// 'not_file', 'empty', 'bad_value', 'unreadable', 'not_read'). Never the value.
function cmuxSocketPasswordState() {
  if (process.env.CMUX_SOCKET_PASSWORD || cmuxStash.CMUX_SOCKET_PASSWORD) return 'env';
  return cmuxFile.password ? 'file' : cmuxFile.state;
}

// p41 D88: the socket path + password for lib/cmux-socket.js (a direct socket call keeps typed browser
// text out of `cmux` argv). Env (or the stdin-mode stash) first, then cmux's own file; the value never leaves
// this module but through this pair of fields.
function cmuxSocketAuth() {
  return { path: process.env.CMUX_SOCKET_PATH || process.env.CMUX_SOCKET || '',
    password: process.env.CMUX_SOCKET_PASSWORD || cmuxStash.CMUX_SOCKET_PASSWORD || cmuxFile.password || '' };
}

module.exports = { loadSecrets, pending, get, childEnv, cmuxChildEnv, cmuxSocketAuth, loadCmuxSocketPasswordFile, cmuxSocketPasswordState,
  cmuxPasswordFilePath, isSecretName, SECRET_NAMES, CMUX_SCOPED, LOADABLE,
  fromStdin: () => fromStdin, EX_CONFIG };
