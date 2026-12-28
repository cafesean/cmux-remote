'use strict';
// p57 RD1 part 3: the direct door on the REAL server.js under `bun` (the bundled runtime). Boots server.js with
// a state dir, a test SERVER_TOKEN, a stub hub (Free plan: one device key admitted), a stub bridge and a fake tailscale CLI, pairs a
// device over the normal pairing routes, mints tickets over the normal authed path, then talks TLS 1.3 to the door
// on 127.0.0.1 (HMX_LAN_DOOR_LOOPBACK=1) with the SPKI pin from the mint reply:
//   (a) GET /api/sessions, scope sessions -> 200     (b) WS upgrade, scope rd, screen route -> 101 + welcome
//   (c) revoke the device -> the live WS closes      (d) 20 other paths through the door -> 404
//   (e) a flood of 200 connects -> over-cap dropped at accept, server alive (healthz + a fresh redeem still work)
// Every host here is loopback or an example name; the tokens are test values.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const net = require('net');
const tls = require('tls');
const crypto = require('crypto');
const { spawn } = require('child_process');
const dgram = require('dgram');
const SS = require('../lib/screen-stream');
const SU = require('../lib/screen-udp');
const { createFecReceiver } = require('../lib/screen-fec');

const ROOT = path.join(__dirname, '..');
const BUN = [process.env.BUN_BIN, path.join(os.homedir(), '.bun/bin/bun'), '/opt/homebrew/bin/bun'].find((p) => p && fs.existsSync(p));
const TOKEN = 'tok-p57-rd3-door';
const WS = '/api/cmux/screen/ws';
const HELLO = JSON.stringify({ t: 'hello', v: 1, codecs: ['h264'], maxW: 1920, maxH: 1080, maxFps: 30 });
const TS_STATUS = { BackendState: 'Running', CurrentTailnet: { MagicDNSEnabled: true },
  Self: { DNSName: 'mac-one.tailnet-example.ts.net.', TailscaleIPs: ['100.101.102.103'] } };

const listen = (h) => new Promise((r) => { const s = http.createServer(h); s.listen(0, '127.0.0.1', () => r(s)); });

// p57 RD-3: the stub keeps the video stream and every helper op, so the UDP lane test can push frames for a grant.
const bridgeState = { video: null, ops: [] };
function stubBridge() {
  return listen((req, res) => {
    if (req.url.startsWith('/cmux/screen/video/op')) {
      let b = ''; req.on('data', (d) => { b += d; });
      req.on('end', () => { try { bridgeState.ops.push(JSON.parse(b)); } catch (_) {} res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}'); });
      return;
    }
    if (req.url.startsWith('/cmux/screen/info')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ view: true, control: true, canControl: true, focusSecure: false, displays: [{ index: 1, id: 7, x: 0, y: 0, w: 800, h: 600, scale: 1 }] }));
    }
    if (req.url.startsWith('/cmux/screen/video?')) {   // held open; the first packet says the helper started
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      const gen = Number(new URL(req.url, 'http://x').searchParams.get('gen') || 1);
      res.write(SS.frame(SS.encodePacket({ type: 5, gen }, JSON.stringify({ kind: 'started', gen }))));
      bridgeState.video = { res, gen };
      return;
    }
    if (req.url.startsWith('/cmux/sessions')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ machineId: 'm1', sessions: [] }));
    }
    res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}');
  });
}
function stubHub() {
  return listen((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    if (req.url.endsWith('/entitlement')) return res.end(JSON.stringify({ enforced: true, entitlement: { plan: 'free', limits: { maxMachines: 1, maxDevices: 1, remoteDesktop: 'view' } } }));
    if (req.url.endsWith('/devices')) return res.end(JSON.stringify({ devices: [] }));
    return res.end(JSON.stringify({ enforced: true, defaultPlan: 'free', plans: [] }));
  });
}

function boot(env) {
  const child = spawn(BUN, [path.join(ROOT, 'server.js')], { cwd: ROOT,
    env: { PATH: process.env.PATH, TMPDIR: os.tmpdir(), PORT: '0', HOST: '127.0.0.1', PAIR_LOCAL: 'off', ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', (d) => { out += d; }); child.stderr.on('data', (d) => { out += d; });
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('no listen line\n' + out)), 20000);
    child.stdout.on('data', () => {
      const m = /server on http:\/\/[^:\s]+:(\d+)/.exec(out);
      if (m) { clearTimeout(t); resolve({ child, port: Number(m[1]), log: () => out }); }
    });
    child.on('exit', (c) => reject(new Error(`exited ${c}\n${out}`)));
  });
}

