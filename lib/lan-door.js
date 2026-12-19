'use strict';
// f1b-L3 (p57 RD1 part 2): the direct door. A TLS 1.3 listener with the f1b-L1 cert, opened on demand when a device
// mints a ticket over the tunnel, closed when no unspent ticket and no admitted connection remain. Off unless the
// Bridge has a state dir and SERVER_TOKEN is set (f1b A4).
//
// * Bind (f1b A2 + p57 R1): only allowlisted addresses from os.networkInterfaces(): private IPv4 (RFC 1918) and
//   ULA IPv6 on `en*`, and the Tailscale range 100.64.0.0/10 on `utun*`. Any other utun (VPNs), feth, bridge,
//   vmnet, ipsec, ppp, loopback, public or link-local address is never bound. Never 0.0.0.0. One port for all.
// * Accept (f1b A3): over-cap connections (total / per peer IP) are dropped at TCP accept, before TLS. A
//   connection must finish TLS + its first head + redeem within deadlineMs.
// * Redeem (f1b A1, lead ruling): the first head carries the ticket (header x-hmx-lan-ticket). tickets.admit()
//   rebuilds { kind: 'device', dev } and runs the plan policy with it (failClosed); any error refuses 503. The
//   ticket's scope picks the paths: 'rd' = the screen socket only; 'sessions' = the sessions list, thread reads
//   and sends (p57 R2: one listener for both).
// * Hand-off: an admitted connection is spliced to the server's own inner listener (loopback TCP). The door keeps
//   '<target port>:<hop local port>' -> session, so server.js reads the request's credential from the door
//   (sessionFor), never from headers, and re-checks the scope on every request of the connection.
// * Live sessions: each admitted connection is tracked through o.track (server.js: planPolicy.track), so a revoke,
//   pause or downgrade closes it like any tunnel session. No ticket, address or key is logged.
const os = require('os');
const net = require('net');
const tls = require('tls');
const { LIMITS } = require('../config/limits');

const TICKET_HEADER = 'x-hmx-lan-ticket';
const WS_PATH = '/api/cmux/screen/ws';
// p57 Q4 (HMX-216): the device's own Remote Desktop prefs (GET + POST, fitToDevice) ride the rd scope, so the direct
// path carries them like the tunnel. The server still answers only the redeemed device (planCred) and checks the method.
const PREFS_PATH = '/api/screen/prefs';
const SCOPES = Object.freeze(['rd', 'sessions']);
const SESSIONS_PATHS = [
  /^\/api\/sessions$/, /^\/api\/sessions-stream$/,
  /^\/api\/sessions\/[^/]+\/(thread|thread-stream|attachment\/[^/]+|upload\/[^/]+)$/,
  /^\/api\/cmux\/send$/,
];

function pathAllowed(scope, p) {
  if (scope === 'rd') return p === WS_PATH || p === PREFS_PATH;
  if (scope === 'sessions') return SESSIONS_PATHS.some((r) => r.test(p));
  return false;
}

function v4(a) { const m = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(a); return m ? m.slice(1).map(Number) : null; }
const isPrivate4 = (o) => o[0] === 10 || (o[0] === 172 && o[1] >= 16 && o[1] <= 31) || (o[0] === 192 && o[1] === 168);
const isTailnet4 = (o) => o[0] === 100 && o[1] >= 64 && o[1] <= 127;     // 100.64.0.0/10
const isUla6 = (a) => /^f[cd][0-9a-f]{2}:/i.test(a);

/** ifaces: os.networkInterfaces() shape -> addresses the door may bind (strings), in interface order. */
function allowedAddresses(ifaces) {
  const out = [];
  for (const [name, list] of Object.entries(ifaces || {})) {
    for (const x of list || []) {
      if (!x || x.internal || typeof x.address !== 'string') continue;
      const fam = x.family === 4 || x.family === 'IPv4' ? 4 : 6;
      const o = fam === 4 ? v4(x.address) : null;
      if (/^en\d+$/.test(name)) {
        if ((o && isPrivate4(o)) || (fam === 6 && isUla6(x.address))) out.push(x.address);
      } else if (/^utun\d+$/.test(name)) {
        if (o && isTailnet4(o)) out.push(x.address);          // p57 R1: Tailscale only; other utun refused
      }
    }
  }
  return [...new Set(out)];
}

