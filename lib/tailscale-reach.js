'use strict';
// p57 RD1: this Mac's Tailscale reachability, for the record a paired device reads (GET /api/pair/me and the
// claim reply): `direct: [{ kind: 'tailscale', host }]`.
//
// * p57 R4 (lead ruling): an entry exists whenever the direct path is on (enabled(): a Bridge state dir and
//   SERVER_TOKEN set) AND `tailscale status --json` says this Mac is logged in (BackendState Running). The entry
//   carries NO port: the door opens on demand, and its port arrives only in the lan-ticket mint reply endpoints.
//   Off, not installed, logged out, stopped, a timeout or unparseable output = no entry, and the key is left out.
// * host = the MagicDNS name (trailing dot stripped) when MagicDNS is on, then the first 100.64.0.0/10 IPv4.
//   The app tries the entries in order, then the tunnel.
// * The exec is bounded (LIMITS.direct.tailscaleExecTimeoutMs, output cap) and single-flight; the result is
//   kept for tailscaleCacheMs so a route read never spawns. entries() is synchronous and returns the last
//   result, starting a refresh when it is stale. No hostname or address is logged.
const fs = require('fs');
const { execFile } = require('child_process');
const { LIMITS: ALL } = require('../config/limits');

const LIMITS = ALL.direct;

// The CLI inside the app bundle (App Store / standalone builds), then Homebrew / open-source installs.
const BINS = ['/Applications/Tailscale.app/Contents/MacOS/Tailscale', '/opt/homebrew/bin/tailscale', '/usr/local/bin/tailscale'];

// The App Store / standalone Tailscale binary acts as its CLI only when the caller looks like a shell (TERM or
// SHLVL set). Under launchd the Bridge's agents have neither, so it starts as the GUI app and never answers.
function cliEnv(base = process.env) {
  return { ...base, TERM: base.TERM || 'dumb' };
}

// Runs `tailscale status --json`. Resolves { stdout } or null (not installed). Rejects on a timeout or exec error.
function defaultExec({ timeoutMs, maxBytes, bins = BINS, exists = fs.existsSync, run = execFile, base = process.env } = {}) {
  const bin = bins.find((b) => { try { return exists(b); } catch (_) { return false; } });
  if (!bin) return Promise.resolve(null);
  return new Promise((resolve, reject) => {
    run(bin, ['status', '--json'], { timeout: timeoutMs, maxBuffer: maxBytes, killSignal: 'SIGKILL', windowsHide: true, env: cliEnv(base) },
      (err, stdout) => {
        // A stopped daemon exits non-zero with no JSON; a logged-out one may still print JSON. Parse what came.
        if (err && !(stdout && String(stdout).trim().startsWith('{'))) return reject(err);
        resolve({ stdout: String(stdout || '') });
      });
  });
}

const HOSTNAME = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;

function cgnat(ip) {          // 100.64.0.0/10
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(String(ip || ''));
  if (!m) return false;
  const o = m.slice(1).map(Number);
  if (o.some((n) => n > 255)) return false;
  return o[0] === 100 && o[1] >= 64 && o[1] <= 127;
}

// status JSON -> ordered host list ([] = not logged in / nothing usable).
function hostsFromStatus(status) {
  if (!status || typeof status !== 'object' || status.BackendState !== 'Running') return [];
  const self = status.Self;
  if (!self || typeof self !== 'object') return [];
  const out = [];
  const magic = !(status.CurrentTailnet && status.CurrentTailnet.MagicDNSEnabled === false);
  const name = typeof self.DNSName === 'string' ? self.DNSName.replace(/\.$/, '').toLowerCase() : '';
  if (magic && HOSTNAME.test(name)) out.push(name);
  const ip = (Array.isArray(self.TailscaleIPs) ? self.TailscaleIPs : []).find(cgnat);
  if (ip) out.push(ip);
  return out;
}

function createTailscaleReach({ exec = defaultExec, enabled = () => false, now = Date.now, limits = LIMITS, log = console } = {}) {
  let hosts = [];
  let at = -Infinity;
  let inflight = null;
  let lastState = null;     // 'in' | 'out' | 'error': log a change once, never the values

  function note(state, why) {
    if (state === lastState) return;
    lastState = state;
    try { log.info && log.info(`tailscale-reach: ${state}${why ? ` (${why})` : ''}`); } catch (_) {}
  }

  function refresh() {
    if (inflight) return inflight;
    let run;
    try { run = Promise.resolve(exec({ timeoutMs: limits.tailscaleExecTimeoutMs, maxBytes: limits.tailscaleOutMax })); }
    catch (e) { run = Promise.reject(e); }
    inflight = run
      .then((r) => {
        if (!r) { hosts = []; note('out', 'not_installed'); return hosts; }
        let status = null;
        try { status = JSON.parse(r.stdout); } catch (_) { hosts = []; note('error', 'bad_json'); return hosts; }
        hosts = hostsFromStatus(status);
        note(hosts.length ? 'in' : 'out', hosts.length ? '' : 'logged_out');
        return hosts;
      }, (e) => {
        hosts = [];
        note('error', e && (e.killed || e.signal) ? 'timeout' : 'exec_failed');
        return hosts;
      })
      .finally(() => { at = now(); inflight = null; });
    return inflight;
  }

  const isOn = () => { try { return !!(typeof enabled === 'function' ? enabled() : enabled); } catch (_) { return false; } };

  // Synchronous: the last result, no port (R4). Never spawns while the direct path is off.
  function entries() {
    if (!isOn()) return [];
    const ttl = lastState === 'error' ? limits.tailscaleErrorRetryMs : limits.tailscaleCacheMs;
    if (now() - at >= ttl) refresh();
    return hosts.map((host) => ({ kind: 'tailscale', host }));
  }

  // Warms the cache at boot so the first claim reply already carries the entries. No-op while off.
  const prime = () => (isOn() ? refresh() : Promise.resolve([]));

  return { entries, refresh, prime };
}

module.exports = { createTailscaleReach, hostsFromStatus, defaultExec, cliEnv, cgnat, BINS, LIMITS };