function req(port, method, p, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : JSON.stringify(body);
    const h = { ...headers }; if (data !== null) h['content-type'] = 'application/json';
    const r = http.request({ host: '127.0.0.1', port, method, path: p, headers: h, agent: false }, (res) => {
      let t = ''; res.setEncoding('utf8'); res.on('data', (d) => { t += d; });
      res.on('end', () => { let json = null; try { json = JSON.parse(t); } catch (_) {} resolve({ status: res.statusCode, json, text: t }); });
    });
    r.on('error', reject); r.end(data === null ? undefined : data);
  });
}

// TLS 1.3 to the door, pinned: resolves the socket only when the leaf's SPKI hash equals the minted pin.
function pinned(ep, spki) {
  return new Promise((resolve, reject) => {
    const s = tls.connect({ host: ep.host, port: ep.port, rejectUnauthorized: false, minVersion: 'TLSv1.3' });
    s.once('secureConnect', () => {
      const leaf = s.getPeerCertificate(false);
      let got = null; try { got = crypto.createHash('sha256').update(new crypto.X509Certificate(leaf.raw).publicKey.export({ type: 'spki', format: 'der' })).digest('base64url'); } catch (_) {}
      if (got !== spki) { s.destroy(); return reject(new Error('pin mismatch')); }
      if (s.getProtocol() !== 'TLSv1.3') { s.destroy(); return reject(new Error('not TLS 1.3: ' + s.getProtocol())); }
      resolve(s);
    });
    s.once('error', reject);
  });
}

// Reads one HTTP response off a raw socket (content-length bodies only). Resolves { status, headers, body, rest }.
function readResponse(s, timeoutMs = 8000) {
  return new Promise((resolve) => {
    let buf = Buffer.alloc(0);
    const t = setTimeout(() => fin({ status: 'timeout' }), timeoutMs);
    const fin = (r) => { clearTimeout(t); s.removeListener('data', onData); s.removeListener('close', onClose); resolve(r); };
    const onClose = () => fin({ status: 'closed', body: buf.toString() });
    const onData = (d) => {
      buf = Buffer.concat([buf, d]);
      const end = buf.indexOf('\r\n\r\n');
      if (end < 0) return;
      const lines = buf.toString('latin1', 0, end).split('\r\n');
      const status = Number(lines[0].split(' ')[1]);
      const headers = {};
      for (const l of lines.slice(1)) { const c = l.indexOf(':'); if (c > 0) headers[l.slice(0, c).trim().toLowerCase()] = l.slice(c + 1).trim(); }
      if (status === 101) return fin({ status, headers, rest: buf.subarray(end + 4) });
      // Bun 1.4 answers a node:http res.end(json) chunked (no content-length); 1.3 sent content-length. Read both.
      if (/chunked/i.test(headers['transfer-encoding'] || '')) {
        const parts = []; let at = end + 4;
        for (;;) {
          const crlf = buf.indexOf('\r\n', at);
          if (crlf < 0) return;
          const n = parseInt(buf.toString('latin1', at, crlf), 16);
          if (!Number.isFinite(n)) return fin({ status, headers, body: '', bad: 'chunk' });
          if (buf.length < crlf + 2 + n + 2) return;
          if (n === 0) return fin({ status, headers, body: Buffer.concat(parts).toString('utf8'), rest: buf.subarray(crlf + 4) });
          parts.push(buf.subarray(crlf + 2, crlf + 2 + n)); at = crlf + 2 + n + 2;
        }
      }
      const len = Number(headers['content-length'] || 0);
      if (buf.length < end + 4 + len) return;
      fin({ status, headers, body: buf.toString('utf8', end + 4, end + 4 + len), rest: buf.subarray(end + 4 + len) });
    };
    s.on('data', onData); s.once('close', onClose);
  });
}

const head = (method, p, headers) => `${method} ${p} HTTP/1.1\r\nhost: lan.example.test\r\n${Object.entries(headers).map(([k, v]) => `${k}: ${v}\r\n`).join('')}\r\n`;

