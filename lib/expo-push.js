'use strict';
// expo-push.js — D96: the native iPhone app's push channel. The app registers an Expo push token
// (POST /api/push/register) and each new cmux alert goes to the Expo Push API, which hands it to
// APNs/FCM. No SDK: one JSON POST per batch of at most EXPO_BATCH messages.
//
// Expo answers per message, in order: { data: [{ status: 'ok' } | { status: 'error', details: { error } }] }.
// `DeviceNotRegistered` means the app was uninstalled or the token rotated: that token is dropped.

const EXPO_PUSH_URL = 'https://exp.host/--/api/v2/push/send';
// Expo's documented cap per request.
const EXPO_BATCH = 100;
// One batch POST gives up after this long, so a slow Expo never holds up the next poll.
const EXPO_TIMEOUT_MS = 10000;
// Registered native devices kept per server; the oldest is dropped past this.
const EXPO_MAX_TOKENS = 50;
// Expo push tokens look like ExponentPushToken[xxxx] (or ExpoPushToken[xxxx]).
const TOKEN_RE = /^Expo(nent)?PushToken\[[A-Za-z0-9_-]{1,200}\]$/;

const validToken = (t) => typeof t === 'string' && TOKEN_RE.test(t);

// p57 H4: per-ticket errors that mean the app's push credentials are missing or wrong (not one device's fault).
const CREDENTIAL_ERRORS = Object.freeze(['InvalidCredentials', 'MismatchSenderId']);
// Expo's per-ticket `message` can quote the device token ("ExponentPushToken[...] is not a registered ...").
const ANY_TOKEN_RE = /Expo(nent)?PushToken\[[^\]]*\]/g;
const MESSAGE_MAX = 300;
const { redactTokens } = require('./redact-tokens');
function cleanMessage(m) {
  if (typeof m !== 'string' || !m) return null;
  return redactTokens(m.replace(ANY_TOKEN_RE, 'ExpoPushToken[…]')).replace(/\s+/g, ' ').trim().slice(0, MESSAGE_MAX) || null;
}

// p57 H4: the newest send (one sendExpo call, all its chunks): counts and the FIRST per-ticket error + message.
// Never a token. Read by the health list (lib/health.js pushCheck) through lastBatch().
let newest = null;
function summarize(results, at) {
  const failedOnes = results.filter((r) => !r.ok);
  const first = failedOnes[0] || null;
  return {
    at,
    ok: results.length - failedOnes.length,
    failed: failedOnes.length,
    credential: failedOnes.filter((r) => CREDENTIAL_ERRORS.includes(r.error)).length,
    error: first ? first.error : null,
    message: first ? (first.message || null) : null,
  };
}
// One result row; `message` only when Expo gave one (keeps the old row shape otherwise).
const row = (token, ok, gone, error, message) => (message ? { token, ok, gone, error, message } : { token, ok, gone, error });
const lastBatch = () => (newest ? { ...newest } : null);

function chunk(list, n) {
  const out = [];
  for (let i = 0; i < list.length; i += n) out.push(list.slice(i, i + n));
  return out;
}

// payload = alerts' { title, body, tag, machine, surface } -> one Expo message per token.
function messageFor(token, payload) {
  return {
    to: token,
    title: payload.title,
    body: payload.body || '',
    sound: 'default',
    priority: 'high',
    // iOS groups by thread; Android replaces by tag-ish collapse id.
    threadId: payload.tag || undefined,
    data: { machine: payload.machine || null, surface: payload.surface || null, tag: payload.tag || null,
      ...(payload.kind ? { kind: payload.kind, id: payload.id || null } : {}) },   // D135 deep link {kind:'mac-dialog', machine, id}
  };
}

// -> [{ token, ok, gone, error, message }] in token order (message = Expo's per-ticket text, token-free). Never throws: a failed batch marks its tokens not ok.
async function sendExpo(tokens, payload, { fetchImpl = globalThis.fetch, timeoutMs = EXPO_TIMEOUT_MS, batch = EXPO_BATCH, now = Date.now } = {}) {
  const results = [];
  for (const group of chunk(tokens, batch)) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const r = await fetchImpl(EXPO_PUSH_URL, {
        method: 'POST',
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        body: JSON.stringify(group.map((t) => messageFor(t, payload))),
        signal: ctrl.signal,
      });
      const d = await r.json().catch(() => null);
      const tickets = d && Array.isArray(d.data) ? d.data : null;
      if (!r.ok || !tickets) {
        const msg = cleanMessage(d && Array.isArray(d.errors) && d.errors[0] ? d.errors[0].message : null);
        for (const token of group) results.push(row(token, false, false, `http_${r.status}`, msg));
        continue;
      }
      group.forEach((token, i) => {
        const t = tickets[i] || {};
        const err = t.details && t.details.error;
        const ok = t.status === 'ok';
        results.push(row(token, ok, err === 'DeviceNotRegistered', ok ? null : (err || 'error'), ok ? null : cleanMessage(t.message)));
      });
    } catch (e) {
      for (const token of group) results.push(row(token, false, false, (e && e.name === 'AbortError') ? 'timeout' : 'network', null));
    } finally {
      clearTimeout(timer);
    }
  }
  if (results.length) newest = summarize(results, now());
  return results;
}

module.exports = { sendExpo, validToken, messageFor, lastBatch, cleanMessage, CREDENTIAL_ERRORS, EXPO_PUSH_URL, EXPO_BATCH, EXPO_TIMEOUT_MS, EXPO_MAX_TOKENS };
