'use strict';
// p57 H2: one-click install of the three Claude hooks radar reads (Notification, Stop, UserPromptSubmit) into
// ~/.claude/settings.json. Runs only when the person presses Install (spec D1: never silently).
//
// Rules (radar/HOOK-INSTALL.md § 2, spec p57 § 2.3):
//   - The hook command runs the receiver that ships INSIDE the Bridge app with the Bridge's own runtime:
//       "<bundle>/Contents/Resources/server/node-compat/node" "<bundle>/Contents/Resources/server/radar/hook-receiver.js"
//     (node-compat/node = the bundled hyprmux-runtime in bun-CLI mode). Never a dev checkout, never a user node.
//     Outside the compiled runtime the install refuses (`not_bundled`) unless a test names a bundle root.
//   - Append, never replace: other tools' hooks stay untouched and in order. One entry per event, added only
//     when the event has no hook-receiver.js entry whose script exists. A hook-receiver entry whose script is
//     gone is the only thing rewritten (the first one is pointed at the bundle; further dead ones are dropped,
//     since a missing script fails on every event).
//   - A read or parse failure refuses and writes nothing. ENOENT with an existing ~/.claude dir starts a new file.
//   - Before a write: a timestamped copy beside the file. Write = temp file + rename in the real file's dir
//     (a symlinked settings.json keeps its link), same mode, 2-space JSON. Nothing to do = no backup, no write.
//
// deps: home, receiver?, runner?, bundleRoot?, fs?, now?() -> ms
const fsMod = require('fs');
const path = require('path');
const { HOOK_EVENTS, receiverPathOf } = require('./health');
const { pkgRoot, isBunCompiled } = require('./pkg-root');

