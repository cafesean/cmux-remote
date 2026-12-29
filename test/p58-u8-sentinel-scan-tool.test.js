'use strict';
// p58 U8 sentinel scan TOOL (scripts/p58-sentinel-scan.sh, specs § 13.12, § 7; implementation § U8). The tool the
// final scan on the release candidate runs over the artifact folders of the run: it must
// find every leak form, fail on a missing artifact and on an artifact whose seeded canary it cannot see, and never
// print the sentinel. Example values only.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const { execFileSync, spawnSync } = require('child_process');
const T = require('../scripts/p58-sentinel-scan');

const SH = path.join(__dirname, '..', 'scripts', 'p58-sentinel-scan.sh');
const SENTINEL = T.SENTINEL_PREFIX + 'Xq7' + crypto.randomBytes(9).toString('hex');   // per run, example only
const CANARY = 'HMX-CANARY-' + crypto.randomBytes(9).toString('hex');

function rig(files) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'p58-scan-'));
  fs.writeFileSync(path.join(d, 'secret'), SENTINEL + '\n'); fs.writeFileSync(path.join(d, 'canary'), CANARY + '\n');
  for (const [rel, body] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(d, rel)), { recursive: true }); fs.writeFileSync(path.join(d, rel), body); }
  return d;
}
function run(d, artifacts) {
  const args = ['--secret-file', path.join(d, 'secret'), '--canary-file', path.join(d, 'canary')];
  for (const [n, p] of artifacts) args.push('--artifact', n + '=' + path.join(d, p));
  const r = spawnSync('sh', [SH, ...args], { encoding: 'utf8' });
  return { code: r.status, out: r.stdout + r.stderr };
}
const clean = 'unlock.requested\nunlock.ok ms=4100\n' + CANARY + '\n';

test('U8 tool: clean artifacts with their canary PASS, output never holds the sentinel or canary', () => {
  const d = rig({ 'logs/bridge.log': clean, 'crash/node.ips': '{"x":1,"m":"' + CANARY + '"}' });
  const r = run(d, [['bridge-log', 'logs'], ['crash', 'crash/node.ips']]);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /artifact=bridge-log ok files=1 control=found hits=0/);
  assert.match(r.out, /RESULT PASS/);
  assert.ok(!r.out.includes(SENTINEL) && !r.out.includes(SENTINEL.slice(T.SENTINEL_PREFIX.length)) && !r.out.includes(CANARY));
});

test('U8 tool: every leak form seeded into a log is found and named (positive controls per form)', () => {
  for (const [form, needle] of T.forms(SENTINEL)) {
    const d = rig({ 'logs/bridge.log': clean + 'line ' + needle + ' end\n' });
    const r = run(d, [['bridge-log', 'logs']]);
    assert.equal(r.code, 1, form);
    assert.ok(r.out.includes(form), form + ' named: ' + r.out);
    assert.ok(!r.out.includes(SENTINEL), 'no sentinel in output');
  }
});

test('U8 tool: forms cover raw, UTF-16, hex, base64 at each alignment, base64url, percent, tail, key codes and names', () => {
  const names = T.forms(SENTINEL).map(([n]) => n);
  for (const n of ['sentinel:raw', 'sentinel:utf16le', 'sentinel:hex', 'sentinel:HEX', 'sentinel:percent', 'sentinel:base64@0',
    'sentinel:base64@1', 'sentinel:base64@2', 'sentinel:base64url@1', 'tail:raw', 'tail:hex', 'keycodes","', 'keynames","']) assert.ok(names.includes(n), n);
  const keys = T.forms(SENTINEL).find(([n]) => n === 'keycodes","')[1];
  const { KEYCODES } = require('../lib/mac-screen');
  assert.ok(keys.startsWith([KEYCODES.h, KEYCODES.m, KEYCODES.x, KEYCODES['-']].join(',')), 'key codes from the one map');
  assert.deepEqual(T.selfCheck(SENTINEL), []);
});

test('U8 tool: base64 of the sentinel inside a longer buffer (any offset) is found', () => {
  for (let k = 0; k < 3; k++) {
    const b64 = Buffer.concat([crypto.randomBytes(k + 5), Buffer.from(SENTINEL), crypto.randomBytes(4)]).toString('base64');
    const d = rig({ 'proxy/capture.txt': CANARY + '\nbody=' + b64 + '\n' });
    const r = run(d, [['tls-proxy', 'proxy']]);
    assert.equal(r.code, 1, 'offset ' + k + ': ' + r.out);
    assert.match(r.out, /sentinel:base64/);
  }
});

