'use strict';
// p57 H8: the gaps the clean-VM run found. Dependent cmux checks are skipped (one line for one cause), the
// permissions check (lock first, skips honoured, unknown never missing, never a capture), and single-copy from the
// agents' executable paths with the core's --reconcile as its auto fix. Fakes only; example values only.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createHealth, permissionsCheck, singleCopyCheck, WAITS_ON_CMUX } = require('../lib/health');
const { agentExePaths, parseLaunchctlList, parseLsofTxt, AGENT_LABELS } = require('../lib/single-copy');

const APP = '/Applications/HyprMux Bridge.app/Contents';
const TRASH = '/Users/example/.Trash/HyprMux Bridge.app/Contents';
const byId = (list) => Object.fromEntries(list.map((c) => [c.id, c]));
const problems = (list) => list.filter((c) => c.state !== 'ok');

function deps(over) {
  return {
    backend: 'cmux',
    cmuxProbe: async () => ({ ok: true }),
    cmuxVersion: async () => ({ version: '0.64.25', min: '0.64.19', supported: true }),
    panes: async () => ({ unlinked: [] }),
    now: () => 1000,
    checks: undefined,
    ...over,
  };
}

// ---- 1. dependent checks ----
test('cmux down: cmux-version and panes are skipped "Waits on cmux", not counted; one problem line', async () => {
  let panesRead = 0; let versionRead = 0;
  const h = createHealth(deps({
    cmuxProbe: async () => ({ ok: false }),
    cmuxVersion: async () => { versionRead++; return null; },
    panes: async () => { panesRead++; return null; },
  }));
  const list = await h.run();
  const c = byId(list);
  for (const id of ['cmux-version', 'panes']) {
    assert.equal(c[id].skipped, true, id);
    assert.equal(c[id].reason, WAITS_ON_CMUX, id);
    assert.equal(c[id].state, 'ok', id);
    assert.equal(c[id].fix, null, id);
  }
  assert.equal(versionRead, 0);
  assert.equal(panesRead, 0);
  assert.deepEqual(problems(list).map((x) => x.id), ['cmux']);
  assert.equal(c.cmux.skipped, false);
});

test('cmux access denied also skips its dependents; cmux up runs them normally', async () => {
  const denied = byId(await createHealth(deps({ cmuxProbe: async () => ({ ok: false, denied: true }) })).run());
  assert.equal(denied['cmux-version'].skipped, true);
  assert.equal(denied.panes.skipped, true);
  const up = byId(await createHealth(deps()).run());
  assert.equal(up['cmux-version'].skipped, false);
  assert.equal(up.panes.skipped, false);
  assert.equal(up['cmux-version'].state, 'ok');
});

// ---- 2. permissions ----
const perm = (r, over) => permissionsCheck({ permissions: async () => r, ...over });

test('permissions: locked Mac = skipped "Mac is locked", never missing', async () => {
  const c = await perm({ view: true, locked: true, screenRecording: false, accessibility: false });
  assert.deepEqual([c.state, c.skipped, c.reason, c.fix], ['ok', true, 'Mac is locked', null]);
});

test('permissions: a missing grant = warn with steps naming it; both missing named together', async () => {
  const sr = await perm({ view: true, locked: false, screenRecording: false, accessibility: true });
  assert.deepEqual([sr.state, sr.fix, sr.skipped], ['warn', 'steps', false]);
  assert.match(sr.reason, /Screen Recording/);
  assert.doesNotMatch(sr.reason, /Accessibility:/);
  assert.deepEqual(sr.need, ['screenRecording']);
  const both = await perm({ view: true, locked: false, screenRecording: false, accessibility: false });
  assert.deepEqual(both.need, ['screenRecording', 'accessibility']);
});

test('permissions: a grant skipped in the core setup (setup-progress) never nags', async () => {
  const c = await perm({ view: true, locked: false, screenRecording: false, accessibility: true },
    { setupProgress: () => ({ asked: ['screenRecording'], skipped: ['screenRecording'] }) });
  assert.equal(c.state, 'ok');
  assert.equal(c.skipped, false);
  assert.match(c.reason, /Accessibility on/);
});

test('permissions: unknown is never missing; unreadable and Remote Desktop off are skipped', async () => {
  const unknown = await perm({ view: true, locked: false, screenRecording: null, accessibility: true });
  assert.deepEqual([unknown.state, unknown.skipped], ['ok', true]);
  assert.match(unknown.reason, /not confirmed yet/);
  const none = await perm(null);
  assert.deepEqual([none.state, none.skipped], ['ok', true]);
  const thrown = await permissionsCheck({ permissions: async () => { throw new Error('x'); } });
  assert.deepEqual([thrown.state, thrown.skipped], ['ok', true]);
  const off = await perm({ view: false });
  assert.deepEqual([off.state, off.skipped, off.reason], ['ok', true, 'Remote Desktop is off']);
  const progressUnreadable = await perm({ view: true, locked: false, screenRecording: false },
    { setupProgress: () => { throw new Error('x'); } });
  assert.equal(progressUnreadable.state, 'warn');
});

test('permissions: all granted = ok; control off means Accessibility is not asked for', async () => {
  const all = await perm({ view: true, locked: false, screenRecording: true, accessibility: true });
  assert.deepEqual([all.state, all.skipped, all.fix], ['ok', false, null]);
  const viewOnly = await perm({ view: true, locked: false, screenRecording: true });
  assert.equal(viewOnly.state, 'ok');
  assert.doesNotMatch(viewOnly.reason, /Accessibility/);
});