const RECEIVER = 'hook-receiver.js';
const HOOK_TIMEOUT_S = 5;
const UNSAFE_PATH = /["$`\\\n\r]/;

// The bundle's server dir, or null when this process is not the compiled Bridge runtime.
// HYPRMUX_TEST_BUNDLE_ROOT is a test seam for node runs only; the compiled runtime ignores it (and its env
// allowlist drops it anyway).
function bundleServerRoot(env) {
  if (isBunCompiled()) return pkgRoot();
  const t = (env || process.env).HYPRMUX_TEST_BUNDLE_ROOT;
  return t && path.isAbsolute(t) ? t : null;
}

function targetsFor(deps) {
  if (deps.receiver && deps.runner) return { receiver: deps.receiver, runner: deps.runner };
  const root = deps.bundleRoot !== undefined ? deps.bundleRoot : bundleServerRoot();
  if (!root) return null;
  return { receiver: path.join(root, 'radar', RECEIVER), runner: path.join(root, 'node-compat', 'node') };
}

const commandFor = (t) => `"${t.runner}" "${t.receiver}"`;
const groupFor = (event, cmd) => {
  const hook = { type: 'command', command: cmd, timeout: HOOK_TIMEOUT_S };
  return event === 'Notification' ? { matcher: '*', hooks: [hook] } : { hooks: [hook] };
};

function stamp(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

// Pure: the new settings object and what changed. Never mutates `settings`.
function planInstall(settings, cmd, exists) {
  const next = JSON.parse(JSON.stringify(settings));
  if (!next.hooks || typeof next.hooks !== 'object' || Array.isArray(next.hooks)) next.hooks = {};
  const added = [];
  const replaced = [];
  let removed = 0;
  const live = (c) => { const p = receiverPathOf(c); try { return !!p && path.isAbsolute(p) && exists(p); } catch (_) { return false; } };
  for (const ev of HOOK_EVENTS) {
    if (!Array.isArray(next.hooks[ev])) next.hooks[ev] = next.hooks[ev] == null ? [] : null;
    const list = next.hooks[ev];
    if (list === null) return { refused: 'bad_hooks_shape' };
    const recv = [];   // { group, idx } of every hook-receiver entry
    for (const g of list) {
      if (!g || !Array.isArray(g.hooks)) continue;
      g.hooks.forEach((h, idx) => { if (h && typeof h.command === 'string' && h.command.includes(RECEIVER)) recv.push({ g, h, idx }); });
    }
    if (recv.some((r) => live(r.h.command))) continue;
    if (!recv.length) { list.push(groupFor(ev, cmd)); added.push(ev); continue; }
    // every receiver entry is dead: point the first at the bundle, drop the rest (and groups they leave empty)
    recv[0].h.command = cmd;
    replaced.push(ev);
    const dead = new Set(recv.slice(1).map((r) => r.h));
    removed += dead.size;
    if (dead.size) {
      for (const g of list) if (g && Array.isArray(g.hooks)) g.hooks = g.hooks.filter((h) => !dead.has(h));
      next.hooks[ev] = list.filter((g) => !(g && Array.isArray(g.hooks) && g.hooks.length === 0 && g !== recv[0].g));
    }
  }
  return { next, added, replaced, removed, changed: added.length + replaced.length + removed > 0 };
}

async function install(deps) {
  const d = deps || {};
  const fs = d.fs || fsMod;
  const now = d.now || Date.now;
  if (!d.home) return { ok: false, refused: 'no_home' };
  const t = targetsFor(d);
  if (!t) return { ok: false, refused: 'not_bundled' };
  if (UNSAFE_PATH.test(t.runner) || UNSAFE_PATH.test(t.receiver)) return { ok: false, refused: 'unsafe_path' };
  const exists = d.exists || fs.existsSync;
  if (!exists(t.receiver) || !exists(t.runner)) return { ok: false, refused: 'receiver_missing' };

  const settingsPath = path.join(d.home, '.claude', 'settings.json');
  let real = settingsPath;
  let text = null;
  let mode = 0o600;
  try {
    real = await fs.promises.realpath(settingsPath);
    text = await fs.promises.readFile(real, 'utf8');
    mode = (await fs.promises.stat(real)).mode & 0o777;
  } catch (e) {
    if (!(e && e.code === 'ENOENT')) return { ok: false, refused: 'unreadable' };
    let dirOk = false;
    try { dirOk = (await fs.promises.stat(path.dirname(settingsPath))).isDirectory(); } catch (_) { dirOk = false; }
    if (!dirOk) return { ok: false, refused: 'no_claude_dir' };
    real = settingsPath;
    text = null;
  }
  let settings = {};
  if (text !== null) {
    try { settings = JSON.parse(text); } catch (_) { return { ok: false, refused: 'unparseable' }; }
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) return { ok: false, refused: 'unparseable' };
  }
  const plan = planInstall(settings, commandFor(t), exists);
  if (plan.refused) return { ok: false, refused: plan.refused };
  const result = { ok: true, changed: plan.changed, added: plan.added, replaced: plan.replaced, removed: plan.removed, backup: false };
  if (!plan.changed) return result;

  const dir = path.dirname(real);
  if (text !== null) {
    const bak = `${real}.bak-hyprmux-${stamp(now())}`;
    try { await fs.promises.copyFile(real, bak, fsMod.constants.COPYFILE_EXCL); } catch (e) {
      if (!(e && e.code === 'EEXIST')) return { ok: false, refused: 'backup_failed' };
    }
    result.backup = true;
  }
  const out = JSON.stringify(plan.next, null, 2) + (text === null || text.endsWith('\n') ? '\n' : '');
  const tmp = path.join(dir, `.${path.basename(real)}.hyprmux-${process.pid}-${now()}.tmp`);
  try {
    await fs.promises.writeFile(tmp, out, { mode, flag: 'wx' });
    await fs.promises.chmod(tmp, mode);
    await fs.promises.rename(tmp, real);
  } catch (_) {
    try { await fs.promises.unlink(tmp); } catch (__) { /* gone */ }
    return { ok: false, refused: 'write_failed' };
  }
  return result;
}

module.exports = { install, planInstall, commandFor, bundleServerRoot, HOOK_TIMEOUT_S };
