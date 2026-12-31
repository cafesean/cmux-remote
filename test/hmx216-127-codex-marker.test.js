'use strict';
// HMX-216 #127: Codex marks the selected row of its numbered selectors with › (U+203A). Without it in
// MARKER_GLYPHS no row is marked, so Codex /model, approval and trust prompts never became answer buttons.
// Grids are built from example screen text through the Bridge's own capture-to-grid path (lib/tmux-grid.js).
const test = require('node:test');
const assert = require('node:assert/strict');
const { ansiToGrid } = require('../lib/tmux-grid');
const { menuChoice } = require('../public/menuparse.js');

const gridOf = (lines, rows = 24) => ansiToGrid(lines.join('\n'), { columns: 100, rows, alt: false,
  cursor: { column: 0, row: rows - 1, visible: false } });

// Shape of Codex /model (example model names).
const CODEX_MODEL = [
  '',
  '  Select Model and Effort',
  '  Access legacy models by running codex -m <model_name> or in your config.toml',
  '',
  '\u203A 1. model-alpha (current)  Example model for complex work.',
  '  2. model-beta             Example fast model for simple tasks.',
  '  3. model-gamma            Example small model.',
  '',
  '  Press enter to confirm or esc to go back',
];

// Shape of a Codex command approval prompt (example command).
const CODEX_APPROVAL = [
  '\u2022 I will list the files.',
  '',
  '  Would you like to run the following command?',
  '',
  '  $ ls -la /work/example',
  '',
  '\u203A 1. Yes, proceed (y)',
  "  2. Yes, and don't ask again for this command (a)",
  '  3. No, and tell Codex what to do differently (esc)',
  '',
  '  Press enter to confirm or esc to cancel',
];

test('Codex /model numbered menu with the \u203A marker -> answer buttons', () => {
  const c = menuChoice(gridOf(CODEX_MODEL));
  assert.ok(c, 'menuChoice must read the Codex /model selector');
  assert.equal(c.question, 'Access legacy models by running codex -m <model_name> or in your config.toml');
  assert.deepEqual(c.options.map((o) => o.label), ['model-alpha (current) Example model for complex work.',
    'model-beta Example fast model for simple tasks.', 'model-gamma Example small model.']);
  assert.equal(c.markedIndex, 0);
  assert.deepEqual(c.options.map((o) => o.send.keys), [['enter'], ['down', 'enter'], ['down', 'down', 'enter']]);
});

test('Codex approval prompt with the \u203A marker -> its three answers', () => {
  const c = menuChoice(gridOf(CODEX_APPROVAL));
  assert.ok(c, 'menuChoice must read the Codex approval prompt');
  assert.equal(c.question, '$ ls -la /work/example');
  assert.deepEqual(c.options.map((o) => o.label), ['Yes, proceed (y)', "Yes, and don't ask again for this command (a)",
    'No, and tell Codex what to do differently (esc)']);
  assert.deepEqual(c.options[2].send.keys, ['down', 'down', 'enter']);
});

test('\u203A marker lower in the list: arrows go up from it', () => {
  const lines = CODEX_MODEL.slice();
  lines[4] = '  1. model-alpha (current)  Example model for complex work.';
  lines[5] = '\u203A 2. model-beta             Example fast model for simple tasks.';
  const c = menuChoice(gridOf(lines));
  assert.ok(c);
  assert.equal(c.markedIndex, 1);
  assert.deepEqual(c.options.map((o) => o.send.keys), [['up', 'enter'], ['enter'], ['down', 'enter']]);
});

test('an idle Codex composer (\u203A prompt, no numbered rows) is not a menu', () => {
  assert.equal(menuChoice(gridOf(['\u2022 Done.', '', '\u203A Ask Codex to do anything', '', '  ? for shortcuts'])), null);
});
