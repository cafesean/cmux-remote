'use strict';
// Bridge 0.2.7: the .env the HyprMux Bridge writes (State.swift ensure()); RSW-10: the Mac screen is on with no key,
// and a person's own 0 for a key keeps that part off.
// A child node runs in a temp dir holding that .env, loads it with loadenv.js (as server/bridge do) and
// builds lib/mac-screen with the resulting env. No real capture, no real input.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const PROBE = `require(${JSON.stringify(path.join(ROOT, 'loadenv'))});
const { createMacScreen } = require(${JSON.stringify(path.join(ROOT, 'lib', 'mac-screen'))});
const s = createMacScreen({ env: process.env, secret: 'synthetic', socket: '/tmp/x.sock', log: () => {} });
process.stdout.write(JSON.stringify({ flags: s.flags, devices: process.env.DEVICES_FILE, plan: process.env.HMX_PLAN_STATE_DIR }));`;

function bridgeEnv(stateDir, extra = []) {
  // Same shape and quoting as BridgeState.ensure() on first run.
  return ['# HyprMux Bridge server (written on first run; 0600).', 'PORT=4123', 'HOST=127.0.0.1',
    `DEVICES_FILE="${stateDir}/devices.json"`, `HMX_PLAN_STATE_DIR="${stateDir}"`, 'HMX_HUB_URL=https://hub.appmatic.io',
    ...extra].join('\n') + '\n';
}

function probe(envText) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'b027-'));
  try {
    fs.writeFileSync(path.join(dir, '.env'), envText, { mode: 0o600 });
    const env = { PATH: process.env.PATH, HOME: dir };   // no SCREEN_* from the test runner
    return { dir, out: JSON.parse(execFileSync(process.execPath, ['-e', PROBE], { cwd: dir, env, encoding: 'utf8' })) };
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

const STATE = '/Users/someone/Library/Application Support/HyprMux';

test('Bridge .env with no screen keys: mac-screen view + control on', () => {
  const { out } = probe(bridgeEnv(STATE));
  assert.deepEqual(out.flags, { view: true, control: true });
});

test('quoted values with spaces load unquoted', () => {
  const { out } = probe(bridgeEnv(STATE));
  assert.equal(out.devices, STATE + '/devices.json');
  assert.equal(out.plan, STATE);
});

test('a user SCREEN_CONTROL=0 keeps control off, view on', () => {
  const { out } = probe(bridgeEnv(STATE, ['SCREEN_CONTROL=0']));
  assert.deepEqual(out.flags, { view: true, control: false });
});

test('a user SCREEN_VIEW=0 + SCREEN_CONTROL=0 keeps both off; an old =1 line stays on', () => {
  assert.deepEqual(probe(bridgeEnv(STATE, ['SCREEN_VIEW=0', 'SCREEN_CONTROL=0'])).out.flags, { view: false, control: false });
  assert.deepEqual(probe(bridgeEnv(STATE, ['SCREEN_VIEW=1', 'SCREEN_CONTROL=1'])).out.flags, { view: true, control: true });
});

test('a user SCREEN_VIEW=false (any case, like no / off) keeps view off', () => {
  assert.deepEqual(probe(bridgeEnv(STATE, ['SCREEN_VIEW=false'])).out.flags, { view: false, control: true });
  assert.deepEqual(probe(bridgeEnv(STATE, ['SCREEN_VIEW=FALSE', 'SCREEN_CONTROL=Off'])).out.flags, { view: false, control: false });
});

test('the quoted .env survives a shell source', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'b027sh-'));
  try {
    fs.writeFileSync(path.join(dir, '.env'), bridgeEnv(STATE), { mode: 0o600 });
    const got = execFileSync('/bin/sh', ['-c', 'set -a; . ./.env; printf %s "$DEVICES_FILE|$PORT"'], { cwd: dir, encoding: 'utf8', env: { PATH: '/usr/bin:/bin' } });
    assert.equal(got, STATE + '/devices.json|4123');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
