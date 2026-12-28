// HMX-216 RD-CURSOR-EXACT evidence: the helper logs one 'input: edge' line (target, real cursor, display, geomAge) when a
// mouse item aims within InputLimits.edgeMargin of an edge, at most once per InputLimits.edgeLogMinMs, never any key text.
// The helper is Swift; this pins the wiring the way the other helper tests do (source shape), and the Swift side is in
// native/hyprmux-bridge/Tests/ScreenStreamCoreTests/EdgeLogTests.swift.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..', 'native', 'hyprmux-bridge', 'Sources');
const core = fs.readFileSync(path.join(root, 'ScreenStreamCore', 'InputCore.swift'), 'utf8');
const main = fs.readFileSync(path.join(root, 'HMScreenStream', 'main.swift'), 'utf8');

test('limits are named in InputLimits, not inline', () => {
  assert.match(core, /enum InputLimits \{[\s\S]*edgeMargin = 0\.01[\s\S]*edgeLogMinMs = 1000[\s\S]*edgeReadDelayMs = \d+/);
  assert.match(core, /abs\(v\) <= InputLimits\.edgeMargin \+ 1e-9 \|\| abs\(v - 1\) <= InputLimits\.edgeMargin \+ 1e-9/);
  assert.match(core, /nowUs - lastUs >= UInt64\(InputLimits\.edgeLogMinMs\) \* 1000/);
});

test('the line has the agreed shape and carries numbers only', () => {
  const m = core.match(/static func line\([\s\S]*?\n  \}/)[0];
  assert.match(m, /input: edge target=\\\(p\(target\)\) cursor=\\\(p\(cursor\)\) display=\\\(Int\(display\.ptsW\)\)x\\\(Int\(display\.ptsH\)\) geomAge=\\\(age\)/);
  assert.doesNotMatch(m, /\.text|\.key|mods/);
});

test('the poster reads the real cursor after the post, live posts only, once per second', () => {
  const f = main.match(/func logEdge\([\s\S]*?\n  \}\n/)[0];
  assert.match(f, /guard !dry,/);
  assert.match(f, /EdgeLog\.due\(nowUs: now, lastUs: lastEdgeLogUs\)/);
  assert.match(f, /CGEvent\(source: nil\)\?\.location/);
  assert.match(f, /geometryReadUs\(\)/);
  assert.doesNotMatch(f, /\.text|\.key\b/);
  assert.match(main, /for r in engine\.run\(items, env\) \{ emit\(r\.json\) \}\n\s+onPosted\(engine\.lastPostedSeq\)\n\s+logEdge\(items\)/);
});

test('geometry read time is stamped where the geometry is taken', () => {
  assert.match(main, /geometry = g\n\s+geometryReadUs = nowUs\(\)/);
  assert.match(main, /input\.geometryReadUs = /);
});