// ---- 3. single-copy ----
const agents = (exes) => async () => exes.map((exe, i) => ({ label: AGENT_LABELS[i], pid: 100 + i, exe }));
const allApp = [`${APP}/MacOS/HyprMuxBridge`, `${APP}/Resources/runtime/hyprmux`, `${APP}/Resources/runtime/hyprmux`, `${APP}/Resources/bin/cloudflared`];

test('single-copy: not inside an app bundle = skipped "dev run"', async () => {
  const c = await singleCopyCheck({ inAppBundle: false, agentExePaths: agents([`${TRASH}/MacOS/HyprMuxBridge`]) });
  assert.deepEqual([c.state, c.skipped, c.reason], ['ok', true, 'dev run']);
});

test('single-copy: every agent in /Applications = ok; one from the Trash = broken/auto, reason names no path', async () => {
  const ok = await singleCopyCheck({ inAppBundle: true, agentExePaths: agents(allApp), reconcile: async () => true });
  assert.deepEqual([ok.state, ok.skipped], ['ok', false]);
  const stray = allApp.slice(); stray[2] = `${TRASH}/Resources/runtime/hyprmux`;
  const bad = await singleCopyCheck({ inAppBundle: true, agentExePaths: agents(stray), reconcile: async () => true });
  assert.deepEqual([bad.state, bad.fix], ['broken', 'auto']);
  assert.doesNotMatch(bad.reason, /\//);
  assert.doesNotMatch(bad.reason, /example/);
  const noFix = await singleCopyCheck({ inAppBundle: true, agentExePaths: agents(stray) });
  assert.equal(noFix.fix, 'steps');
});

test('single-copy: a look-alike prefix outside the bundle is stray; unreadable paths are unknown', async () => {
  const like = await singleCopyCheck({ inAppBundle: true, agentExePaths: agents(['/Applications/HyprMux Bridge.app.old/Contents/MacOS/HyprMuxBridge']) });
  assert.equal(like.state, 'broken');
  const unread = await singleCopyCheck({ inAppBundle: true, agentExePaths: async () => null });
  assert.deepEqual([unread.state, unread.skipped], ['ok', true]);
  const exeNull = await singleCopyCheck({ inAppBundle: true, agentExePaths: agents([null, null]) });
  assert.deepEqual([exeNull.state, exeNull.skipped], ['ok', true]);
});

test('single-copy auto fix: one --reconcile per cooldown inside the pass; fix(id) shares the cooldown; never on ok', async () => {
  let t = 1000; let calls = 0; let exes = allApp.slice(); exes[0] = `${TRASH}/MacOS/HyprMuxBridge`;
  const h = createHealth({ now: () => t, inAppBundle: true, agentExePaths: async () => agents(exes)(),
    reconcile: async () => { calls++; return true; }, reconcileCooldownMs: 600000 });
  const first = byId(await h.run())['single-copy'];
  assert.equal(calls, 1);
  assert.match(first.reason, /reconcile started/);
  t = 2000; await h.run();
  assert.equal(calls, 1, 'cooled down');
  assert.deepEqual(await h.fix('single-copy'), { ok: false, reason: 'reconciled recently' });
  t = 1000 + 600000; assert.equal((await h.fix('single-copy')).ok, true);
  assert.equal(calls, 2);
  exes = allApp.slice(); t += 700000;
  await h.run();
  assert.equal(calls, 2, 'no reconcile when every agent is in Applications');
});

test('single-copy: a failed reconcile is reported, not retried inside the cooldown', async () => {
  let calls = 0;
  const h = createHealth({ now: () => 5, inAppBundle: true, agentExePaths: agents([`${TRASH}/MacOS/HyprMuxBridge`]),
    reconcile: async () => { calls++; return false; }, reconcileCooldownMs: 1000 });
  const c = byId(await h.run())['single-copy'];
  assert.equal(c.state, 'broken');
  assert.doesNotMatch(c.reason, /reconcile started/);
  await h.run();
  assert.equal(calls, 1);
});

test('lib/single-copy: launchctl list -> agent pids; lsof -F n -> executable; only pids and paths are read', async () => {
  const list = ['PID\tStatus\tLabel', '101\t0\tcom.hyprmux.bridge.core', '-\t0\tcom.hyprmux.bridge.tunnel',
    '102\t0\tcom.hyprmux.bridge.daemon', '103\t0\tcom.example.other', '104\t0\tcom.hyprmux.bridge.server'].join('\n');
  assert.deepEqual(parseLaunchctlList(list).map((a) => [a.label, a.pid]),
    [['com.hyprmux.bridge.core', 101], ['com.hyprmux.bridge.daemon', 102], ['com.hyprmux.bridge.server', 104]]);
  assert.equal(parseLsofTxt(`p101\nftxt\nn${APP}/MacOS/HyprMuxBridge\nftxt\nn/usr/lib/dyld\n`), `${APP}/MacOS/HyprMuxBridge`);
  assert.equal(parseLsofTxt(''), null);
  const calls = [];
  const exec = async (bin, args) => {
    calls.push([bin, ...args]);
    if (bin.endsWith('launchctl')) return list;
    return args[2] === '102' ? null : `p${args[2]}\nftxt\nn${APP}/MacOS/x\n`;
  };
  const r = await agentExePaths({ exec });
  assert.deepEqual(r.map((a) => [a.pid, a.exe]), [[101, `${APP}/MacOS/x`], [102, null], [104, `${APP}/MacOS/x`]]);
  assert.deepEqual(calls[0], ['/bin/launchctl', 'list']);
  for (const c of calls.slice(1)) assert.deepEqual(c, ['/usr/sbin/lsof', '-a', '-p', c[3], '-d', 'txt', '-F', 'n']);
  assert.ok(!calls.some((c) => c.includes('ps') || c.includes('command=')), 'never reads a command line');
  assert.equal(await agentExePaths({ exec: async () => null }), null);
});
