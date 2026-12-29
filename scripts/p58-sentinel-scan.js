#!/usr/bin/env node
'use strict';
// p58 U8 sentinel scan tool (specs § 7, § 13.12; implementation § U8). Scans the artifacts of an unlock test run for
// the disposable test password (the sentinel) in every form it could leak in: raw, UTF-16LE, hex, base64, base64url,
// percent-encoded, its random tail alone (a partial string), and the key names / macOS key codes the unlock burst
// would type for it (config/unlock-ascii.json + lib/mac-screen.js KEYCODES).
// Fails closed: an artifact path that is missing or unreadable FAILS; an artifact in which the seeded canary (the
// positive control the operator wrote into that artifact during the run) is not found FAILS, since the scan cannot
// see into it; the scanner's own forms self-check runs first. The sentinel and canary are read from files, never
// argv (argv shows in ps), and are never printed: output is names, counts and form names only.
// Usage: p58-sentinel-scan.sh --secret-file F --canary-file F --artifact NAME=PATH [--artifact NAME=PATH ...]
//   PATH: a file, a folder (every file under it), a .gz file, or a .logarchive (read with log show --archive).
// Exit 0 = every artifact read, control found, no hit. Exit 1 = a hit, a missing artifact or a missing control.
// Exit 2 = bad usage. Example values only in this public repo.
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { execFileSync } = require('child_process');

const SENTINEL_PREFIX = 'HMX-SENTINEL-';
const ASCII_MAP = path.join(__dirname, '..', 'config', 'unlock-ascii.json');

function b64core(buf, k) {
  const enc = Buffer.concat([Buffer.alloc(k), buf]).toString('base64').replace(/=+$/, '');
  return enc.slice(k ? 4 : 0, buf.length > 3 ? -4 : undefined);   // drop groups that mix in a prefix / tail byte
}

// Key names and key codes of the burst for secret, from the ONE password map. null when a char is not in the map
// (setup refuses such a password, so no burst exists to leak).
function keyForms(secret) {
  let map; let codes;
  try { map = JSON.parse(fs.readFileSync(ASCII_MAP, 'utf8')); codes = require('../lib/mac-screen').KEYCODES; } catch (_) { return []; }
  const byCh = new Map(map.chars.map((c) => [c.ch, c]));
  const names = []; const nums = [];
  for (const ch of secret) {
    const c = byCh.get(ch);
    if (!c || !Object.prototype.hasOwnProperty.call(codes, c.key)) return [];
    names.push(c.key); nums.push(String(codes[c.key]));
  }
  const out = [];
  for (const sep of [',', ', ', ' ']) { out.push(['keycodes' + JSON.stringify(sep), nums.join(sep)]); out.push(['keynames' + JSON.stringify(sep), names.join(sep)]); }
  out.push(['keynames-json', JSON.stringify(names)]);
  return out;
}