function parseHead(head) {
  const lines = head.split('\r\n');
  const m = /^([A-Z]+) (\S+) HTTP\/1\.[01]$/.exec(lines[0] || '');
  if (!m) return null;
  const headers = {};
  for (let i = 1; i < lines.length; i++) {
    const c = lines[i].indexOf(':');
    if (c > 0) headers[lines[i].slice(0, c).trim().toLowerCase()] = lines[i].slice(c + 1).trim();
  }
  let u;
  try { u = new URL(m[2], 'http://door.invalid'); } catch (_) { return null; }
  return { method: m[1], path: u.pathname, query: u.searchParams, headers };
}

const reply = (status, text) => `HTTP/1.1 ${status} ${text}\r\ncontent-type: application/json\r\ncontent-length: ${JSON.stringify({ error: text.toLowerCase().replace(/ /g, '_') }).length}\r\nconnection: close\r\n\r\n${JSON.stringify({ error: text.toLowerCase().replace(/ /g, '_') })}`;
const STATUS_TEXT = { 401: 'Unauthorized', 402: 'Payment Required', 404: 'Not Found', 429: 'Too Many', 431: 'Too Large', 503: 'Unavailable' };
const refuse = (sock, status) => { try { sock.end(reply(status, STATUS_TEXT[status] || 'Refused')); } catch (_) {} setTimeout(() => sock.destroy(), 200).unref(); };

/**
 * o: { enabled(), serverToken(), cert ({ load() -> { certPem, keyPem, spki } | null }), tickets (lib/lan-ticket.js),
 *      authorize(cred, rec) -> refusal | null (failClosed), track({ cred, rec, close }) -> untrack,
 *      target() -> { host, port } of the server's inner loopback listener | null, interfaces (os.networkInterfaces),
 *      bindHosts (tests only: replaces the allowlist), limits, log }
 */
