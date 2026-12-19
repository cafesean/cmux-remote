'use strict';
// f1b-L3: the direct door (lib/lan-door.js). TLS 1.3 on 127.0.0.1 ephemeral ports only (bindHosts test override);
// the interface allowlist is checked on fake interface lists. Real plan policy with a stub hub. Example values only.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const net = require('net');
const tls = require('tls');
const path = require('path');
const { createLanDoor, allowedAddresses, pathAllowed, TICKET_HEADER } = require('../lib/lan-door');
const { createLanTickets } = require('../lib/lan-ticket');
const { createLanCert } = require('../lib/lan-cert');
const { createPolicy } = require('../lib/plan-policy');

const quiet = { error() {}, log() {} };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'f1b-door-'));
function stubHub() {
  const h = { entitlement: { enforced: true, plan: 'pro', limits: { maxMachines: null, maxDevices: null, remoteDesktop: 'full' } },
    plans: { enforced: true, defaultPlan: 'free', plans: [{ code: 'free', limits: { maxMachines: 1, maxDevices: 1, remoteDesktop: 'view' } }] },
    devices: [{ id: 'hub-1', status: 'active' }] };
  h.client = { plans: async () => h.plans, entitlement: async () => h.entitlement, devices: async () => h.devices };
  return h;
}

async function world(over = {}) {
  const d = tmp();
  fs.writeFileSync(path.join(d, 'owner.json'), JSON.stringify({ ownerSub: 'owner-example', ownerEpoch: 1 }));
  fs.writeFileSync(path.join(d, 'hub-access-token'), JSON.stringify({ ownerSub: 'owner-example', ownerEpoch: 1, accessToken: 'tok-example', exp: 4e9 }));
  const hub = stubHub();
  const policy = createPolicy({ hub: hub.client, stateDir: d, log: quiet });
  await policy.refresh();
  const devices = new Map([['dev1', { id: 'dev1', keyHash: 'h1', hubDeviceId: 'hub-1', ownerSub: 'owner-example', ownerEpoch: 1 }]]);
  const tickets = createLanTickets({ bootId: 'boot-a', byId: (id) => devices.get(id) || null, owner: () => policy.owner() });
  const cert = createLanCert({ dir: d });
  // The server's inner listener: answers each request "ok" and keeps the connection open.
  const inner = net.createServer((s) => { s.on('data', () => { s.write('HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\nok'); }); s.on('error', () => {}); });
  await new Promise((r) => inner.listen(0, '127.0.0.1', r));
  let on = true;
  const machineIds = ['m1', 'm2'];
  const door = createLanDoor({
    enabled: () => on, serverToken: () => 'example-token', cert, tickets, bindHosts: ['127.0.0.1'], log: () => {},
    authorize: (cred, rec) => policy.authorize({ headers: {}, socket: {} }, new URL('http://x/'), { op: 'api', method: 'GET', path: '/api/cmux/screen/ws',
      cred, local: false, machineId: rec.machine, machineIds, keys: [...devices.values()], failClosed: true }),
    track: ({ cred, rec, close }) => policy.track({ cred, machineId: rec.machine, local: false, keys: () => [...devices.values()],
      currentDev: () => devices.get(cred.dev.id) || null, credOk: () => !!devices.get(cred.dev.id) && devices.get(cred.dev.id).keyHash === cred.dev.keyHash, close }),
    target: () => ({ host: '127.0.0.1', port: inner.address().port }),
    ...over,
  });
  const mint = (scope = 'rd', machine = 'm1') => tickets.mint({ dev: devices.get('dev1'), machine, display: 1, spki: cert.spki(), scope });
  const done = () => { door.stop(); inner.close(); };
  return { door, tickets, devices, hub, policy, mint, done, machineIds, setOn: (v) => { on = v; } };
}

// Connects, sends one head, resolves { text, closed } after the first answer (or close).
function dial(port, head) {
  return new Promise((resolve) => {
    const c = tls.connect({ host: '127.0.0.1', port, rejectUnauthorized: false, minVersion: 'TLSv1.3' });
    let text = '', settled = false;
    const closed = new Promise((r) => c.on('close', r));
    const out = () => { if (!settled) { settled = true; resolve({ c, text: () => text, closed, proto: c.getProtocol() }); } };
    c.on('secureConnect', () => c.write(head));
    c.on('data', (b) => { text += b.toString(); out(); });
    c.on('error', () => {});
    c.on('close', out);
  });
}
const rdHead = (t, extra = '') => `GET /api/cmux/screen/ws?machine=m1&display=1${extra} HTTP/1.1\r\nhost: door.example.test\r\nupgrade: websocket\r\n${TICKET_HEADER}: ${t}\r\n\r\n`;
const within = (p, ms) => Promise.race([p.then(() => true), new Promise((r) => setTimeout(() => r(false), ms))]);

