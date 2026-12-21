'use strict';
// HMX-216 RD-PAIRCLI: bin/cmux-remote-pair.js inside the HyprMux Bridge app. In 0.6.46/0.6.47 it died with
// "Cannot find module '../loadenv'" (build-runtime.sh ships bin/ and lib/ but not loadenv.js), read SERVER_TOKEN
// from <server>/.env (the Bridge keeps its env file in the state dir) and aimed at port 8080 (the Bridge port is
// random, named by the state-dir env file and by the discovery hello). These tests lay out a fake bundle with
// exactly the files build-runtime.sh copies and run the CLI against a fake local server. Example values only.
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const BUILD = fs.readFileSync(path.join(ROOT, 'scripts', 'bridge-app', 'build-runtime.sh'), 'utf8');
const TOKEN = 'example-server-token-0123456789abcdef';
const QR = 'hyprmux://pair?u=https%3A%2F%2Fmux.example.test&c=ABCDEFGH';

// Repo-relative paths build-runtime.sh copies into <out>/server, read from its `cp ... $OUT/server/...` lines.
function shippedFromRepo() {
  const out = [];
  for (const m of BUILD.matchAll(/^cp (?:-R )?(.+?) \$OUT\/server\/\S*$/gm)) {
    for (const s of m[1].matchAll(/\$SRC\/(\S+)/g)) out.push(s[1]);
  }
  return out;
}
function shippedExtras() {
  const out = [];
  for (const m of BUILD.matchAll(/^cp (?:-R )?(.+?) \$OUT\/server\/\S*$/gm)) {
    for (const s of m[1].matchAll(/\$HERE\/(\S+)/g)) out.push(s[1]);
  }
  return out;
}

function tmp(prefix) { return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix))); }

