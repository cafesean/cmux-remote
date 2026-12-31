'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { LIMITS, COPY, get } = require('../config/limits');

test('config/limits.js holds every moved key with its old value', () => {
  assert.equal(LIMITS.machineLabel.scutilTimeoutMs, 3000);
  assert.equal(COPY.defaultMachineLabel, 'My Mac');
  assert.equal(LIMITS.listBuild.choicePeek, true);
  assert.deepEqual({ ...LIMITS.choice }, {
    choiceScreenTailRows: 40, choiceScreenTimeoutMs: 1500, choiceScreenTtlMs: 1500, choicePeekUnchangedMs: 60000, choiceCacheMax: 64,
    menuFooterTailRows: 4, slashFreshReadMs: 5000, slashReadDelayMs: 700,   // p65 S1
    choiceOptionsMax: 9, choiceLabelMax: 200, choiceReadbackTimeoutMs: 4000, choiceReadbackPollMs: 150,
    askFormQuestionsMax: 8, askFormOtherMax: 500, askFormLookbackRows: 16, askFormStepTimeoutMs: 4000,
    askFormRelayTimeoutMs: 90000,
  });
  assert.equal(require('../sessions/choice').LIMITS, LIMITS.choice);
});

test('get() logs a missing key once', () => {
  const orig = console.warn; const seen = [];
  console.warn = (m) => seen.push(m);
  try { get('nope', 'x'); get('nope', 'x'); } finally { console.warn = orig; }
  assert.deepEqual(seen, ['config-missing nope.x']);
});