test('allowlist: private en*, Tailscale 100.64/10 on utun*; other utun, feth, bridge, public, loopback refused', () => {
  const ifaces = {
    lo0: [{ address: '127.0.0.1', family: 'IPv4', internal: true }],
    en0: [{ address: '192.168.1.20', family: 'IPv4' }, { address: 'fd12:3456::1', family: 'IPv6' }, { address: 'fe80::1', family: 'IPv6' }],
    en1: [{ address: '203.0.113.5', family: 'IPv4' }],
    utun3: [{ address: '100.101.102.103', family: 'IPv4' }],
    utun4: [{ address: '10.8.0.2', family: 'IPv4' }],
    utun5: [{ address: '100.128.0.1', family: 'IPv4' }],
    feth0: [{ address: '10.0.0.9', family: 'IPv4' }],
    bridge100: [{ address: '192.168.64.1', family: 'IPv4' }],
    vmnet8: [{ address: '172.16.5.1', family: 'IPv4' }],
  };
  assert.deepStrictEqual(allowedAddresses(ifaces), ['192.168.1.20', 'fd12:3456::1', '100.101.102.103']);
  assert.deepStrictEqual(allowedAddresses({ utun2: [{ address: '10.8.0.2', family: 'IPv4' }] }), []);
});

test('no allowlisted interface: the door does not open (fake interface list, nothing bound)', async () => {
  const w = await world({ bindHosts: undefined, interfaces: () => ({ utun7: [{ address: '10.9.0.2', family: 'IPv4' }], feth0: [{ address: '10.0.0.9', family: 'IPv4' }] }) });
  w.mint();
  assert.strictEqual(await w.door.open(), false);
  assert.strictEqual(w.door.port(), null);
  assert.deepStrictEqual(w.door.endpoints(), []);
  w.done();
});

test('scope paths: rd = screen socket + own screen prefs (p57 Q4); sessions = list, thread reads, send', () => {
  assert.ok(pathAllowed('rd', '/api/cmux/screen/ws'));
  assert.ok(pathAllowed('rd', '/api/screen/prefs'));
  for (const p of ['/api/sessions', '/api/screen/prefs/x', '/api/screen/prefsx', '/api/screen', '/api/cmux/screen/info', '/api/pair/devices']) assert.ok(!pathAllowed('rd', p), p);
  assert.ok(!pathAllowed('sessions', '/api/screen/prefs'));
  for (const p of ['/api/sessions', '/api/sessions-stream', '/api/sessions/s1/thread', '/api/sessions/s1/thread-stream', '/api/cmux/send']) assert.ok(pathAllowed('sessions', p), p);
  for (const p of ['/api/cmux/screen/ws', '/api/pair/devices', '/api/cmux/fs/read', '/api/cmux/accounts', '/', '/api/cmux/screen/mouse']) assert.ok(!pathAllowed('sessions', p), p);
});

test('TLS 1.3 + redeemed ticket -> spliced to the inner listener as the device; sessionFor names the device', async () => {
  const w = await world();
  const t = w.mint();
  assert.ok(await w.door.open());
  const c = await dial(w.door.port(), rdHead(t.ticket));
  assert.strictEqual(c.proto, 'TLSv1.3');
  assert.match(c.text(), /200 OK/);
  assert.strictEqual(w.door.stats().live, 1);
  c.c.destroy(); await c.closed; w.done();
});

test('revoke ends a live direct session at once', async () => {
  const w = await world();
  const t = w.mint(); await w.door.open();
  const c = await dial(w.door.port(), rdHead(t.ticket));
  assert.match(c.text(), /200 OK/);
  w.devices.delete('dev1'); w.policy.recheck(w.machineIds);
  assert.ok(await within(c.closed, 1000), 'closed after revoke');
  w.done();
});

test('hub pause ends a live direct session', async () => {
  const w = await world();
  const t = w.mint(); await w.door.open();
  const c = await dial(w.door.port(), rdHead(t.ticket));
  assert.match(c.text(), /200 OK/);
  w.hub.devices = [{ id: 'hub-1', status: 'paused' }];
  await w.policy.refresh(); w.policy.recheck(w.machineIds);
  assert.ok(await within(c.closed, 1000), 'closed after pause');
  w.done();
});

