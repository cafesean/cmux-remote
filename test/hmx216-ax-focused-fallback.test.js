// HMX-216: on macOS 27 the system-wide AXFocusedUIElement query fails with -25204 in some states and the AX helper
// then answered editable:false while the frontmost app's own focused element answers. focusedElement() falls back to it.
// Compiles native/ax-dialogs.swift above its MAIN_MARK line with a fake-query harness (macOS with swiftc only).
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const SRC = path.join(__dirname, '..', 'native', 'ax-dialogs.swift');
const swiftc = (() => { try { execFileSync('/usr/bin/xcrun', ['--find', 'swiftc'], { stdio: 'ignore' }); return true; } catch { return false; } })();

const HARNESS = `
let real = AXUIElementCreateApplication(4242)
var asked = 0
func line(_ name: String, _ r: AXUIElement?) { print(name + "=" + (r == nil ? "nil" : (CFEqual(r!, real) ? "real" : "other"))) }
line("sysFails", focusedElement(system: { nil }, frontmost: { asked += 1; return real }))
line("sysOk", focusedElement(system: { real }, frontmost: { asked += 1; return nil }))
line("bothFail", focusedElement(system: { nil }, frontmost: { nil }))
line("notElement", focusedElement(system: { "x" as CFString }, frontmost: { real }))
print("asked=\\(asked)")
`;

test('focused: system-wide query failing falls back to the frontmost app\'s focused element', { skip: process.platform !== 'darwin' || !swiftc }, () => {
  const src = fs.readFileSync(SRC, 'utf8');
  const cut = src.indexOf('// MAIN_MARK');
  assert.ok(cut > 0, 'ax-dialogs.swift has a MAIN_MARK line splitting declarations from the request run');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'axf-'));
  try {
    fs.writeFileSync(path.join(dir, 'main.swift'), src.slice(0, cut) + HARNESS);
    execFileSync('/usr/bin/xcrun', ['swiftc', '-o', path.join(dir, 't'), path.join(dir, 'main.swift')], { stdio: 'pipe', timeout: 120000 });
    const out = execFileSync(path.join(dir, 't'), { encoding: 'utf8' }).trim().split('\n');
    assert.deepEqual(out, ['sysFails=real', 'sysOk=real', 'bothFail=nil', 'notElement=real', 'asked=1']);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
