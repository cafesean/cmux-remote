'use strict';
// k266: a migrated Mac has LocalHostName 'example-host-9' but ComputerName 'Mac mini'. The human-facing
// machine label is the macOS Computer Name; ids and registry keys are untouched.
const test = require('node:test');
const assert = require('node:assert');
const { machineLabel } = require('../lib/machine-label');

const HOST = 'example-host-9';

test('k266: label is the Computer Name when the reader returns it', () => {
  assert.equal(machineLabel({ env: {}, hostname: HOST, platform: 'darwin', readComputerName: () => 'Mac mini\n' }), 'Mac mini');
});

test('k266: the auto-written hostname label is replaced by the Computer Name', () => {
  assert.equal(machineLabel({ env: { CMUX_MACHINE_LABEL: HOST }, hostname: HOST + '.local', platform: 'darwin', readComputerName: () => 'Mac mini' }), 'Mac mini');
});

test('k266: falls back to the hostname when the reader throws', () => {
  assert.equal(machineLabel({ env: {}, hostname: HOST, platform: 'darwin', readComputerName: () => { throw new Error('no scutil'); } }), HOST);
});

test('k266: falls back off darwin or on an empty answer, without calling the reader off darwin', () => {
  let called = 0;
  assert.equal(machineLabel({ env: {}, hostname: HOST, platform: 'linux', readComputerName: () => { called++; return 'x'; } }), HOST);
  assert.equal(called, 0);
  assert.equal(machineLabel({ env: {}, hostname: HOST, platform: 'darwin', readComputerName: () => '  ' }), HOST);
});

test('k266: an explicit custom label is kept', () => {
  assert.equal(machineLabel({ env: { CMUX_MACHINE_LABEL: 'Studio' }, hostname: HOST, platform: 'darwin', readComputerName: () => 'Mac mini' }), 'Studio');
});

test('k266: the machine id does not depend on the label', () => {
  const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'server.js'), 'utf8');
  assert.match(src, /LOCAL_MACHINE_ID = \(\) => `mac-\$\{String\(pairing\.serverId\)\.slice\(0, 8\)\}`/);
});