test('plan downgrade ends a live direct session (machine over the Free limit)', async () => {
  const w = await world();
  const t = w.mint('rd', 'm2'); await w.door.open();
  const c = await dial(w.door.port(), rdHead(t.ticket).replace('machine=m1', 'machine=m2'));
  assert.match(c.text(), /200 OK/);
  w.hub.entitlement = { enforced: true, plan: 'free', free: true, limits: { maxMachines: 1, maxDevices: 1, remoteDesktop: 'view' } };
  await w.policy.refresh(); w.policy.recheck(w.machineIds);
  assert.ok(await within(c.closed, 1000), 'closed after downgrade');
  w.done();
});

test('wrong scope refused: a sessions ticket on the screen socket, an rd ticket on the sessions list', async () => {
  const w = await world();
  const s = w.mint('sessions'); const r = w.mint('rd'); w.mint('rd'); await w.door.open();   // unspent tickets keep the door open
  const port = w.door.port();
  const a = await dial(port, rdHead(s.ticket));            // scope defaults to rd: ticket is 'sessions'
  assert.match(a.text(), /401/);
  const b = await dial(port, `GET /api/sessions?machine=m1&scope=sessions HTTP/1.1\r\nhost: x\r\n${TICKET_HEADER}: ${r.ticket}\r\n\r\n`);
  assert.match(b.text(), /401/);
  const c = await dial(port, `GET /api/pair/devices?machine=m1&scope=sessions HTTP/1.1\r\nhost: x\r\n${TICKET_HEADER}: x\r\n\r\n`);
  assert.match(c.text(), /404/);
  w.done();
});

test('sessions scope admitted for the sessions list', async () => {
  const w = await world();
  const s = w.mint('sessions'); await w.door.open();
  const c = await dial(w.door.port(), `GET /api/sessions?machine=m1&scope=sessions HTTP/1.1\r\nhost: x\r\n${TICKET_HEADER}: ${s.ticket}\r\n\r\n`);
  assert.match(c.text(), /200 OK/);
  c.c.destroy(); await c.closed; w.done();
});

test('ticket redeem error refuses 503 (authorize throws), bad ticket 401; nothing reaches the inner listener', async () => {
  const w = await world({ authorize: () => { throw new Error('boom'); } });
  const t = w.mint(); w.mint(); await w.door.open();
  const port = w.door.port();
  const a = await dial(port, rdHead(t.ticket));
  assert.match(a.text(), /503/);
  const w2 = await world({ tickets: { admit: () => { throw new Error('boom'); }, unspent: () => 1 } });
  await w2.door.open();
  const b = await dial(w2.door.port(), rdHead('anything'));
  assert.match(b.text(), /503/);
  const c = await dial(port, rdHead('not-a-ticket'));
  assert.match(c.text(), /401/);
  assert.strictEqual(w.door.stats().live, 0);
  w.done(); w2.done();
});

test('listener closes when the setting is off; never opens while off or without SERVER_TOKEN', async () => {
  const w = await world();
  const t = w.mint(); await w.door.open();
  const c = await dial(w.door.port(), rdHead(t.ticket));
  assert.match(c.text(), /200 OK/);
  w.setOn(false); w.door.afterChange();
  assert.strictEqual(w.door.port(), null);
  assert.ok(await within(c.closed, 1000), 'live session closed with the door');
  assert.strictEqual(await w.door.open(), false);
  w.done();
  const w2 = await world({ serverToken: () => '' });
  w2.mint();
  assert.strictEqual(await w2.door.open(), false);
  w2.done();
});

test('door closes when idle: ticket spent and connection gone', async () => {
  const w = await world();
  const t = w.mint(); await w.door.open();
  const c = await dial(w.door.port(), rdHead(t.ticket));
  assert.ok(w.door.port());
  c.c.destroy(); await c.closed;
  await new Promise((r) => setTimeout(r, 50));
  assert.strictEqual(w.door.port(), null);
  w.done();
});