// Client WS frame (masked).
function frame(text) {
  const payload = Buffer.from(text);
  const mask = crypto.randomBytes(4);
  const len = payload.length;
  const hdr = len < 126 ? Buffer.from([0x81, 0x80 | len]) : Buffer.from([0x81, 0x80 | 126, len >> 8, len & 0xff]);
  const body = Buffer.from(payload.map((b, i) => b ^ mask[i % 4]));
  return Buffer.concat([hdr, mask, body]);
}
// Server frames -> text messages (unmasked server frames; binary ignored).
function frameReader(onText) {
  let buf = Buffer.alloc(0);
  return (d) => {
    buf = Buffer.concat([buf, d]);
    for (;;) {
      if (buf.length < 2) return;
      const op = buf[0] & 0x0f;
      let len = buf[1] & 0x7f, off = 2;
      if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10; }
      if (buf.length < off + len) return;
      const p = buf.subarray(off, off + len);
      buf = buf.subarray(off + len);
      if (op === 1) onText(p.toString('utf8'));
    }
  };
}

test('p57 RD1 door on the real server.js under bun: a-e', { skip: !BUN && 'bun not installed', timeout: 120000 }, async (t) => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'p57rd3-')));
  const planDir = path.join(tmp, 'state'); fs.mkdirSync(planDir, { mode: 0o700 });
  // No owner.json: a Bridge not signed in to the hub runs plan mode F (Free, oldest device key admitted).
  const fakeTs = path.join(tmp, 'tailscale');
  fs.writeFileSync(path.join(tmp, 'ts.json'), JSON.stringify(TS_STATUS));
  fs.writeFileSync(fakeTs, `#!/bin/sh\ncat '${path.join(tmp, 'ts.json')}'\n`, { mode: 0o755 });
  const br = await stubBridge();
  const hub = await stubHub();
  const home = path.join(tmp, 'home'); fs.mkdirSync(home);
  const srv = await boot({ HOME: home, SERVER_TOKEN: TOKEN, DEVICES_FILE: path.join(tmp, 'devices.json'),
    CMUX_MACHINES: JSON.stringify([{ id: 'm1', label: 'm1', baseUrl: `http://127.0.0.1:${br.address().port}`, secret: 'sb' }]),
    HMX_PLAN_STATE_DIR: planDir, HMX_HUB_URL: `http://127.0.0.1:${hub.address().port}`,
    PUBLIC_URL: 'https://mux.example.test', HMX_LAN_DOOR_LOOPBACK: '1', HMX_TAILSCALE_BIN: fakeTs });
  t.after(() => { srv.child.kill('SIGKILL'); br.close(); hub.close(); fs.rmSync(tmp, { recursive: true, force: true }); });
  const P = srv.port;
  const fail = (m) => `${m}\n--- server log ---\n${srv.log()}`;

  // Pair one device over the normal routes. The record lists the Tailscale entry without a port (R4).
  const start = await req(P, 'POST', '/api/pair/start', { headers: { authorization: `Bearer ${TOKEN}` } });
  assert.strictEqual(start.status, 200, fail(JSON.stringify(start)));
  const claim = await req(P, 'POST', '/api/pair/claim', { body: { code: start.json.code, deviceName: 'phone' } });
  assert.strictEqual(claim.status, 200, fail(JSON.stringify(claim)));
  const KEY = claim.json.deviceKey, DEV = claim.json.id;
  let me;
  for (let i = 0; i < 30; i++) {        // the boot-time tailscale read (prime) is async; /me reads its cache
    me = await req(P, 'GET', '/api/pair/me', { headers: { authorization: `Bearer ${KEY}` } });
    if (me.json && me.json.direct) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.deepStrictEqual(me.json.direct, [{ kind: 'tailscale', host: 'mac-one.tailnet-example.ts.net' }, { kind: 'tailscale', host: '100.101.102.103' }], fail(JSON.stringify(me)));

  const mint = async (scope) => {
    const r = await req(P, 'POST', `/api/cmux/screen/lan-ticket?machine=m1&scope=${scope}${scope === 'rd' ? '&display=1' : ''}`, { headers: { authorization: `Bearer ${KEY}` } });
    assert.strictEqual(r.status, 200, fail(JSON.stringify(r)));
    assert.ok(r.json.endpoints.length >= 1 && r.json.endpoints[0].host === '127.0.0.1', fail(JSON.stringify(r.json)));
    return r.json;
  };
  // The mint itself is device-key only: SERVER_TOKEN is refused.
  assert.strictEqual((await req(P, 'POST', '/api/cmux/screen/lan-ticket?machine=m1&scope=sessions', { headers: { authorization: `Bearer ${TOKEN}` } })).status, 401);

  await t.test('(a) GET /api/sessions with scope sessions through the pinned door -> 200', async () => {
    const m = await mint('sessions');
    // A wrong pin fails closed before any request is sent (the ticket stays unspent, the door stays open).
    await assert.rejects(pinned(m.endpoints[0], 'A'.repeat(43)), /pin mismatch/);
    const s = await pinned(m.endpoints[0], m.spki);
    s.write(head('GET', '/api/sessions?scope=sessions&machine=m1', { 'x-hmx-lan-ticket': m.ticket }));
    const r = await readResponse(s);
    assert.strictEqual(r.status, 200, fail(JSON.stringify(r)));
    assert.ok(JSON.parse(r.body).sessions, r.body);
    // Same admitted connection: a path outside the scope is 404 (the connection is the device, scope-checked per request).
    s.write(head('GET', '/api/pair/devices', { authorization: `Bearer ${TOKEN}` }));
    const r2 = await readResponse(s);
    assert.strictEqual(r2.status, 404, JSON.stringify(r2));
    s.destroy();
  });

  await t.test('(a2) p57 Q4: /api/screen/prefs GET + POST through the pinned door on an rd ticket, as the device', async () => {
    const m = await mint('rd');
    const s = await pinned(m.endpoints[0], m.spki);
    s.write(head('GET', '/api/screen/prefs?scope=rd&machine=m1&display=1', { 'x-hmx-lan-ticket': m.ticket }));
    const g = await readResponse(s);
    assert.strictEqual(g.status, 200, fail(JSON.stringify(g)));
    assert.deepStrictEqual(JSON.parse(g.body), { fitToDevice: true }, 'on on a new pairing (HMX-216 RD-FIT: absent = on, the iPad hello asks)');
    // Same admitted connection: the redeemed device sets its own pref; a header token is not what counts.
    const body = JSON.stringify({ fitToDevice: true });
    s.write(`POST /api/screen/prefs HTTP/1.1\r\nhost: lan.example.test\r\ncontent-type: application/json\r\ncontent-length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
    const p = await readResponse(s);
    assert.strictEqual(p.status, 200, fail(JSON.stringify(p)));
    assert.deepStrictEqual(JSON.parse(p.body), { fitToDevice: true });
    const rec = JSON.parse(fs.readFileSync(path.join(tmp, 'devices.json'), 'utf8')).devices.find((d) => d.id === DEV);
    assert.strictEqual(rec.fitToDevice, true, 'stored on the presenting device record');
    // rd scope still reaches nothing else on that connection.
    s.write(head('GET', '/api/sessions', {}));
    assert.strictEqual((await readResponse(s)).status, 404);
    s.destroy();
    // The tunnel path answers the same record.
    assert.deepStrictEqual((await req(P, 'GET', '/api/screen/prefs', { headers: { authorization: `Bearer ${KEY}` } })).json, { fitToDevice: true });
  });

  let ws = null;
  const wsMsgs = [];
  await t.test('(b) WS upgrade with scope rd to the screen route -> 101 and the welcome frame', async () => {
    const m = await mint('rd');
    const s = await pinned(m.endpoints[0], m.spki);
    s.write(head('GET', `${WS}?scope=rd&machine=m1&display=1`, { connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-version': '13',
      'sec-websocket-key': crypto.randomBytes(16).toString('base64'), 'x-hmx-lan-ticket': m.ticket }));
    const r = await readResponse(s);
    assert.strictEqual(r.status, 101, fail(JSON.stringify(r)));
    const msgs = wsMsgs;
    const got = new Promise((resolve) => {
      const t0 = setTimeout(() => resolve(false), 8000);
      const rd = frameReader((txt) => { try { msgs.push(JSON.parse(txt)); } catch (_) {} if (msgs.some((x) => x.t === 'welcome')) { clearTimeout(t0); resolve(true); } });
      s.on('data', rd);
      if (r.rest && r.rest.length) rd(r.rest);
    });
    s.write(frame(HELLO));
    assert.ok(await got, fail('no welcome: ' + JSON.stringify(msgs)));
    const w = msgs.find((x) => x.t === 'welcome');
    assert.strictEqual(w.display, 1); assert.strictEqual(w.w, 800);
    ws = s;
  });

  // p57 RD-3: the dgram lane inside the real front door under bun. The door WS from (b) gets the offer; a fake app
  // (127.0.0.1 = the WS peer) sends sealed hellos, gets the answer, says up; the next keyframe rides the lane byte
  // equal; the app's down puts video back on the WS with a keyframe ask.
  await t.test('(b2) UDP lane under bun: offer, hello, up, keyframe on the lane byte equal, app down -> WS + keyframe', async () => {
    const until = async (f, ms = 8000) => { const t0 = Date.now(); while (!f()) { if (Date.now() - t0 > ms) return false; await new Promise((r) => setTimeout(r, 20)); } return true; };
    assert.ok(await until(() => wsMsgs.some((x) => x.t === 'udp' && x.v === 1)), fail('no udp offer: ' + JSON.stringify(wsMsgs.map((x) => x.t))));
    const off = wsMsgs.find((x) => x.t === 'udp' && x.v === 1);
    const k64 = off.key;
    assert.match(k64, /^[A-Za-z0-9_-]{43}$/, 'key is base64url, no padding');
    const kb = Buffer.from(k64, 'base64url');
    const sock = dgram.createSocket('udp4');
    await new Promise((r) => sock.bind(0, '127.0.0.1', r));
    t.after(() => { try { sock.close(); } catch (_) {} });
    const rx = createFecReceiver();
    const app = { acks: 0, frames: [] };
    sock.on('message', (d) => {
      const r = SU.openSealed(kb, d); if (!r) return;
      if (r.plain[0] === 0 && r.plain[2] === SU.K_HELLO_ACK) { app.acks++; return; }
      for (const e of rx.push(r.plain, Date.now())) if (e.type === 'frame') app.frames.push(e);
    });
    let ctr = 0;
    const hello = () => sock.send(SU.seal(kb, off.sid, ctr++, SU.controlPlain(SU.K_HELLO), true), off.port, '127.0.0.1');
    for (let i = 0; i < 5 && !app.acks; i++) { hello(); await until(() => app.acks > 0, 300); }
    assert.ok(app.acks > 0, fail('no hello answer'));
    const v = bridgeState.video;
    assert.ok(v, 'helper video stream open');
    ws.write(frame(JSON.stringify({ t: 'ready', gen: v.gen })));
    const n0 = bridgeState.ops.length;
    ws.write(frame(JSON.stringify({ t: 'udp', state: 'up', sid: off.sid })));
    const isKf = (why) => (o) => o.op === 'keyframe' && o.reason === why;
    assert.ok(await until(() => bridgeState.ops.slice(n0).some(isKf('udp_up'))), fail('no udp_up keyframe op ' + JSON.stringify(bridgeState.ops)));
    const kf = bridgeState.ops.slice(n0).find(isKf('udp_up'));
    const pkt = SS.encodePacket({ type: 1, flags: 1, gen: v.gen, seq: 1, grantId: kf.grantId }, crypto.randomBytes(6000));
    v.res.write(SS.frame(pkt));
    assert.ok(await until(() => app.frames.length === 1), fail('keyframe never reached the lane'));
    assert.strictEqual(Buffer.compare(app.frames[0].packet, pkt), 0, 'byte equal');
    assert.match(srv.log(), /screen-udp: up reason=hello/);
    // The app's down (its literal message): video back on the WS, keyframe asked.
    ws.write(frame(JSON.stringify({ t: 'ack', gen: v.gen, seq: 1 })));
    const n1 = bridgeState.ops.length;
    ws.write(frame(JSON.stringify({ t: 'udp', state: 'down', reason: 'loss', sid: off.sid })));
    assert.ok(await until(() => /screen-udp: down reason=app_loss/.test(srv.log())), fail('no down line'));
    assert.ok(await until(() => bridgeState.ops.slice(n1).some(isKf('udp_down'))), fail('no udp_down keyframe op'));
    assert.ok(!srv.log().includes(k64), 'key never logged');
  });

  await t.test('(c) revoke the device -> the live WS closes', async () => {
    assert.ok(ws && !ws.destroyed, 'no live WS from (b)');
    const closed = new Promise((resolve) => { const t0 = setTimeout(() => resolve(false), 8000); ws.once('close', () => { clearTimeout(t0); resolve(true); }); });
    const del = await req(P, 'DELETE', `/api/pair/devices/${encodeURIComponent(DEV)}`, { headers: { authorization: `Bearer ${TOKEN}` } });
    assert.strictEqual(del.status, 200, fail(JSON.stringify(del)));
    assert.ok(await closed, fail('WS still open after revoke'));
  });

  // A second device for (d) and (e): the first is revoked.
  const start2 = await req(P, 'POST', '/api/pair/start', { headers: { authorization: `Bearer ${TOKEN}` } });
  const claim2 = await req(P, 'POST', '/api/pair/claim', { body: { code: start2.json.code, deviceName: 'phone2' } });
  assert.strictEqual(claim2.status, 200, fail(JSON.stringify(claim2)));
  const KEY2 = claim2.json.deviceKey;
  const mint2 = async (scope) => {
    const r = await req(P, 'POST', `/api/cmux/screen/lan-ticket?machine=m1&scope=${scope}${scope === 'rd' ? '&display=1' : ''}`, { headers: { authorization: `Bearer ${KEY2}` } });
    assert.strictEqual(r.status, 200, fail(JSON.stringify(r)));
    return r.json;
  };

  await t.test('(d) 20 other paths through the door -> 404 (ticket present, scope sessions and rd)', async () => {
    const m = await mint2('sessions');
    const paths = ['/', '/index.html', '/app.js', '/healthz', '/api/version', '/api/pair/me', '/api/pair/devices', '/api/pair/start',
      '/api/cmux/tree', '/api/cmux/screen/lan-ticket', '/api/cmux/screen/info', '/api/machines', '/api/radar/state', '/api/cmux/tasks',
      '/api/sessions/x/input', '/api/sessions/x/name', '/api/accounts', '/api/upload', `${WS}`, '/api/sessions/../pair/me'];
    assert.strictEqual(paths.length, 20);
    for (const p of paths) {
      const sc = p === WS ? 'sessions' : (p.length % 2 ? 'sessions' : 'rd');
      const s = await pinned(m.endpoints[0], m.spki);
      s.write(head('GET', `${p}${p.includes('?') ? '&' : '?'}scope=${sc}&machine=m1`, { 'x-hmx-lan-ticket': m.ticket, authorization: `Bearer ${TOKEN}` }));
      const r = await readResponse(s);
      s.destroy();
      assert.strictEqual(r.status, 404, `${p} (${sc}) -> ${JSON.stringify(r)}`);
    }
    // The ticket was never spent by those: it still redeems for its own path.
    const s = await pinned(m.endpoints[0], m.spki);
    s.write(head('GET', '/api/sessions?scope=sessions&machine=m1', { 'x-hmx-lan-ticket': m.ticket }));
    assert.strictEqual((await readResponse(s)).status, 200);
    s.destroy();
  });

  await t.test('(e) a flood of 200 connects -> over-cap dropped at accept, server alive', async () => {
    const m = await mint2('sessions');      // keeps the door open
    const ep = m.endpoints[0];
    const socks = [];
    const outcomes = await Promise.all(Array.from({ length: 200 }, () => new Promise((resolve) => {
      const s = net.connect({ host: ep.host, port: ep.port });
      socks.push(s);
      const t0 = Date.now();
      s.on('error', () => {});
      s.on('close', () => resolve({ closedMs: Date.now() - t0 }));
      setTimeout(() => resolve({ open: true }), 1500);
    })));
    const dropped = outcomes.filter((o) => o.closedMs !== undefined && o.closedMs < 1500).length;
    for (const s of socks) s.destroy();
    assert.ok(dropped >= 190, `dropped ${dropped}/200`);
    const h = await req(P, 'GET', '/healthz');
    assert.strictEqual(h.status, 200, fail('healthz ' + JSON.stringify(h)));
    assert.strictEqual(srv.child.exitCode, null, 'server exited');
    // Once the flood is gone (pre-upgrade slots given back), a fresh pinned redeem still works.
    await new Promise((r) => setTimeout(r, 300));
    const s = await pinned(ep, m.spki);
    s.write(head('GET', '/api/sessions?scope=sessions&machine=m1', { 'x-hmx-lan-ticket': m.ticket }));
    assert.strictEqual((await readResponse(s)).status, 200, fail('redeem after flood'));
    s.destroy();
  });
});