function createLanDoor(o) {
  const L = { ...LIMITS.lanDirect, ...(o.limits || {}) };
  const log = o.log || ((m) => console.log(m));
  const interfaces = o.interfaces || (() => os.networkInterfaces());
  const servers = [];                 // one tls.Server per bound address, all on one port
  let port = null, bound = [], opening = null;
  const pre = new Map();              // peer ip -> pre-upgrade count
  let preTotal = 0;
  const pending = new Map();          // '<peer ip>:<peer port>' -> give back its pre-upgrade slot (and clear the deadline)
  const uncount = (peer) => { preTotal--; const n = (pre.get(peer) || 1) - 1; if (n > 0) pre.set(peer, n); else pre.delete(peer); };
  const live = new Set();             // admitted { client, up, untrack }
  const hops = new Map();             // '<target port>:<hop local port>' -> { cred, rec, scope }

  // HMX-216 DP-LOG: refusals counted per door open, logged once per reason when the door closes (count only: no
  // address, ticket or pin). tls = handshake error; no_ticket = a head without a ticket (or unreadable); bad_ticket =
  // a ticket refused (redeem, scope or path); closed = TLS done, closed before any head (e.g. an app race loser).
  const REFUSED = ['tls', 'no_ticket', 'bad_ticket', 'closed'];
  let refused = {};
  const refuseCount = (reason) => { refused[reason] = (refused[reason] || 0) + 1; };
  // Admissions counted the same way, per scope (rd | sessions): `lan-door: admitted scope=<scope> n=<count>`.
  let admitted = {};
  const flushRefused = () => {
    for (const sc of SCOPES) if (admitted[sc]) log(`lan-door: admitted scope=${sc} n=${admitted[sc]}`);
    for (const r of REFUSED) if (refused[r]) log(`lan-door: refused reason=${r} n=${refused[r]}`);
    refused = {}; admitted = {};
  };

  const isOn = () => { try { return !!o.enabled() && !!o.serverToken(); } catch (_) { return false; } };

  function onSecure(client) {
    let buf = Buffer.alloc(0);
    let headSeen = false;
    const key = (client.remoteAddress || '') + ':' + client.remotePort;
    const release = () => { const g = pending.get(key); if (g) g(); };
    client.on('close', release);
    client.once('close', () => { if (!headSeen) refuseCount('closed'); });
    const onData = async (d) => {
      buf = Buffer.concat([buf, d]);
      const end = buf.indexOf('\r\n\r\n');
      if (end < 0) { if (buf.length > L.doorHeadMax) { headSeen = true; refuseCount('no_ticket'); client.removeListener('data', onData); release(); refuse(client, 431); } return; }
      headSeen = true;
      client.removeListener('data', onData);
      client.pause();
      const h = parseHead(buf.toString('latin1', 0, end));
      const ticket = h && h.headers[TICKET_HEADER];
      const scope = h && (h.query.get('scope') || 'rd');
      if (!h || !ticket || !SCOPES.includes(scope) || !pathAllowed(scope, h.path)) {
        refuseCount(h && ticket ? 'bad_ticket' : 'no_ticket');
        release(); return refuse(client, h && ticket ? 404 : 401);
      }
      let spki = null;
      try { const c = o.cert.load(); spki = c && c.spki; } catch (_) { spki = null; }
      if (!spki) { release(); return refuse(client, 503); }
      const display = scope === 'rd' ? Number(h.query.get('display') || 1) : null;
      const want = { scope, machine: h.query.get('machine') || '', display, spki };
      let r;
      try { r = await o.tickets.admit(ticket, want, (cred, rec) => o.authorize(cred, rec)); } catch (_) { r = { status: 503 }; }
      if (!r || !r.cred) { refuseCount('bad_ticket'); release(); afterChange(); return refuse(client, (r && r.status) || 503); }
      let t = null;
      try { t = o.target(scope, h.path); } catch (_) { t = null; }   // path: under Bun only the screen socket goes to the WS listener
      if (!t || !t.port || client.destroyed) { release(); afterChange(); return refuse(client, 503); }
      release();
      const up = net.connect({ host: t.host || '127.0.0.1', port: t.port });
      const sess = { client, up, untrack: null, key: null, cred: r.cred, rec: r.rec, scope, closers: new Set() };
      live.add(sess);
      admitted[scope] = (admitted[scope] || 0) + 1;
      const kill = () => {
        if (!live.has(sess)) return;
        live.delete(sess);
        if (sess.key) hops.delete(sess.key);
        if (sess.untrack) { try { sess.untrack(); } catch (_) {} }
        for (const fn of [...sess.closers]) { try { fn(); } catch (_) {} }
        sess.closers.clear();
        client.destroy(); up.destroy();
        afterChange();
      };
      try { sess.untrack = o.track({ cred: r.cred, rec: r.rec, close: kill }); } catch (_) { kill(); return; }
      up.once('connect', () => {
        sess.key = t.port + ':' + up.localPort;
        // p57 RD-3: peer = the device's address as the door saw it (the inner hop is loopback); onClose(fn) runs fn
        // when this session ends for any reason (revoke, pause, downgrade, socket close), so a UDP lane dies with it.
        hops.set(sess.key, { cred: r.cred, rec: r.rec, scope, peer: client.remoteAddress || '', local: client.localAddress || '',
          onClose: (fn) => { if (!live.has(sess)) { try { fn(); } catch (_) {} return () => {}; } sess.closers.add(fn); return () => sess.closers.delete(fn); } });
        up.write(buf); buf = null;
        client.pipe(up); up.pipe(client);
        client.resume();
      });
      for (const s of [client, up]) { s.on('error', kill); s.on('close', kill); }
      afterChange();
    };
    client.on('data', onData);
  }

  function onTcp(sock) {
    const peer = sock.remoteAddress || '';
    if (preTotal >= L.doorPreUpgradeMax || (pre.get(peer) || 0) >= L.doorPerPeerMax) { sock.destroy(); return false; }
    preTotal++; pre.set(peer, (pre.get(peer) || 0) + 1);
    return true;
  }

  async function open() {
    if (!isOn()) { close(); return false; }
    if (port) return true;
    if (opening) return opening;
    opening = (async () => {
      const c = o.cert.load();
      if (!c || !c.certPem || !c.keyPem) return false;
      const hosts = o.bindHosts ? o.bindHosts.slice() : allowedAddresses(interfaces());
      if (!hosts.length) return false;
      let p = 0;
      const got = [];
      for (const host of hosts) {
        const srv = tls.createServer({ key: c.keyPem, cert: c.certPem, minVersion: 'TLSv1.3', maxVersion: 'TLSv1.3', handshakeTimeout: L.doorDeadlineMs });
        // Caps run on the raw TCP socket, before any TLS work. Each accepted socket gets the 3 s deadline.
        srv.on('connection', (sock) => {
          if (!onTcp(sock)) return;
          const dl = setTimeout(() => sock.destroy(), L.doorDeadlineMs);
          if (dl.unref) dl.unref();
          const key = (sock.remoteAddress || '') + ':' + sock.remotePort;
          let counted = true;
          const giveBack = () => { clearTimeout(dl); if (!counted) return; counted = false; pending.delete(key); uncount(sock.remoteAddress || ''); };
          pending.set(key, giveBack);
          sock.once('close', giveBack);
        });
        srv.on('secureConnection', (client) => {
          client.on('error', () => client.destroy());
          // Bun emits secureConnection for a failed handshake (plain bytes) and never tlsClientError; such a socket
          // has no negotiated cipher. Count it as tls and drop it (Node never gets here for one).
          let ci = null;
          try { ci = client.getCipher && client.getCipher(); } catch (_) { ci = null; }
          if (!ci || !ci.name) { refuseCount('tls'); client.destroy(); return; }
          onSecure(client);
        });
        srv.on('tlsClientError', (_e, s) => { refuseCount('tls'); try { s.destroy(); } catch (_) {} });
        try {
          await new Promise((resolve, reject) => { srv.once('error', reject); srv.listen(p, host, () => { srv.removeListener('error', reject); resolve(); }); });
        } catch (_) { try { srv.close(); } catch (__) {} continue; }
        if (!p) p = srv.address().port;
        servers.push(srv); got.push(host);
      }
      if (!servers.length) return false;
      port = p; bound = got;
      log(`lan-door: open addresses=${bound.length}`);
      return true;
    })().finally(() => { opening = null; });
    return opening;
  }

  function close() {
    const was = servers.length;
    for (const s of servers.splice(0)) { try { s.close(); } catch (_) {} }
    port = null; bound = [];
    for (const s of [...live]) { try { s.client.destroy(); s.up.destroy(); } catch (_) {} for (const fn of [...s.closers]) { try { fn(); } catch (_) {} } s.closers.clear(); }
    if (was) { flushRefused(); log('lan-door: closed'); }
  }

  // Closed while connecting only: no unspent ticket and no admitted connection = close. Setting off = close all.
  function afterChange() {
    if (!isOn()) return close();
    let unspent = 0;
    try { unspent = o.tickets.unspent(); } catch (_) { unspent = 0; }
    if (port && !unspent && !live.size && !opening) close();
  }

  /** server.js: the door session a request arrived on ({ cred, rec, scope, peer, local, onClose(fn) -> off }) or null. */
  function sessionFor(req) {
    const s = req && req.socket;
    if (!s || !s.localPort || !s.remotePort) return null;
    return hops.get(s.localPort + ':' + s.remotePort) || null;
  }

  const endpoints = () => (port ? bound.map((host) => ({ host, port })) : []);
  const stats = () => ({ open: !!port, bound: bound.length, live: live.size, preTotal, refused: { ...refused }, admitted: { ...admitted } });
  // A sweep for tickets that expired unspent (the door would otherwise stay open until the next event).
  const sweepT = setInterval(afterChange, L.ticketTtlMs);
  if (sweepT.unref) sweepT.unref();
  const stop = () => { clearInterval(sweepT); close(); };

  return { open, close, afterChange, sessionFor, endpoints, port: () => port, stats, stop };
}

module.exports = { createLanDoor, allowedAddresses, pathAllowed, TICKET_HEADER, SCOPES, WS_PATH, PREFS_PATH };
