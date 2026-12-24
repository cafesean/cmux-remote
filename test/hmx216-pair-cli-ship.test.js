'use strict';
// HMX-216 BR-PAIRCLI2: installed HyprMux Bridge 0.6.54 died on
//   node "Contents/Resources/server/bin/cmux-remote-pair.js" --link  ->  Error: Cannot find module '../loadenv'
// because build-runtime.sh copies bin/ and lib/ but not the repo-root loadenv.js the CLI required, and the 4d3dda5
// fix (0.6.48-0.6.51 line) never reached the 0.6.52+ line, which was cut from 0.6.47. These tests check the server
// folder the REAL packager step produces (test/helpers/bridge-shipped-server.js), not a copy list read by regex.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { ROOT, shippedServerDir, shippedBundle, listFiles, tmp } = require('./helpers/bridge-shipped-server');

// package-bridge.sh ships build-runtime.sh's server folder whole; if that copy changes, these tests must follow it.
test('ship: package-bridge.sh copies the build-runtime.sh server folder whole into Contents/Resources/server', () => {
  const pkg = fs.readFileSync(path.join(ROOT, 'scripts', 'bridge-app', 'package-bridge.sh'), 'utf8');
  assert.match(pkg, /build-runtime\.sh \$RT/);
  assert.match(pkg, /cp -R \$RT\/server "\$C\/Resources\/server"/);
});

// Every script that runs from disk in the shipped folder (bin/*.js, the lib scripts the bin shell launchers run,
// the hyprmux-bin launcher targets, the hook receiver, the assistant) must resolve every relative require, all the
// way down, inside the shipped files.
test('ship: every bin/*.js and on-disk entry point resolves its relative requires inside the shipped server folder', () => {
  const server = shippedServerDir();
  const shipped = new Set(listFiles(server));
  const has = (p) => [p, p + '.js', p + '.json', path.join(p, 'index.js')].find((c) => shipped.has(path.relative(server, c)));
  const binDir = path.join(server, 'bin');
  const bins = fs.readdirSync(binDir);
  const entries = bins.filter((f) => f.endsWith('.js')).map((f) => path.join(binDir, f));
  assert.ok(entries.length >= 1, 'bin/ ships at least one .js entry point');
  for (const f of bins.filter((x) => !x.endsWith('.js'))) {
    for (const m of fs.readFileSync(path.join(binDir, f), 'utf8').matchAll(/\$HERE\/(lib\/[\w.-]+\.js)/g)) entries.push(path.join(server, m[1]));
  }
  const hmxBin = path.join(server, 'hyprmux-bin');
  for (const f of fs.readdirSync(hmxBin)) {
    for (const m of fs.readFileSync(path.join(hmxBin, f), 'utf8').matchAll(/\$HERE\/\.\.\/([\w./-]+\.js)/g)) entries.push(path.join(server, m[1]));
  }
  entries.push(path.join(server, 'radar', 'hook-receiver.js'), path.join(server, 'assistant', 'hmx-assist.js'));
  const seen = new Set(); const missing = [];
  const walk = (file) => {
    if (seen.has(file)) return;
    seen.add(file);
    if (!file.endsWith('.js')) return;
    for (const m of fs.readFileSync(file, 'utf8').matchAll(/require\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*\)/g)) {
      const hit = has(path.resolve(path.dirname(file), m[1]));
      if (hit) walk(hit); else missing.push(path.relative(server, file) + ' -> ' + m[1]);
    }
  };
  for (const e of entries) {
    assert.ok(shipped.has(path.relative(server, e)), 'entry ' + path.relative(server, e) + ' is shipped');
    walk(e);
  }
  assert.deepStrictEqual(missing, []);
});

// The exact field symptom: run the shipped bin/cmux-remote-pair.js from the shipped folder with node. It must not
// die on a missing module. (No Bridge answers in the fake home, so it exits 1 with a plain message; that is fine.)
test('ship: node <shipped server>/bin/cmux-remote-pair.js --link never fails with "Cannot find module"', () => {
  const { server } = shippedBundle();
  const home = tmp('hmx216-home-');
  const state = path.join(home, 'Library', 'Application Support', 'HyprMux');
  fs.mkdirSync(state, { recursive: true, mode: 0o700 });
  // Discovery and server port 1: nothing answers there, so a real Bridge on the test Mac is never asked.
  fs.writeFileSync(path.join(state, '.env'), 'HMX_DISCOVERY_PORT=1\nPORT=1\n', { mode: 0o600 });
  const r = spawnSync(process.execPath, [path.join(server, 'bin', 'cmux-remote-pair.js'), '--link'], {
    encoding: 'utf8', cwd: tmp('hmx216-cwd-'), timeout: 20000,
    env: { HOME: home, PATH: '/usr/bin:/bin', HMX_DISCOVERY_PORT: '1', PORT: '1' },
  });
  assert.doesNotMatch(r.stderr, /Cannot find module/, r.stderr);
  assert.notStrictEqual(r.status, null, 'the CLI exits on its own');
});
