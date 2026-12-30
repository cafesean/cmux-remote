'use strict';
// One home for the Bridge's tunable numbers, switches and user-facing fallback text.
// Read once at start. A missing value is logged once via get(); callers never inline a constant.
// The `choice` group stays mutable on purpose: tests (and sessions/choice.js LIMITS) share this object.
const LIMITS = Object.freeze({
  machineLabel: Object.freeze({
    scutilTimeoutMs: 3000,        // scutil --get ComputerName gives up after this
  }),
  listBuild: Object.freeze({
    choicePeek: true,             // k254c: a waiting row's live menu comes from the last completed screen read
    coldAnswerMs: 4000,           // HMX21-04: a GET with no good list yet waits this long for the build, then answers warming: true
    // HMX24-07 single-flight: one list build at a time; every GET (and the loop) shares the one in flight
    // (sessions/routes.js rebuildList), and a GET within freshMs of the last build answers that result
    // without starting a build. Was routes.js LIMITS.listSnapshotMs (D272), same value.
    // HMX216 (was 2000): the mini rebuilt every ~3.5 s while any client was live, ~20 tmux spawns per pane
    // mix, 540-740 tmux spawns/min. The list only changes on events (hook append, rename, new/closed
    // surface), which rebuild at once through invalidateList; this is the catch-up for changes no event reports.
    freshMs: 10000,
    // HMX24-07: per-transcript parse results (status tail, context usage) kept across builds, keyed by
    // path + mtime + size (sessions/rowcache.js). One tail entry per claude pane plus one usage entry per transcript; LRU past this,
    // and entries of transcripts no pane joined in the last build are dropped. 0 = off.
    rowCacheMax: 256,
  }),
  // HMX216: periodic spawners (tmux, ps, cmux). One shared read per kind per window for every consumer.
  poll: Object.freeze({
    // One ps + tmux snapshot (procs.snapshot) shared by the list build, describe, findTab and every stream
    // tick for this long (was routes.js procSnapshotTtlMs 2000). A write that adds or removes a tab drops it
    // at once (invalidateList), so only changes made outside the Bridge wait up to this long.
    procSnapshotTtlMs: 10000,
    // GET /cmux/layout-stream: tick while the geometry is moving, and once it sat still for layoutIdleTicks
    // ticks. Splits made on the Mac are rare events; the idle tick was 2500 ms (24 cmux reads/min per stream).
    // No client for listIdleStopMs: the sessions list is still rebuilt this often so a new client gets a
    // recent list at once (a GET answers it and starts a rebuild behind it). Was 15000 = ~24 spawns/min
    // with nobody connected; a hook event still marks the list due.
    listIdleRefreshMs: 60000,
    layoutActiveMs: 700,
    layoutIdleMs: 10000,
    layoutIdleTicks: 4,
    // HMX216 r2: `ps -o lstart= -p <pid>` per claude pid (sessions/procs.js defaultProcStartMs). A pid's start time
    // never changes while it lives, so the 30 s cache re-ran ps for every claude pane twice a minute (70/min on a
    // 35-pane fake). A reused pid within this window would keep the old start time; 10 min keeps that window small.
    procStartCacheMs: 600000,
    // Each tmux session's CMUX_SURFACE_ID is cached per (socket, name, session_created) and re-read only for a new
    // or recreated session, or once this window has passed (sessions/procs.js tmuxSurfaceIds). The batch read was
    // reaching no session on the mini, so every 10 s snapshot ran one show-environment per session (~180/min on 35
    // sessions). A surface id changed by hand outside the Bridge (a pane moved to another surface) shows within this window.
    tmuxSurfaceIdRefreshMs: 60000,
  }),
  // HMX-216 BR-PAIRCLI: bin/cmux-remote-pair.js. Row in _context/LIMITS.md.
  pair: Object.freeze({
    helloTimeoutMs: 3000, // loopback GET /api/pair/hello slower than this = no Bridge answer; the CLI falls back to the env-file port
  }),
  // p57 H1: the health list (lib/health.js). Rows in _context/LIMITS.md.
  health: Object.freeze({
    runEveryMs: 300000,           // checks re-run this often after the boot run (cmux ping + a settings.json read; version per its own TTL)
    cmuxProbeTimeoutMs: 5000,     // `cmux ping` slower than this = cmux not reachable
    relayTimeoutMs: 10000,        // server.js GET /api/health waits this long for the daemon's /cmux/health
    tunnelTimeoutMs: 5000,        // p57 H4: GET https://<tunnel host>/healthz slower than this = Remote access not reachable
    tunnelMetricsTimeoutMs: 2000, // NY-HLTH: cloudflared's loopback /metrics slower than this = unknown (healthz decides)
    tunnelFixCooldownMs: 600000,  // p57 H4: health fix('tunnel') restarts the Bridge's tunnel agent at most once per this window
    fixTimeoutMs: 20000,          // p57 H2: server.js POST /api/health/fix waits this long (install + a fresh check pass)
    reconcileCooldownMs: 600000,  // p57 H8: health single-copy runs the core's --reconcile at most once per this window
    symptomDebounceMs: 120000,    // p57 H3: a list build with every Claude row terminal (or idle) runs the list at most once per this window
  }),
  // p57 RD1: the Tailscale entry in a paired device's record (lib/tailscale-reach.js). Rows in _context/LIMITS.md.
  direct: Object.freeze({
    tailscaleExecTimeoutMs: 2000, // `tailscale status --json` slower than this = no entry (killed, SIGKILL)
    tailscaleOutMax: 1048576,     // bytes of status output read; more = no entry
    tailscaleCacheMs: 60000,      // a status result is reused this long; a stale read starts one refresh (single-flight)
    tailscaleErrorRetryMs: 5000,  // after a failed read (timeout, exec error, bad JSON) the next route read retries after this, not tailscaleCacheMs
  }),
  // p57 RD1 / f1b-L1, f1b-L2: direct listener cert (lib/lan-cert.js) and its tickets (lib/lan-ticket.js,
  // lib/lan-routes.js). Rows in _context/LIMITS.md.
  lanDirect: Object.freeze({
    certValidDays: 825,           // self-signed cert lifetime; an expired cert is re-issued from the SAME key (pin unchanged)
    ticketTtlMs: 15000,           // a ticket not redeemed within this is gone (single use either way)
    ticketsPerDevice: 4,          // unspent tickets one device key may hold; over -> 429
    ticketsTotal: 32,             // unspent tickets across all devices; over -> 429
    maxEndpoints: 4,              // endpoints in one mint reply
    eventBodyMax: 256,            // bytes of a POST /api/cmux/screen/lan-event body; more -> 413
    // f1b-L3 door (lib/lan-door.js)
    doorDeadlineMs: 3000,         // TCP accept -> TLS + first head + redeem done, else the socket is dropped
    doorPreUpgradeMax: 16,        // connections not yet admitted, all peers; over -> dropped at accept, before TLS
    doorPerPeerMax: 2,            // the same, per peer IP
    doorHeadMax: 16384,           // bytes of the first request head; more -> 431
  }),
  // p54 V-4: the read-only Assistant session (lib/assistant.js, assistant/hmx-assist.js). Rows in _context/LIMITS.md.
  assistant: Object.freeze({
    readyMs: 45000,               // assistantReadyMs: start waits this long for the init probe + hmx-assist ready handshake, else 504 assistant_not_ready
    heartbeatMs: 15000,           // assistantHeartbeatMs: hmx-assist heartbeats this often; no heartbeat for 2x = not ready (closed, key revoked)
    keyTtlMs: 300000,             // assistantKeyTtlMs: read key lifetime; renewed only by a current-epoch heartbeat, so an orphaned key dies by itself
    threadPageSize: 20,           // assistantThreadPageSize: messages per hmx-assist thread page; older messages stay reachable with before=<cursor>
    apiTimeoutMs: 10000,          // assistantApiTimeoutMs: one hmx-assist read settles by then (Bun: a unix read can otherwise stay pending forever)
  }),
  // HMXL-004 (p49 A2.4): GET /cmux/sessions-stream pushes the list snapshot when it changes, so clients stop
  // polling GET /cmux/sessions. Each stream also counts against the thread-stream cap (sessions/routes.js maxStreams 32).
  listStream: Object.freeze({
    // One stream per app process per Mac (the app shares it across windows). Two Macs, a phone and an iPad
    // are 4 apps; doubled so a reconnect fits while the old stream waits for its gone check (goneCheckMs).
    // The next one gets 429 too_many_list_streams and that client keeps its 5 s poll.
    max: 8,
    // A client that left is noticed this fast even when the runtime never emits 'close' (Bun, see
    // lib/front-door.js watchGone); same period as front-door GONE_POLL_MS.
    goneCheckMs: 1000,
  }),
  sessionsProxy: Object.freeze({
    listStaleRaceMs: 4000,        // HMX21-04: with a last good list, a live list read slower than this answers that list (stale) and finishes behind it
  }),
  pairing: Object.freeze({
    devicesRetryMs: 5000,         // HMX21-03: an unreadable devices.json is re-read at most this often on the auth path
    unreadableSuffix: '.unreadable-', // HMX21-03: an unreadable state file is copied aside once to <file><suffix><ms>
    serverIdReadAttempts: 3,      // HMX21-03: reads of server-id before an error is reported (never re-minted)
    followTokenBytes: 32,         // P48-S09: random bytes in the per-Mac follow token (base64url); the hub stores sha256 hex
    // P48-S01 POST /api/pair/prove (unauthenticated challenge-response). Every request counts, answered or not.
    // Source = the peer address, or cf-connecting-ip when the peer is loopback (the tunnel). A spoofed
    // header from a LAN peer is ignored, and the global cap bounds a caller that rotates sources anyway.
    proveSourceMax: 10,           // requests per source per proveWindowMs; more -> 429 rate_limited
    proveGlobalMax: 120,          // requests from all sources per proveWindowMs; more -> 429 rate_limited
    proveWindowMs: 60000,         // sliding window for both counts
    proveSourcesTracked: 1024,    // distinct sources remembered; past this the oldest are dropped
    proveBodyMax: 1024,           // bytes; a larger body is cut off unanswered
    proveNonceMinBytes: 16,       // decoded nonce length range (base64url, canonical)
    proveNonceMaxBytes: 64,
  }),
  // p63 AM-3 POST /api/pair/grant (lib/pair-grant.js): the hub's pair-grant JWKS and the grant's clock checks.
  pairGrant: Object.freeze({
    jwksCacheMs: 300000,          // hub JWKS kept this long before a refetch: the hub's own JWKS cache (realtime JWKS 300 s row); a rotated key is picked up by jwksMinRefetchMs below
    jwksMinRefetchMs: 30000,      // an unknown kid refetches the JWKS at most this often (an unauthenticated route cannot hammer the hub)
    jwksFetchTimeoutMs: 5000,     // one JWKS fetch gives up after this; a cached set keeps serving
    clockSkewSec: 30,             // grant exp leeway for a Mac clock behind the hub's; jti rows are kept until exp + this
  }),
  // RD-2 fit to this device (HMX-216 p57 § 6.3.1). The helper sizes the virtual display from these.
  screenFit: Object.freeze({
    fitMinShortEdgePt: 768,       // phone points leave no room for the menu bar
    fitMaxLongEdgePt: 3072,       // encoder cap
    fitRefreshHz: 60,             // matches maxFps
    fitRestoreTimeoutMs: 3000,    // watchdog gives up and logs rd2-restore-failed
  }),
  screenInput: Object.freeze({
    // HMX25-04: Remote Desktop input evidence. One `screen-input: refused` / `held_stuck` line per reason per viewer
    // (viewer = request gen, or 'jpeg' for the JPEG routes) at most this often.
    refusalLogEveryMs: 5000,
    // HMX25-04: a press still in the Bridge's held set this long after its up was forwarded logs `held_stuck`.
    heldStuckMs: 2000,
    // HMX k295: positive input evidence. At most one `screen-input: ok kind=... n=... seq=...` line per this long
    // (the items forwarded to the screen helper since the last line: kinds and counts, never coordinates or key text).
    okLogEveryMs: 1000,
  }),
  screenRate: Object.freeze({
    // Remote Desktop size hysteresis (lib/screen-rate.js). After a congested resolution step down the controller
    // holds the smaller size this long before a clean window may step it back up. Without it a link at the bitrate
    // floor flipped the size every ~3.9 s (clean up, congested down) and input sent during each flip was refused.
    // LIMITS.md row: congestedResHoldMs.
    congestedResHoldMs: 15000,
  }),
  screenUdp: Object.freeze({
    // p57 RD-3: video over UDP with FEC on the direct path (lib/screen-fec.js). Datagram layout and the
    // Reed-Solomon code are in that file's header; the app's decoder must match it byte for byte.
    shardBytes: 1152,             // video bytes per datagram; 16 header + 1152 + AEAD 28 = 1196 <= 1200 (Tailscale MTU 1280)
    groupData: 10,                // k: data shards per FEC group
    groupParity: 2,               // m: parity shards per group (any m of k+m lost in a group recover; 20% overhead)
    groupParityKey: 3,            // m for keyframes (a lost keyframe costs a full IDR resend)
    maxGroupData: 64,             // receiver refuses k above this
    maxGroupParity: 16,           // receiver refuses m above this
    maxFrameBytes: 4 * 1024 * 1024, // = helper MAX_PACKET; larger frameLen -> datagram dropped
    frameTimeoutMs: 250,          // an incomplete frame older than this is lost (caller acks it + asks a keyframe)
    maxFramesInFlight: 8,         // frames held for reassembly / ordering; older ones are declared lost
    // The lane (lib/screen-udp.js): sealing, hello, fallback. p57 spec 6.4.1 LIMITS table.
    udpHelloMs: 1500,             // no bound + up lane this long after the offer -> stay on the WS (no visible wait)
    // Loss after FEC / lost streak thresholds live in the app (RSUdpLossWindow): the app sends {t:'udp', state:'down'}.
    udpRetryMs: 60000,            // after a lane went down, re-offer once this long has passed
    replayWindow: 1024,           // AEAD replay window, counters per direction
  }),
  heapSnapshot: Object.freeze({
    // HMX28-02: SIGUSR2 writes one heap snapshot (heap-<time>.heapsnapshot) into the Bridge logs dir. With this many
    // heap files already there the signal is refused (`heap-snapshot skipped reason=limit`): no disk fill. Delete
    // the old files to take more. Guard name: HEAP_SNAPSHOT_MAX_FILES (lib/heap-snapshot.js).
    maxFiles: 2,
  }),
  memAttribution: Object.freeze({
    // HMX-205: the daemon logs one `mem rss=... spawns=... routes=... outbound=...` line this often
    // (lib/mem-attribution.js). Diagnostic cadence, HMX-205. Guard name: MEM_ATTRIBUTION_EVERY_MS.
    everyMs: 60000,
    // HMX-205: distinct spawn / route keys kept per line; past this they count under `other` (bounded memory).
    // Guard name: MEM_ATTRIBUTION_MAX_KEYS.
    maxKeys: 64,
    // diagnostic: a request older than this is listed in the mem line, HMX-205. Guard name: MEM_ATTRIBUTION_INFLIGHT_OLD_MS.
    inflightOldMs: 30000,
    // HMX216 r3: the mem line's spawnsBy field lists this many spawn sites (cmd@file:line), highest count first.
    // Guard name: MEM_ATTRIBUTION_SPAWNS_BY_TOP.
    spawnsByTop: 8,
  }),
  // HMXL-009 release gate (scripts/mini-sampler.js): a release fails the Mini before/after check when the idle
  // window of bridge.log exceeds these. Reads the log only; nothing in the Bridge uses them at runtime.
  releaseGate: Object.freeze({
    // p49 spec sec 6 A2 target: idle <= 1 list build per 15 s = 4 per minute. Guard name: RELEASE_GATE_LIST_BUILDS_PER_MIN.
    listBuildsPerMin: 4,
    // Mini baseline 2026-12-09 showed ~450 child spawns/min with polling clients; this is the post-fix ceiling
    // (a lead may tighten it). Guard name: RELEASE_GATE_SPAWNS_PER_MIN.
    spawnsPerMin: 120,
    // p49 spec sec 6 D23: the first 2 minutes of a run are warm-up and are excluded. Guard name: RELEASE_GATE_WARMUP_MIN.
    warmupMin: 2,
    // p49 spec sec 6: bounded 30 min run. Guard name: RELEASE_GATE_DEFAULT_MINUTES.
    defaultMinutes: 30,
  }),
  // HMX28-03 (lib/held-requests.js): a daemon request with no answer started after this long gets 504 deadline;
  // a non-stream body started and never ended is destroyed. Above the longest server.js relay timeout
  // (askFormRelayTimeoutMs 90000), so no request a relay still waits on is cut. Streams are exempt (they end
  // when their client leaves). Guard name: HELD_REQUEST_MAX_MS.
  heldRequests: Object.freeze({
    maxMs: 120000,
  }),
  // p58 U5 (specs §§ 13.4, 13.18-I): sealed-transit challenges. lib/unlock.js issues them on the Bridge clock and
  // relays the iPad's envelope opaque; the Swift helper opens it. Guard names: UNLOCK_ENVELOPE_EXPIRY_MS etc.
  // p64 (specs §§ 2.3-2.6, Part 3): fill the saved Mac password into the Mac's own password prompt (pane or system box).
  // Own counter, same shape as unlock (§ 2.6). rateMax/rateWindowMs are the RECOMMENDED values, open for the owner or the lead.
  fill: Object.freeze({
    rateWindowMs: 300000,         // sliding window for fills that reach OpenDirectory, per Mac
    rateMax: 10,                  // fills per window (admin prompts come several times a day; unlock keeps 3); OPEN value
    lockoutBackoffMs: 300000,     // Bridge cap after `restricted`
    rejectStrikes: 2,             // confirmed `rejected` for one credential version that remove the saved password
    helperResultMs: 30000,        // the one-shot helper (hm-screen-stream --pane-fill) must answer by then, else `unknown`
    helperFrameMaxBytes: 4096,    // the one stdin frame; the helper refuses larger
    resultWaitMs: 4000,           // helper: after the one Return, wait this long for the prompt line to leave
    pollMs: 100,                  // helper: prompt re-read cadence while it waits
    checkMs: 3000,                // each pane read (capture-pane, pane_tty, debug.terminals, helper --cmux-leaders, stty, ps) gives up after this
    // A plain cmux pane's session leader starts a fixed short time after cmux creates the surface (measured 2026-12-31 on
    // 34 panes: spread 17 ms; panes of one restore burst 300+ ms apart). lib/pane-fill.js matchCmuxLeader.
    cmuxSpawnTolMs: 100,          // the leader starts within this of the surface's expected start
    cmuxSpawnGapMs: 250,          // and no other leader or surface is this close: else no offer
    readMaxBytes: 1048576,        // stdout cap of one pane read (screen, stty, ps -t)    resultsMax: 32,               // final results kept for fill_status (oldest dropped)
    opIdMaxChars: 64,             // an opId or paneId longer than this is bad_request
    paneIdMaxChars: 128,
    // Foreground programs whose prompt is the Mac's own (§ 2.3 point 3). ssh or anything else: no offer, no fill.
    allowPrograms: Object.freeze(['sudo', 'su', 'login']),
    // § 2.8: secure-input owners that are the system's authentication UI (Remote Desktop box). Others: no offer.
    systemAuthOwners: Object.freeze(['SecurityAgent']),
  }),
  unlock: Object.freeze({
    envelopeExpiryMs: 15000,      // challenge life on the Bridge clock; the client stamps nothing
    challengeMax: 16,             // pending challenges; a full store refuses new ones (never evicts)
    nonceBytes: 16,               // raw nonce length (sent base64)
    envelopeMaxB64: 700,          // envelope <= 512 bytes raw; anything longer refused before any use
    messageMaxBytes: 2048,        // whole unlock message; larger refused before parse
    // p58 U6 (specs §§ 13.9a, 13.18-B/F/G): unlock run. Attempts are server-owned, one counter per Mac, persisted.
    rateWindowMs: 300000,         // sliding window for credential submissions per Mac
    rateMax: 3,                   // submissions per window; the 4th is refused with retryAfterMs
    lockoutBackoffMs: 300000,     // Bridge cap after `restricted` (not a claim about the Mac's own policy)
    rejectStrikes: 2,             // confirmed `rejected` for one credential version that remove it
    helperResultMs: 30000,        // the helper must answer an unlock_open by then, else `unknown`
    keyGapMs: 20,                 // pause between posted key events (InputLimits 20 ms)
    settleMs: 1000,               // after the last char, before Return (U1: Return raced typing once)
    resultWaitMs: 4000,           // poll IOConsoleLocked after Return
    reconcileMs: 2000,            // one bounded re-read when still locked
    passwordMinChars: 6,          // N = 1 per-key target check; 6 keeps the whole password from ever leaking
    passwordMaxChars: 64,
    supportedMacOS: [27],         // HMX-216 p58 gate 1 CANDIDATE (runbook § 1.3): macOS 27 only (U1 row u1-results-27, both owner Macs on 27); 15 and 26 off. Not for release lines until gates 3-4 (U11, U12) pass
    watchMs: 500,                 // credential/control/switch re-check while the helper works (cancel on loss)
    // p58 U6c helper seams (Swift UnlockTiming defaults; parity in test/p58-u6-unlock-ascii.test.js).
    clearDeletes: 40,             // delete presses that empty the lock field (before typing; on abort after typing, target still ok); never Return
    wakeMs: 1500,                 // `caffeinate -u` user-activity assertion length; the wake waits at most this long
    rewakeMax: 4,                 // p58-u6f: wakes (wake + field prep + field-ready check) before field_not_ready; U1-ext 26.6.2: first wake/keys can drop secure input, a later wake gets it back
    // p58 U6d setup_verify (specs §§ 13.7a, 13.18-D): a verified setup waits in memory for setup_commit.
    commitWaitMs: 30000,          // no commit by then = nothing enrolled (unlock.commitWaitMs, § 13.7a)
    setupMax: 32,                 // verified setups held at once (oldest dropped)
    consoleUserReadMs: 2000,      // setup: scutil read of State:/Users/ConsoleUser (the setup account) gives up after this
    // p58-U6g: unlock key lifecycle. The Bridge runs `hm-screen-stream --unlock-key <pubPath>` once at its start.
    keyEnsureMs: 10000,           // that one-shot (Keychain read/create + public file write) is killed after this
    publicKeyBytes: 32,           // X25519 public key length; a public record that does not decode to this is not offered
    // HMX-216 (x-hyprmux-desktop-111): hard-codes moved here, values unchanged. Rows in LIMITS.md.
    resultsMax: 32,               // lib/unlock-run.js: final results kept for unlock_status reconcile (oldest dropped past this)
    opIdMaxChars: 64,             // lib/unlock-run.js: an opId or setupTxId longer than this is bad_request
    helperSocketGraceMs: 1000,    // lib/screen-stream.js: helper answer wait = helperResultMs + this (covers the lock wake)
  }),
  // p58-U6h (lib/read-body.js readCapped): an oversize socket POST is read and thrown away, then answered 413; a body
  // still coming past this many bytes is cut (req.destroy). Guard name: DRAIN_MAX. Row in LIMITS.md.
  readBody: Object.freeze({
    drainMaxBytes: 4 * 1024 * 1024,
  }),
  // HMX-216 password pane: what a cmux pane's own process runs (sessions/procs.js nonAgentFront) and the
  // pane-kind change line (sessions/routes.js noteKind). Rows in LIMITS.md.
  paneKind: Object.freeze({
    surfaceRootsMax: 512,         // processes right under the cmux app (login, shell: two per pane) whose env is read for CMUX_SURFACE_ID, per shared snapshot
    kindLogEveryMs: 60000,        // one pane-kind line per pane at most this often; changes in between are counted on the next line
  }),
  // lib/screen-stream.js: helper (hm-screen-stream) restart delays after an exit, one step per consecutive restart,
  // the last one repeats. Guard name: RESTART_BACKOFF_MS. Row in LIMITS.md.
  screenStream: Object.freeze({
    restartBackoffMs: [500, 1000, 2000, 5000, 10000],
  }),
  // Send trace (lib/send-trace.js): one bridge.log `send:` line per /cmux/send. Rows in LIMITS.md.
  sendTrace: Object.freeze({
    checkDelayMs: 400,            // after the first Enter, wait this long before reading the prompt line
    readTimeoutMs: 1500,          // that read gives up after this (inputEmptyAfter=unknown)
    tailRows: 12,                 // bottom screen rows searched for the input prompt line
    probeChars: 24,               // chars of the sent text's first line looked for on the prompt line
    // k115: 2 -> 4. A text + image send to a tmux-attached Claude pane sat unsent through 3 Enters
    // (mini bridge.log enterTries=3 inputEmptyAfter=no); more tries with the back-off below give a slow
    // image conversion up to ~4 s more. Each extra Enter only fires while the text is confirmed in the box.
    enterRetries: 4,              // extra Enters while the sent text is confirmed still on the prompt line
    retryDelayMs: 400,            // wait after extra Enter n is retryDelayMs x n before re-reading (k115 back-off)
    // k115: Claude Code takes a paste in asynchronously (an image path becomes "[Image #N]"); an Enter
    // before the paste shows on the prompt line is swallowed. Poll the prompt line until it shows the
    // paste, at most pasteSeenMaxMs, then Enter anyway (pasteSeen=no in the send: line).
    pasteSeenMaxMs: 2000,         // longest wait for the paste to show on the prompt line
    pasteSeenPollMs: 150,         // prompt-line re-read cadence during that wait
  }),
  choice: {
    choiceScreenTailRows: 40,     // bottom grid rows the menu parser looks at
    choiceScreenTimeoutMs: 1500,  // a screen read slower than this is "no live menu"
    choiceScreenTtlMs: 1500,      // one screen read per surface is shared this long (list + streams)
    // HMX216 r3: the list build's peek re-reads a waiting row's screen only when the row changed (new event or
    // message) or its last read is older than this. Was every build (~210 screen reads/min, 35 waiting rows).
    choicePeekUnchangedMs: 60000,
    choiceCacheMax: 64,           // surfaces whose last read/parse is cached
    choiceOptionsMax: 9,          // buttons per choice
    choiceLabelMax: 200,          // chars per label / question
    choiceReadbackTimeoutMs: 4000, // POST /cmux/choose: wait this long for a frame newer than the arrows
    choiceReadbackPollMs: 150,    // screen re-read cadence while waiting for that frame
    askFormQuestionsMax: 8,       // questions per form offered as buttons
    askFormOtherMax: 500,         // chars of "Other" free text per answer
    askFormLookbackRows: 16,      // grid rows above option 1 searched for the question text
    askFormStepTimeoutMs: 4000,   // per key step: wait for the screen to show the expected state
    askFormRelayTimeoutMs: 90000, // server.js relay timeout for an askForm choose
  },
});

const COPY = Object.freeze({
  defaultMachineLabel: 'My Mac',  // shown when neither CMUX_MACHINE_LABEL, Computer Name nor hostname gives a name
});

const warned = new Set();
function get(section, key) {
  const v = LIMITS[section] && LIMITS[section][key];
  if (v === undefined) {
    const id = `${section}.${key}`;
    if (!warned.has(id)) { warned.add(id); console.warn(`config-missing ${id}`); }
  }
  return v;
}

module.exports = { LIMITS, COPY, get };