test('accept caps: over the per-peer cap is dropped at accept', async () => {
  const w = await world({ limits: { doorPerPeerMax: 2, doorPreUpgradeMax: 16 } });
  w.mint(); await w.door.open();
  const socks = [];
  for (let i = 0; i < 2; i++) socks.push(net.connect(w.door.port(), '127.0.0.1'));
  await new Promise((r) => setTimeout(r, 50));
  const third = net.connect(w.door.port(), '127.0.0.1');
  const closed = await within(new Promise((r) => third.on('close', r)), 1000);
  third.on('error', () => {});
  assert.ok(closed, 'third pre-upgrade connection dropped');
  for (const s of socks) { s.on('error', () => {}); s.destroy(); }
  w.done();
});

test('HMX-216 DP-LOG: refusals counted per door open, one count-only line per reason at close', async () => {
  const lines = [];
  const w = await world({ log: (m) => lines.push(m) });
  w.mint();
  assert.equal(await w.door.open(), true);
  const port = w.door.port();
  // no_ticket: a head without a ticket (twice).
  for (let i = 0; i < 2; i++) { const r = await dial(port, 'GET /api/cmux/screen/ws?machine=m1 HTTP/1.1\r\nhost: door.example.test\r\n\r\n'); await r.closed; }
  // bad_ticket: an unknown ticket.
  { const r = await dial(port, rdHead('not-a-ticket-example')); await r.closed; }
  // closed: TLS done, closed before any head (an app race loser).
  await new Promise((resolve) => { const c = tls.connect({ host: '127.0.0.1', port, rejectUnauthorized: false, minVersion: 'TLSv1.3' }); c.on('secureConnect', () => c.end()); c.on('error', () => {}); c.on('close', resolve); });
  // tls: plain bytes, not a TLS hello.
  await new Promise((resolve) => { const s = net.connect(port, '127.0.0.1', () => s.write('GET / HTTP/1.1\r\n\r\n')); s.on('error', () => {}); s.on('close', resolve); });
  await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual(w.door.stats().refused, { no_ticket: 2, bad_ticket: 1, closed: 1, tls: 1 });
  assert.equal(lines.filter((l) => l.startsWith('lan-door: refused')).length, 0, 'nothing logged while open');
  w.door.close();
  const ref = lines.filter((l) => l.startsWith('lan-door: refused'));
  assert.deepEqual(ref, ['lan-door: refused reason=tls n=1', 'lan-door: refused reason=no_ticket n=2', 'lan-door: refused reason=bad_ticket n=1', 'lan-door: refused reason=closed n=1']);
  for (const l of ref) assert.doesNotMatch(l, /127\.0\.0\.1|not-a-ticket|example/);
  assert.deepEqual(w.door.stats().refused, {}, 'counts reset for the next door open');
  w.done();
});

test('HMX-216 DP-LOG: admitted counted per scope, one count-only line per scope at close (no address, ticket or pin)', async () => {
  const lines = [];
  const w = await world({ log: (m) => lines.push(m) });
  const r1 = w.mint('rd'); const r2 = w.mint('rd'); const s1 = w.mint('sessions'); w.mint('rd');   // one unspent keeps it open
  assert.equal(await w.door.open(), true);
  const port = w.door.port();
  const a = await dial(port, rdHead(r1.ticket));
  const b = await dial(port, rdHead(r2.ticket));
  const c = await dial(port, `GET /api/sessions?machine=m1&scope=sessions HTTP/1.1\r\nhost: door.example.test\r\n${TICKET_HEADER}: ${s1.ticket}\r\n\r\n`);
  for (const x of [a, b, c]) assert.match(x.text(), /200 OK/);
  { const r = await dial(port, rdHead('not-a-ticket-example')); await r.closed; }
  assert.deepEqual(w.door.stats().admitted, { rd: 2, sessions: 1 });
  assert.equal(lines.filter((l) => l.startsWith('lan-door: admitted')).length, 0, 'nothing logged while open');
  w.door.close();
  const adm = lines.filter((l) => l.startsWith('lan-door: admitted') || l.startsWith('lan-door: refused'));
  assert.deepEqual(adm, ['lan-door: admitted scope=rd n=2', 'lan-door: admitted scope=sessions n=1', 'lan-door: refused reason=bad_ticket n=1']);
  for (const l of adm) assert.doesNotMatch(l, /127\.0\.0\.1|ticket-example|door\.example|dev1|owner-example|[A-Za-z0-9_-]{20,}/);
  for (const t of [r1, r2, s1]) for (const l of adm) assert.ok(!l.includes(t.ticket));
  assert.deepEqual(w.door.stats().admitted, {}, 'counts reset for the next door open');
  for (const x of [a, b, c]) x.c.destroy();
  w.done();
});
