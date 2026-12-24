#!/usr/bin/env node
'use strict';
// cmux-remote-pair — show a pairing QR for the native app. Asks the LOCAL server for a one-time code,
// authenticating with the server's SERVER_TOKEN (never printed), and prints the QR for a phone camera, then
// the raw link on its own line so it can be pasted, or opened in the simulator:
//   xcrun simctl openurl booted "$(cmux-remote-pair --link)"
//
//   cmux-remote-pair          QR, then the link, then when it expires
//   cmux-remote-pair --link   just the link (for scripts)
//
// Where PORT and SERVER_TOKEN come from:
//   HyprMux Bridge app (this file under <App>.app/Contents/Resources/server/bin): only the Bridge state-dir
//     env file (~/Library/Application Support/HyprMux, lib/hm-home bridgeStateDir), the one the Bridge agents run
//     with; the shell environment is ignored, as the bundled runtime ignores it. No PORT there: the discovery
//     hello on 127.0.0.1:HMX_DISCOVERY_PORT (default 47380) names the server port.
//   Hand install: the environment, then the dotenv file in the CWD (what the server's loadenv reads), then the
//     dotenv file next to server.js (SERVER_TOKEN only). PORT defaults to 8080.
// A server with no SERVER_TOKEN needs none: it only answers a local request.
// Requires only lib/ (shipped in the bundle by scripts/bridge-app/build-runtime.sh); never ../loadenv.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { encode, toTerminal } = require('../lib/qr');
const { bridgeStateDir, inBridgeBundle } = require('../lib/hm-home');
const { LIMITS } = require('../config/limits');

const DISCOVERY_PORT_DEFAULT = 47380;
const ENV_NAME = '.env';

// KEY=value lines of a dotenv file (quotes stripped); {} when it cannot be read.
function readEnvFile(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (_) { return {}; }
  const out = {};
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = /^([\w.-]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (!m || m[1] in out) continue;
    const v = m[2];
    out[m[1]] = (v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'")) ? v.slice(1, -1) : v;
  }
  return out;
}

// SERVER_TOKEN=... out of a dotenv file, and nothing else in it.
function tokenFromEnvFile(file) { return readEnvFile(file).SERVER_TOKEN || ''; }

const validPort = (v) => { const n = Number(v); return Number.isInteger(n) && n > 0 && n < 65536 ? n : 0; };

/** -> { bundle, port, token, discoveryPort, envFile } */
function settings(env, serverDir, cwd, homeDir) {
  if (inBridgeBundle(serverDir)) {
    const envFile = path.join(bridgeStateDir(homeDir), ENV_NAME);
    const f = readEnvFile(envFile);
    return { bundle: true, envFile, port: validPort(f.PORT), token: f.SERVER_TOKEN || '',
      discoveryPort: validPort(f.HMX_DISCOVERY_PORT) || DISCOVERY_PORT_DEFAULT };
  }
  const local = readEnvFile(path.join(cwd, ENV_NAME));
  return { bundle: false, envFile: null, port: validPort(env.PORT || local.PORT) || 8080,
    token: env.SERVER_TOKEN || local.SERVER_TOKEN || tokenFromEnvFile(path.join(serverDir, ENV_NAME)), discoveryPort: 0 };
}

// The Bridge's loopback discovery hello names the real server port (lib/discovery.js). 0 when it does not answer.
async function portFromHello(discoveryPort) {
  try {
    const r = await fetch(`http://127.0.0.1:${discoveryPort}/api/pair/hello`, { signal: AbortSignal.timeout(LIMITS.pair.helloTimeoutMs) });
    const b = await r.json();
    return r.ok && b && b.app === 'cmux-remote' ? validPort(b.port) : 0;
  } catch (_) { return 0; }
}

async function main(argv, env, out, err, serverDir = path.join(__dirname, '..'), opts = {}) {
  const linkOnly = argv.includes('--link');
  const s = settings(env, serverDir, opts.cwd || process.cwd(), opts.homeDir || os.homedir());
  let port = s.port;
  if (s.bundle && !port) port = await portFromHello(s.discoveryPort);
  if (!port) {
    err(`cmux-remote-pair: HyprMux Bridge is not running (no PORT in ${s.envFile}, no hello on 127.0.0.1:${s.discoveryPort}).`);
    return 1;
  }
  let r;
  try {
    r = await fetch(`http://127.0.0.1:${port}/api/pair/start`, {
      method: 'POST',
      headers: s.token ? { authorization: `Bearer ${s.token}` } : {},
    });
  } catch (_) {
    err(s.bundle
      ? `cmux-remote-pair: no server on 127.0.0.1:${port}. Is HyprMux Bridge running?`
      : `cmux-remote-pair: no server on 127.0.0.1:${port}. Start it with \`cmux-remote-server\` (or set PORT).`);
    return 1;
  }
  const body = await r.json().catch(() => ({}));
  if (!r.ok || !body.qr) {
    err(`cmux-remote-pair: the server refused (${r.status} ${body.error || 'unexpected reply'}).`
      + (r.status === 401 ? (s.bundle ? ` SERVER_TOKEN in ${s.envFile} does not match.` : ' Set SERVER_TOKEN to the server\'s token.') : ''));
    return 1;
  }
  if (linkOnly) { out(body.qr); return 0; }
  const qr = encode(body.qr, { ecc: 'M' });
  out(toTerminal(qr));
  out('');
  out(body.qr);
  out('');
  out(`One-time code ${body.code}, good until ${new Date(body.expiresAt).toLocaleTimeString()} (10 minutes).`);
  return 0;
}

if (require.main === module) {
  main(process.argv.slice(2), process.env, (s) => console.log(s), (s) => console.error(s))
    .then((code) => { process.exitCode = code; });
}
module.exports = { main, tokenFromEnvFile, readEnvFile, settings };
