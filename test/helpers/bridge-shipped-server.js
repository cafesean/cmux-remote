'use strict';
// HMX-216 BR-PAIRCLI2: the server folder exactly as the packager ships it. Runs the REAL
// scripts/bridge-app/build-runtime.sh (the step package-bridge.sh copies to Contents/Resources/server) with a stand-in
// bun that answers the pinned version and writes an empty runtime binary, so no bun compile and no download happen.
// build-runtime.sh ships `git archive HEAD`, so this is the committed tree, not uncommitted edits.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..', '..');
const BUILD = path.join(ROOT, 'scripts', 'bridge-app', 'build-runtime.sh');

function tmp(prefix) { return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix))); }

let built = null;
// <out>/server as build-runtime.sh leaves it; built once per test process.
function shippedServerDir() {
  if (built) return built;
  const version = /^BUN_VERSION=(\S+)/m.exec(fs.readFileSync(BUILD, 'utf8'))[1];
  const fakeBin = tmp('hmx216-fakebun-');
  fs.writeFileSync(path.join(fakeBin, 'bun'), [
    '#!/bin/sh',
    'if [ "$1" = "--version" ]; then echo ' + version + '; exit 0; fi',
    'while [ $# -gt 0 ]; do if [ "$1" = "--outfile" ]; then : > "$2"; fi; shift; done',
    '',
  ].join('\n'), { mode: 0o755 });
  const out = path.join(tmp('hmx216-rt-'), 'rt');
  const r = spawnSync('zsh', [BUILD, out], {
    encoding: 'utf8',
    env: { ...process.env, PATH: fakeBin + ':' + process.env.PATH, HYPRMUX_BUN_CACHE: path.join(fakeBin, 'no-cache') },
  });
  if (r.status !== 0) throw new Error('build-runtime.sh exit ' + r.status + ': ' + r.stderr);
  built = path.join(out, 'server');
  return built;
}

// A fresh <tmp>/HyprMux Bridge.app/Contents/Resources/server copied from the shipped folder, the way
// package-bridge.sh does (cp -R $RT/server "$C/Resources/server").
function shippedBundle() {
  const app = path.join(tmp('hmx216-pair-'), 'HyprMux Bridge.app');
  const server = path.join(app, 'Contents', 'Resources', 'server');
  fs.mkdirSync(path.dirname(server), { recursive: true });
  fs.cpSync(shippedServerDir(), server, { recursive: true });
  return { app, server };
}

// Every file under dir, relative, sorted.
function listFiles(dir) {
  const out = [];
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p); else out.push(path.relative(dir, p));
    }
  };
  walk(dir);
  return out.sort();
}

module.exports = { ROOT, BUILD, shippedServerDir, shippedBundle, listFiles, tmp };