test('U8 tool: a missing artifact FAILS (never a silent pass)', () => {
  const d = rig({ 'logs/bridge.log': clean });
  const r = run(d, [['bridge-log', 'logs'], ['crash', 'DiagnosticReports']]);
  assert.equal(r.code, 1);
  assert.match(r.out, /artifact=crash FAIL missing_or_unreadable code=ENOENT/);
  assert.match(r.out, /RESULT FAIL/);
});

test('U8 tool: an artifact without its seeded canary FAILS (the scan cannot see into it)', () => {
  const d = rig({ 'logs/bridge.log': 'unlock.ok\n', 'empty/.keep': '' });
  const r = run(d, [['bridge-log', 'logs'], ['empty', 'empty']]);
  assert.equal(r.code, 1);
  assert.match(r.out, /artifact=bridge-log FAIL files=1 control=missing hits=0/);
  assert.match(r.out, /artifact=empty FAIL files=1 control=missing/);
});

test('U8 tool: a gzip log is read inside (canary found, sentinel found)', () => {
  const d = rig({ 'logs/old.log.gz': zlib.gzipSync(clean + 'x ' + SENTINEL + '\n') });
  const r = run(d, [['bridge-log', 'logs']]);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /control=found hits=\d+ forms=sentinel:raw/);
  assert.match(r.out, /in=old\.log\.gz/);
});

test('U8 tool: a .logarchive is read through log show --archive (runner injected), unreadable archive FAILS', () => {
  const d = rig({ 'mac.logarchive/Info.plist': 'binary' });
  const seen = [];
  const ok = T.scan({ secret: SENTINEL, canary: CANARY, artifacts: [{ name: 'oslog', path: path.join(d, 'mac.logarchive') }],
    run: (cmd, args) => { seen.push([cmd, args[0], args[1]]); return Buffer.from('hyprmux.unlock unlock.requested\n' + CANARY + '\n'); } });
  assert.equal(ok.ok, true, ok.lines.join('\n'));
  assert.deepEqual(seen[0], ['log', 'show', '--archive']);
  const bad = T.scan({ secret: SENTINEL, canary: CANARY, artifacts: [{ name: 'oslog', path: path.join(d, 'mac.logarchive') }],
    run: () => { const e = new Error('log failed'); e.code = 'ELOG'; throw e; } });
  assert.equal(bad.ok, false);
  assert.match(bad.lines.join('\n'), /artifact=oslog FAIL missing_or_unreadable code=ELOG/);
});

test('U8 tool: the sentinel is never taken from argv, and secret and canary must differ', () => {
  const d = rig({ 'logs/bridge.log': clean });
  const viaArgv = spawnSync('sh', [SH, '--secret', SENTINEL, '--artifact', 'l=' + path.join(d, 'logs')], { encoding: 'utf8' });
  assert.equal(viaArgv.status, 2);
  assert.ok(!(viaArgv.stdout + viaArgv.stderr).includes(SENTINEL));
  fs.writeFileSync(path.join(d, 'canary'), SENTINEL);
  const same = run(d, [['bridge-log', 'logs']]);
  assert.equal(same.code, 2);
  assert.match(same.out, /must be set and distinct/);
});

test('U8 tool: normal Bridge log words (specs § 7 vocabulary) pass when the canary is seeded (no false hit)', () => {
  // Normal unlock log lines (specs § 7 vocabulary) plus the Bridge's own words never trip a form.
  const lines = ['unlock.requested', 'unlock.refused reason=rate_limited', 'unlock.typed', 'unlock.ok ms=4210', 'unlock.fail reason=rejected',
    'screen-input: n=12 keys a,b,c', 'send: pasted 120 chars', 'lock_wake ms=320'];
  const d = rig({ 'logs/bridge.log': lines.join('\n') + '\n' + CANARY + '\n', 'logs/tunnel.log': 'connected\n' + CANARY + '\n' });
  const r = run(d, [['bridge-log', 'logs']]);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /files=2 control=found hits=0/);
});