// <tmp>/HyprMux Bridge.app/Contents/{Resources/server/<shipped>, MacOS/hyprmux-runtime -> bun when present}
function fakeBundle() {
  const app = path.join(tmp('hmx216-pair-'), 'HyprMux Bridge.app');
  const server = path.join(app, 'Contents', 'Resources', 'server');
  fs.mkdirSync(server, { recursive: true });
  for (const rel of shippedFromRepo()) {
    const dest = path.join(server, rel === 'package.json' ? 'package.json' : rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.cpSync(path.join(ROOT, rel), dest, { recursive: true });
  }
  for (const rel of shippedExtras()) {
    fs.cpSync(path.join(ROOT, 'scripts', 'bridge-app', rel), path.join(server, path.basename(rel)), { recursive: true });
  }
  return { app, server };
}

function fakeHome(envText) {
  const home = tmp('hmx216-home-');
  const state = path.join(home, 'Library', 'Application Support', 'HyprMux');
  fs.mkdirSync(state, { recursive: true, mode: 0o700 });
  if (envText !== null) fs.writeFileSync(path.join(state, '.env'), envText, { mode: 0o600 });
  return home;
}

function listen(handler) {
  return new Promise((resolve) => {
    const srv = http.createServer(handler);
    srv.listen(0, '127.0.0.1', () => resolve({ port: srv.address().port, close: () => new Promise((r) => srv.close(r)) }));
  });
}

// Fake Bridge server: POST /api/pair/start answers only the right bearer token.
const fakeServer = () => listen((req, res) => {
  res.setHeader('content-type', 'application/json');
  if (req.method !== 'POST' || req.url !== '/api/pair/start') { res.writeHead(404); return res.end('{"error":"not_found"}'); }
  if (req.headers.authorization !== `Bearer ${TOKEN}`) { res.writeHead(401); return res.end('{"error":"unauthorized"}'); }
  res.end(JSON.stringify({ qr: QR, code: 'ABCDEFGH', expiresAt: Date.now() + 600000 }));
});
// Fake discovery listener (lib/discovery.js): GET /api/pair/hello names the server port.
const fakeHello = (serverPort) => listen((req, res) => {
  res.setHeader('content-type', 'application/json');
  if (req.method !== 'GET' || req.url !== '/api/pair/hello') { res.writeHead(404); return res.end('{}'); }
  res.end(JSON.stringify({ app: 'cmux-remote', version: '0.0.0', serverId: 'example-id', port: serverPort }));
});

function run(cmd, args, { home, cwd, env = {} }) {
  return new Promise((resolve) => {
    // A decoy PORT/SERVER_TOKEN in the shell environment: the bundled CLI must ignore it, as the runtime does.
    const c = spawn(cmd, args, { cwd, env: { PATH: process.env.PATH, HOME: home, PORT: '1', SERVER_TOKEN: 'example-wrong-token', ...env } });
    let stdout = ''; let stderr = '';
    c.stdout.on('data', (d) => { stdout += d; }); c.stderr.on('data', (d) => { stderr += d; });
    c.on('error', (e) => resolve({ code: -1, stdout, stderr: `${stderr}${e.message}` }));   // missing file: fail, never hang
    c.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

// A CWD with its own dotenv file (wrong port, wrong token): the bundled CLI must not read it.
function decoyCwd() {
  const d = tmp('hmx216-cwd-');
  fs.writeFileSync(path.join(d, '.env'), 'PORT=1\nSERVER_TOKEN=example-wrong-token\n');
  return d;
}

function assertPaired(r) {
  assert.strictEqual(r.code, 0, r.stderr);
  assert.ok(r.stdout.split('\n').includes(QR), 'the raw link sits on its own line');
  assert.ok(/[█▀▄]/.test(r.stdout), 'a QR is drawn');
  assert.ok(!r.stdout.includes(TOKEN) && !r.stderr.includes(TOKEN), 'the token is never printed');
}

test('bundle: the CLI reads PORT and SERVER_TOKEN from the Bridge state dir, not the CWD, env or server dir', async () => {
  const { server } = fakeBundle();
  assert.ok(!fs.existsSync(path.join(server, 'loadenv.js')), 'the bundle ships no loadenv.js; the CLI must not need it');
  const s = await fakeServer();
  try {
    // A dotenv file next to server/ with a wrong token must not be used either.
    fs.writeFileSync(path.join(server, '.env'), 'SERVER_TOKEN=example-wrong-token\n');
    const home = fakeHome(`# example\nPORT=${s.port}\nSERVER_TOKEN="${TOKEN}"\nHMX_DISCOVERY_PORT=1\n`);
    const r = await run(process.execPath, [path.join(server, 'bin', 'cmux-remote-pair.js')], { home, cwd: decoyCwd() });
    assertPaired(r);
    const only = await run(process.execPath, [path.join(server, 'bin', 'cmux-remote-pair.js'), '--link'], { home, cwd: decoyCwd() });
    assert.strictEqual(only.code, 0, only.stderr);
    assert.strictEqual(only.stdout, `${QR}\n`);
  } finally { await s.close(); }
});

test('bundle: no PORT in the state env file -> the discovery hello names the port', async () => {
  const { server } = fakeBundle();
  const s = await fakeServer();
  const h = await fakeHello(s.port);
  try {
    const home = fakeHome(`SERVER_TOKEN=${TOKEN}\nHMX_DISCOVERY_PORT=${h.port}\n`);
    assertPaired(await run(process.execPath, [path.join(server, 'bin', 'cmux-remote-pair.js')], { home, cwd: decoyCwd() }));
  } finally { await s.close(); await h.close(); }
});

test('bundle: wrong token or no Bridge -> exit 1 with a plain message, token never printed', async () => {
  const { server } = fakeBundle();
  const cli = path.join(server, 'bin', 'cmux-remote-pair.js');
  const s = await fakeServer();
  try {
    const bad = await run(process.execPath, [cli], { home: fakeHome(`PORT=${s.port}\nSERVER_TOKEN=example-other-token\n`), cwd: decoyCwd() });
    assert.strictEqual(bad.code, 1);
    assert.match(bad.stderr, /refused \(401 unauthorized\)\. SERVER_TOKEN in .*HyprMux.* does not match/);
    assert.ok(!bad.stderr.includes('example-other-token'));
  } finally { await s.close(); }
  // A closed discovery port, never the default 47380: a real Bridge on the test Mac would answer there.
  const gone = await listen(() => {}); await gone.close();
  const dead = await run(process.execPath, [cli], { home: fakeHome(`HMX_DISCOVERY_PORT=${gone.port}\n`), cwd: decoyCwd() });
  assert.strictEqual(dead.code, 1);
  assert.doesNotMatch(dead.stderr, /Cannot find module/);
  assert.match(dead.stderr, /HyprMux Bridge is not running/);
});

const bun = spawnSync('sh', ['-c', 'command -v bun'], { encoding: 'utf8' }).stdout.trim();
test('bundle: hyprmux-bin/cmux-remote-pair runs the CLI with the bundled runtime (node-compat, bun)', { skip: !bun && 'bun not on PATH' }, async () => {
  const { app, server } = fakeBundle();
  fs.mkdirSync(path.join(app, 'Contents', 'MacOS'), { recursive: true });
  fs.symlinkSync(bun, path.join(app, 'Contents', 'MacOS', 'hyprmux-runtime'));
  const s = await fakeServer();
  try {
    const home = fakeHome(`PORT=${s.port}\nSERVER_TOKEN=${TOKEN}\n`);
    // PATH without node: the wrapper must not need one.
    assertPaired(await run(path.join(server, 'hyprmux-bin', 'cmux-remote-pair'), [], { home, cwd: decoyCwd(), env: { PATH: '/usr/bin:/bin' } }));
  } finally { await s.close(); }
});

// Every bundled script that runs from disk (not compiled into hyprmux-runtime) must find every relative module
// it requires inside the shipped set. The 0.6.46 trap: bin/cmux-remote-pair.js -> ../loadenv.
test('bundle: every on-disk entry point resolves its relative requires inside the shipped files', () => {
  const { server } = fakeBundle();
  const has = (p) => [p, `${p}.js`, `${p}.json`, path.join(p, 'index.js')].find((c) => { try { return fs.statSync(c).isFile(); } catch (_) { return false; } });
  const binDir = path.join(server, 'bin');
  const entries = fs.readdirSync(binDir).filter((f) => f.endsWith('.js')).map((f) => path.join(binDir, f));
  // lib scripts the bin shell launchers run: "$NODE" "$HERE/lib/x.js"
  for (const f of fs.readdirSync(binDir).filter((x) => !x.endsWith('.js'))) {
    for (const m of fs.readFileSync(path.join(binDir, f), 'utf8').matchAll(/\$HERE\/(lib\/[\w.-]+\.js)/g)) entries.push(path.join(server, m[1]));
  }
  entries.push(path.join(server, 'radar', 'hook-receiver.js'), path.join(server, 'assistant', 'hmx-assist.js'));
  const seen = new Set(); const missing = [];
  const walk = (file) => {
    if (seen.has(file) || !file.endsWith('.js')) return;
    seen.add(file);
    const src = fs.readFileSync(file, 'utf8');
    for (const m of src.matchAll(/require\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*\)/g)) {
      const hit = has(path.resolve(path.dirname(file), m[1]));
      if (hit) walk(hit); else missing.push(`${path.relative(server, file)} -> ${m[1]}`);
    }
  };
  for (const e of entries) { assert.ok(fs.existsSync(e), `entry ${path.relative(server, e)} is shipped`); walk(e); }
  assert.deepStrictEqual(missing, []);
  assert.ok(seen.size >= entries.length);
});

// The shell launchers in hyprmux-bin/ (what the Bridge and users run) point at "$HERE/../<path>": each target must be
// shipped, or the launcher fails the way bin/cmux-remote-pair.js did in 0.6.47. node-compat/node points out of
// server/ at Contents/MacOS/hyprmux-runtime, which package-bridge.sh installs; only its relative shape is checked.
test('bundle: every hyprmux-bin launcher target is shipped', () => {
  const { server } = fakeBundle();
  const dir = path.join(server, 'hyprmux-bin');
  const launchers = fs.readdirSync(dir);
  assert.ok(launchers.includes('cmux-remote-pair'), 'the pair launcher ships');
  const missing = [];
  for (const f of launchers) {
    const src = fs.readFileSync(path.join(dir, f), 'utf8');
    const targets = [...src.matchAll(/"\$HERE\/(\.\.\/[^"$]+)"/g)].map((m) => m[1]);
    assert.ok(targets.length > 0, `${f} names its target`);
    for (const t of targets) if (!fs.existsSync(path.resolve(dir, t))) missing.push(`hyprmux-bin/${f} -> ${t}`);
  }
  assert.deepStrictEqual(missing, []);
  const compat = fs.readFileSync(path.join(server, 'node-compat', 'node'), 'utf8');
  assert.match(compat, /"\$HERE\/\.\.\/\.\.\/\.\.\/MacOS\/hyprmux-runtime"/, 'node-compat runs Contents/MacOS/hyprmux-runtime');
});
