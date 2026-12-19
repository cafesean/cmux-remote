'use strict';
// p57 H8: which executable each Bridge agent runs (health `single-copy`). Read-only: `launchctl list` for the pids of
// the four bundle agents, `lsof -a -p <pid> -d txt -F n` for each pid's executable (the first txt name). Only pids and
// executable paths are read, never a process command line. Every failure is unknown (null), never "fine".
const { execFile } = require('child_process');

const AGENT_LABELS = Object.freeze(['core', 'daemon', 'server', 'tunnel'].map((a) => `com.hyprmux.bridge.${a}`));
const LAUNCHCTL = '/bin/launchctl';
const LSOF = '/usr/sbin/lsof';

// `launchctl list` lines: "<pid|->\t<status>\t<label>" -> [{ label, pid }] for running agents among labels.
function parseLaunchctlList(text, labels = AGENT_LABELS) {
  const want = new Set(labels);
  const out = [];
  for (const line of String(text || '').split('\n')) {
    const cols = line.trim().split(/\s+/);
    if (cols.length < 3 || !want.has(cols[2])) continue;
    const pid = Number(cols[0]);
    if (Number.isInteger(pid) && pid > 0) out.push({ label: cols[2], pid });
  }
  return out;
}

// `lsof -F n` output -> the first name line (the executable: txt lists it before its libraries), or null.
function parseLsofTxt(text) {
  for (const line of String(text || '').split('\n')) {
    if (line.startsWith('n') && line.length > 1) return line.slice(1);
  }
  return null;
}

function defaultExec(bin, args, timeout) {
  return new Promise((resolve) => {
    try { execFile(bin, args, { timeout, maxBuffer: 1024 * 1024 }, (err, stdout) => resolve(err ? null : String(stdout))); }
    catch (_) { resolve(null); }
  });
}

// -> Promise<[{ label, pid, exe|null }] | null>  null = launchctl could not be read.
async function agentExePaths({ exec = defaultExec, timeoutMs = 5000, labels = AGENT_LABELS } = {}) {
  const list = await exec(LAUNCHCTL, ['list'], timeoutMs);
  if (list == null) return null;
  const agents = parseLaunchctlList(list, labels);
  const out = [];
  for (const a of agents) {
    const txt = await exec(LSOF, ['-a', '-p', String(a.pid), '-d', 'txt', '-F', 'n'], timeoutMs);
    out.push({ ...a, exe: txt == null ? null : parseLsofTxt(txt) });
  }
  return out;
}

module.exports = { agentExePaths, parseLaunchctlList, parseLsofTxt, AGENT_LABELS };