// Every form of one secret, [formName, needle string matched against latin1 text of the artifact bytes].
function forms(secret) {
  const out = [];
  const add = (name, s) => { const b = Buffer.from(s, 'utf8'); out.push([name + ':raw', b.toString('latin1')]);
    out.push([name + ':utf16le', Buffer.from(s, 'utf16le').toString('latin1')]);
    out.push([name + ':hex', b.toString('hex')]); out.push([name + ':HEX', b.toString('hex').toUpperCase()]);
    out.push([name + ':percent', encodeURIComponent(s)]);
    for (let k = 0; k < 3; k++) { const c = b64core(b, k); out.push([name + ':base64@' + k, c]); out.push([name + ':base64url@' + k, c.replace(/\+/g, '-').replace(/\//g, '_')]); } };
  add('sentinel', secret);
  if (secret.startsWith(SENTINEL_PREFIX) && secret.length > SENTINEL_PREFIX.length) add('tail', secret.slice(SENTINEL_PREFIX.length));
  for (const [n, s] of keyForms(secret)) out.push([n, Buffer.from(s, 'utf8').toString('latin1')]);
  // No needle shorter than the random tail itself: a shorter one (the trimmed base64 of a short tail) would match
  // unrelated text and is covered by the full-sentinel forms anyway.
  const floor = secret.startsWith(SENTINEL_PREFIX) ? secret.length - SENTINEL_PREFIX.length : secret.length;
  return out.filter(([, s]) => s && s.length >= floor);
}

function scanText(text, fs_) { const hits = []; for (const [name, needle] of fs_) if (text.includes(needle)) hits.push(name); return hits; }

// Text of every file of one artifact. Throws on a missing or unreadable path.
function readArtifact(p, run = execFileSync) {
  const st = fs.statSync(p);
  if (p.endsWith('.logarchive')) return [{ rel: path.basename(p), text: run('log', ['show', '--archive', p, '--info', '--debug', '--style', 'compact'], { maxBuffer: 1 << 30 }).toString('latin1') }];
  if (st.isDirectory()) {
    const out = [];
    for (const e of fs.readdirSync(p, { withFileTypes: true })) for (const f of readArtifact(path.join(p, e.name), run)) out.push({ rel: path.join(e.name, f.rel === e.name ? '' : f.rel).replace(/\/$/, ''), text: f.text });
    return out;
  }
  let buf = fs.readFileSync(p);
  if (p.endsWith('.gz')) buf = zlib.gunzipSync(buf);
  return [{ rel: path.basename(p), text: buf.toString('latin1') }];
}

// The scanner sees each of its own forms when seeded into noise: else it cannot claim "nothing found".
function selfCheck(secret) {
  const missed = [];
  for (const [name, needle] of forms(secret)) if (!scanText('noise ' + needle + ' noise', forms(secret)).includes(name)) missed.push(name);
  return missed;
}

function scan({ secret, canary, artifacts, run }) {
  const lines = []; let ok = true;
  const sForms = forms(secret); const cForms = forms(canary);
  const missed = selfCheck(secret);
  if (missed.length) { lines.push('selfcheck FAIL missed=' + missed.join(',')); ok = false; } else lines.push('selfcheck ok forms=' + sForms.length);
  for (const { name, path: p } of artifacts) {
    let files;
    try { files = readArtifact(p, run); } catch (e) { lines.push('artifact=' + name + ' FAIL missing_or_unreadable code=' + (e.code || 'read')); ok = false; continue; }
    let control = false; const hits = new Map();
    for (const f of files) {
      if (scanText(f.text, cForms).length) control = true;
      for (const h of scanText(f.text, sForms)) hits.set(h, (hits.get(h) || []).concat(f.rel));
    }
    const bad = hits.size > 0 || !control;
    if (bad) ok = false;
    lines.push('artifact=' + name + ' ' + (bad ? 'FAIL' : 'ok') + ' files=' + files.length + ' control=' + (control ? 'found' : 'missing') +
      ' hits=' + hits.size + (hits.size ? ' forms=' + [...hits.keys()].join(',') + ' in=' + [...new Set([].concat(...hits.values()))].join(',') : ''));
  }
  lines.push(ok ? 'RESULT PASS' : 'RESULT FAIL');
  return { ok, lines };
}

function parseArgs(argv) {
  const a = { artifacts: [] };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i]; const v = argv[i + 1];
    if (k === '--secret-file' && v) { a.secretFile = v; i++; } else if (k === '--canary-file' && v) { a.canaryFile = v; i++; } else if (k === '--artifact' && v && v.includes('=')) {
      const at = v.indexOf('='); a.artifacts.push({ name: v.slice(0, at), path: v.slice(at + 1) }); i++;
    } else return { error: 'unknown or incomplete argument #' + (i + 1) };
  }
  if (!a.secretFile || !a.canaryFile || !a.artifacts.length) return { error: 'need --secret-file, --canary-file and at least one --artifact NAME=PATH' };
  return a;
}

function main(argv) {
  const a = parseArgs(argv);
  if (a.error) { process.stderr.write('p58-sentinel-scan: ' + a.error + '\n'); return 2; }
  const rd = (f) => fs.readFileSync(f, 'utf8').replace(/\r?\n$/, '');
  let secret; let canary;
  try { secret = rd(a.secretFile); canary = rd(a.canaryFile); } catch (e) { process.stderr.write('p58-sentinel-scan: secret or canary file unreadable\n'); return 2; }
  if (!secret || !canary || secret === canary || secret.includes(canary) || canary.includes(secret)) { process.stderr.write('p58-sentinel-scan: secret and canary must be set and distinct\n'); return 2; }
  const r = scan({ secret, canary, artifacts: a.artifacts });
  process.stdout.write(r.lines.join('\n') + '\n');
  return r.ok ? 0 : 1;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));
module.exports = { forms, scan, readArtifact, selfCheck, parseArgs, main, SENTINEL_PREFIX };
