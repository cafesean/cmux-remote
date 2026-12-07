# cmux-remote

View and drive your local [cmux](https://github.com/manaflow-ai/cmux) terminal and browser tabs from any
browser or phone. A live, colored mirror of your agent sessions — you can read them, type into them,
press keys, drive cmux's browser surfaces, and open or close tabs and workspaces from across the room or
across the world. Installable as an iOS Home-Screen app that launches instantly.

Self-hostable, multi-machine, **zero dependencies** (plain Node, no `npm install`). Nothing about your
machines, secrets, or tunnels is ever committed — the repo ships only placeholders.

---

## What it does

- **Live terminal mirror.** Renders cmux's real render-grid (via `terminal.replay`) in the browser with
  true colors, text attributes, cursor, and scrollback — not a plain-text screen scrape. Falls back to
  `read-screen` text when a grid replay is briefly unavailable. Updates arrive as an **SSE push
  stream**: the bridge watches each viewed tab (fast while it's changing, backed off when idle) and
  pushes a frame only when the grid's hash moves; if the stream can't establish, the client falls back
  to self-scheduling conditional polls where an unchanged tab answers `{same:1}` (~10 bytes).
- **Instant loads.** Grids are cached per tab in memory *and* localStorage — reopening a tab, or the
  whole app, paints the last-seen terminal immediately (before any network) and the live stream catches
  up. A service worker caches the app shell, and `/api/cmux/bootstrap` collapses startup into a single
  round trip, so a cold open over a tunnel is one RTT, not five.
- **Browser-surface mirror.** cmux browser tabs (WKWebView) get a tap-, type-, and scroll-able
  screenshot mirror: frames stream over SSE (downscaled + JPEG-recompressed with macOS's built-in
  `sips`), taps become real synthetic clicks, typing is local-echo with debounced sync, and link taps /
  the URL bar drive real cmux `goto` navigation.
- **Full workspace → tab tree.** Enumerates cmux's whole `Window > Workspace > Pane > Surface`
  hierarchy, exposing both the pane grouping and a flat tab list, so a workspace with several tabs
  offers **all** of them, each with its live status (`Running`, etc.).
- **Multi-pane mirror — the layout follows cmux.** A split workspace is mirrored *as a split*: every
  pane streams at once, positioned exactly as it sits on the Mac, with a focus outline on the one your
  keyboard is driving. **Dividers are draggable**, and a drag resizes the real cmux split — as does a
  new pane created from the ⊞ menu (left/right/up/down). It works the other way too: a split made or
  dragged on the Mac appears on the phone within a tick, pushed over SSE. Tap a pane to focus it and
  the desktop follows. The split view is the default whenever the **viewport** can hold it, including
  for a workspace that has only one pane — a new workspace has exactly one, and it should not be
  wearing the phone layout on a desktop. On a narrow screen
  (or with **Split view: Off**) the mirror collapses to one pane at a time — the phone behaviour —
  and the tab strip switches between them.
- **2000 rows of scrollback per pane.** `terminal.replay` is capped at **240** scrollback rows by cmux
  and takes no parameter to raise it, so a pane used to attach showing roughly one screen of history.
  The rows above that window are fetched once per pane from `read-screen --scrollback` and painted as
  plain (unstyled — cmux has no styles for them) rows on top of the live grid, joined to it by content
  rather than by counting rows, so nothing is duplicated or swallowed at the seam. The join tolerates
  row formatting that differs between cmux builds (whitespace, wide-char spacers, a re-wrapped
  successor row); if it still cannot find the seam it splices by row count and says so (`approx`)
  rather than dropping the history. The 240 is never assumed either — each bridge learns its cmux's
  replay cap from what it measures. A pane whose first history request was skipped or failed keeps
  retrying (throttled, backing off) until it gets an answer. A **full-screen TUI**
  is the one case with no history to show: cmux defines an alternate screen as having zero scrollback,
  and what `read-screen` reports there belongs to the primary buffer behind the TUI.
- **Workspaces can be named.** cmux labels an unnamed workspace after whatever tab is in front of it,
  so several read the same thing. **✎** on any row of the workspace list renames it (an emptied box
  clears the name and hands the label back to that derived default).
- **The chrome lives on the panes, like cmux.** Each pane header carries its own **⊞** (split
  ←↑↓→ from *this* pane, new terminal/browser tab in it, even out the splits, close it) and its own
  **×** that kills the whole pane, tabs and all. The toolbar is down to the workspace chip, 📁 Files,
  ⚙ and ⟳ — no global split or new-tab buttons, and no tab strip: in split view every pane is its
  own switcher. The strip comes back **only in the one-pane view** — a viewport too narrow to split, or
  `Split view: Off` — where it *is* the switcher and carries the `+` / `+🌐` buttons.
- **Arranging is dragging, not a menu.** Grab a pane by its title bar and drop it where you want it:
  on another pane's **edge** to sit beside it, or on its **middle** to join it as a tab. A tab chip
  drags the same way, which is how one tab gets a pane of its own. The drop zone drawn under your
  finger is the box the pane will actually fill. Each drop is one `drop-surface` call, and the
  desktop rearranges with it. (The drag listeners live on `window`, not on the header element — a
  header band is ~22px tall and a mouse leaves it long before the 8px arm threshold, so binding them
  to the element makes the drag impossible to start with a mouse while still passing a touch test.)
- **Drop a file in and the agent can read it.** Dragging an image into a terminal on the Mac hands
  the agent a *path*; from a phone there is no path, so cmux-remote uploads the file to the Mac
  (`~/Downloads/cmux-remote/<date>/`, `UPLOAD_DIR`) and types the absolute path — quoted — into the
  composer, targeting whichever pane you dropped on. Same for a **pasted** screenshot and for the
  **📎** button (photo library / Files on iOS, where there is no drag) and the **📋** button, which
  READS the clipboard on a tap — iOS has no ⌘V and its paste menu fires no paste event at a plain
  page. A clipboard image has no filename, so it is stamped `pasted-YYYYMMDD-HHMMSS.ext` instead of
  piling up as image.png, image-1.png; images that arrive only through `DataTransfer.items` (Firefox,
  some Safari builds) are picked up too, and a paste carrying no files is left alone so typing still
  works. Names are reduced to a
  basename with control characters and shell syntax stripped, files are never overwritten, and the
  size cap (`UPLOAD_MAX_BYTES`, 512 MB) is enforced twice — at the server before the tunnel and at the
  bridge. See the warning in `.env.example`: this directory is writable by anyone holding
  `SERVER_TOKEN`.
- **A pane opens at the top.** The source terminal is far taller than a mirrored pane, so landing at
  the tail shows trailing blank rows with the prompt scrolled off. A pane that has just appeared —
  new, dropped, or switched to another surface — pins to the top of the grid across the first
  repaints, and releases the moment you scroll off it (the ⇩ chip jumps to the tail).
- **Real input.** Two modes: **Compose** (batched line, autocorrect on, Send to submit) and **Live**
  (every keystroke forwarded raw). Plus a touch key-bar with a d-pad — `enter`, `escape`, arrows
  (hold-to-repeat), `tab`, `ctrl+c/d/l/r`, `backspace`, `space`, page up/down, home/end.
- **Tab + workspace lifecycle.** Open a new terminal or browser tab in a workspace, spin up a whole new
  workspace (optional `cwd` + startup `command`), close a tab, or close a whole workspace — all from
  the UI.
- **Filesystem browse.** A third tab type beside terminals and browser surfaces: walk the machine's
  directories from your phone and read files in place — markdown rendered (GFM tables included, with
  a Raw toggle), code syntax-highlighted, images inline, binaries and device files stubbed. Listings
  are paged and cached, so a `node_modules` with tens of thousands of entries scrolls instead of
  hanging, and a directory you have visited paints before the network answers. **Read-only** — there
  is no write endpoint — and scoped to `FS_ROOTS`, which defaults to just the directories cmux
  currently has open.
- **Download any file.** The ⤓ button in the viewer pulls the **whole original** onto your device —
  a zip, a video, a PDF, the untouched HEIC rather than the downscaled preview. It streams (a
  multi-gigabyte file never lands in anyone's memory) and honours byte ranges, so an interrupted
  download resumes instead of starting over.
- **Phone-first UI.** The font auto-fits the source terminal's column count to your screen width (the
  pty is never resized — your desktop layout is untouched), with A+/A− zoom on top; installable as a
  standalone iOS Home-Screen app.
- **Multi-machine.** Register several Macs; switch between them in the UI. Each Mac runs its own bridge;
  the browser only ever sees machine **labels** — every URL, secret, and tunnel token stays server-side.
- **Attention sidebar.** A left panel lists every registered machine, its workspaces in cmux order, and
  under each the tabs that are **waiting** (`Needs input`), **done** (finished while you were not
  looking) or **running** — with counts on the workspace, the machine and the header chip. Full, rail
  (44px) or hidden; a drawer on a phone. Tap a row to land on the tab that needs you, even on another
  Mac. Fed by one `GET /api/cmux/fleet` poll every 5 s.
- **Bring your own reachability.** LAN IP, a Cloudflare tunnel, Tailscale, ngrok — anything that can
  forward a port. None of it lives in the repo.

### What it is not

- **Not a cmux fork.** It drives cmux through its own CLI/socket. A same-user process inherits cmux's
  socket, so there's no separate cmux password.
- **Not a hosted product.** No accounts, no cloud relay. You run the two pieces yourself.

---

## How it works

Two small Node processes and two independent trust layers:

```
 browser / phone ──► server ──────────────► bridge ──────► cmux
   (labels only)     (UI + /api/cmux/*,     (per-Mac,       (drives the
                      holds the registry,    :8799)          real tabs)
                      secrets stay here)
        └── SERVER_TOKEN ──┘   └── BRIDGE_SECRET ══ CMUX_MACHINE_SECRET ──┘
              layer 1                       layer 2
```

- **bridge** (`bridge.js`) runs on **each Mac where cmux is installed**. It shells out to the cmux CLI
  (`tree`, `list-status`, `read-screen`, `rpc terminal.replay`, `send`, `send-key`, `new-surface`,
  `new-workspace`, `close-surface`, `close-workspace`, and the `browser` subcommands) and exposes them
  under `/cmux/*` on `:8799`, including the SSE watch streams for terminal grids and browser frames.
  Requests are gated by a shared secret; surface/workspace ids are regex-validated, keys are
  allow-listed, and text is sent via argv (never a shell), so there's no command injection.
- **server** (`server.js`) hosts the web UI and proxies `/api/cmux/*` to the right bridge on `:8080`
  (including pass-through SSE relays). It owns the **machine registry** and injects each bridge's
  secret (and optional Cloudflare Access token) server-side. The client never receives a URL or secret.
  Static assets are served with ETags and a short max-age so revalidation is cheap through a tunnel.

**Why address by *surface*, not workspace (the v2 design):** a cmux workspace ref only ever resolves to
its *focused* surface, which hid sibling tabs and made keys like the up-arrow land on the wrong terminal.
Every read and write here is addressed by a specific surface — by its stable UUID for grid replay (a
`surface:N` ref doesn't resolve from a detached background process), which is what makes multi-tab
mirroring and arrow keys behave correctly.

**How the split layout is mirrored (the v3 design):** cmux exposes no split *tree* over its socket — no
directions, no divider list — so the mirror doesn't try to model one. `rpc pane.list` gives each pane's
desktop pixel frame; `panelayout.js` turns those into fractions of the panes' **bounding box** and
derives the dividers geometrically (two panes whose facing edges touch and whose spans overlap share
one). Absolutely-positioned percentage boxes then reproduce *any* split tree, nesting included. Three
cmux behaviours are load-bearing here, each verified against 0.64.20 rather than assumed:

- `pane.list`'s `container_frame` is the whole window content box — it includes the sidebar, so the
  leftmost pane starts at x≈240 and normalising against it squashes the mirror. The pane bbox is the
  correct reference.
- The rpc methods take **UUIDs as `<thing>_id`**. A `workspace` *ref* parameter is accepted and then
  silently ignored, answering for whatever workspace is currently selected.
- `pane.resize` takes a direction plus an amount in **desktop pixels**, and only ever pushes a border
  *outward*: asking a pane to move a border it doesn't touch fails with `invalid_state`. So dragging a
  divider one way resizes the pane before it, and the other way resizes the pane after it — which is
  why `/api/cmux/resize-pane` wants both. It then closes the loop against `pane.list` rather than
  trusting the estimate.
- A workspace cmux has **never displayed** reports every frame as 0×0. That layout is flagged
  `estimated` and mirrored as equal tiles with no drag handles, instead of a blank screen.

**How dragging a pane somewhere else works:** cmux has no `move-pane` — panes are not movable objects,
only surfaces are — so rearranging is expressed entirely through the dragged surface:

| drop | cmux calls |
|---|---|
| middle of a pane | `move-surface --surface S --pane TARGET` |
| edge of a pane | `move-surface` into the target, then `drag-surface-to-split --surface S <edge>` |

Moving the last surface out of a pane **collapses that pane**, which is exactly what dragging a
single-tab pane elsewhere should look like. `split-off` is deliberately *not* used for this: it
refuses with `invalid_state: splitting off would leave the source pane empty`, and in a normal
one-tab-per-pane workspace that is every pane — which is why the old "move this tab out" buttons in
the ⊞ menu could only ever error, and why they are gone.

---

## Requirements

- **Node 18+** (uses global `fetch`; no dependencies to install).
- **cmux 0.64.19 or newer** installed on each machine you want to mirror. The bridge defaults to the
  macOS app's CLI at `/Applications/cmux.app/Contents/Resources/bin/cmux` — override with `CMUX_BIN`
  if yours lives elsewhere.
  - 0.64.19 is the earliest build the cmux behaviours this code relies on were measured against
    (`terminal.replay`'s `render_grid` with `scrollback_spans` and `active_screen`, `read-screen
    --scrollback --lines N`, UUID-addressed rpc params); later notes in the code name 0.64.20, 0.64.22
    and 0.64.25. The floor lives in `lib/cmux-version.js` (`MIN_CMUX_VERSION`).
  - The bridge runs `cmux --version` at boot (and every 10 minutes after, since cmux updates itself),
    logs `cmux: <version> (>= 0.64.19)` — or a `WARNING` line when it is older or unreadable — and
    reports `{version, min, supported}` as `capabilities.cmux` in `/cmux/tree`. The page then shows
    `live · cmux X < 0.64.19 (update cmux)` in its status line. An older cmux is **not refused**: most
    things work (the bridge already retries flags older CLIs reject), but it is unverified.
- **macOS** for the browser-surface mirror (frames are recompressed with the built-in `/usr/bin/sips`;
  terminal mirroring itself has no macOS-specific dependency).

---

## Quickstart — one Mac

The bridge and server can run side by side on the same machine.

```bash
S=$(openssl rand -hex 16)     # the bridge's password
T=$(openssl rand -hex 16)     # the UI login token

# terminal 1 — the bridge (drives cmux, listens on :8799):
BRIDGE_SECRET=$S node bridge.js

# terminal 2 — the server (UI + proxy on :8080):
SERVER_TOKEN=$T \
CMUX_MACHINE_URL=http://localhost:8799 \
CMUX_MACHINE_SECRET=$S \
node server.js
```

Open <http://localhost:8080>, enter `T`, and pick a tab. `S` appears twice on purpose: once to set the
bridge's password, once to tell the server what that password is (trust layer 2).

Prefer a file to inline env vars? `cp .env.example .env`, fill it in, then just `node bridge.js` /
`node server.js`. `.env` is gitignored, so none of your values are ever committed.

## From your phone

Point any tunnel at the **server** port (`:8080`) and open the resulting URL on your phone:

```bash
cloudflared tunnel --url http://localhost:8080   # free, no account → an https URL that works on cellular
```

Or use the Mac's LAN IP (if your Wi-Fi allows device-to-device), or Tailscale. Because a token gates the
UI, the tunnel is safe to hand out — but keep `SERVER_TOKEN` set whenever the server is reachable beyond a
trusted LAN.

**iOS Home-Screen app:** open the URL in Safari → Share → **Add to Home Screen**. It installs as a
standalone full-screen app with its own icon; the service worker caches the shell and the last-seen
grids persist locally, so relaunches paint in tens of milliseconds even before the network answers.
(Standalone mode has its own storage — it asks for the access token once on first open.)

---

## Configuration

A `.env` in the working directory is auto-loaded by both processes.

### The four settings you actually need

| Variable | Set on | What it's for | How to set |
|---|---|---|---|
| `BRIDGE_SECRET` | bridge (each Mac) | password the server presents to reach this bridge | `openssl rand -hex 16` |
| `CMUX_MACHINE_SECRET` | server | **must equal that bridge's `BRIDGE_SECRET`** | copy the same value |
| `CMUX_MACHINE_URL` | server | how the server reaches the bridge | `http://localhost:8799` on the same Mac; for another Mac `http://<mac-ip>:8799` **with `BRIDGE_HOST=0.0.0.0` set on that bridge**, or a tunnel URL |
| `SERVER_TOKEN` | server | password to open the web UI | `openssl rand -hex 16` |

If `SERVER_TOKEN` or `BRIDGE_SECRET` is left empty, that layer is **open** — only acceptable on a fully
trusted LAN. Both processes print a warning at startup when a secret is missing.

### Other environment variables

| Variable | Default | Notes |
|---|---|---|
| `PORT` | `8080` | server UI/proxy port |
| `HOST` / `SERVER_HOST` | `127.0.0.1` | server bind address |
| `BRIDGE_PORT` | `8799` | bridge port |
| `BRIDGE_HOST` | `127.0.0.1` | bridge bind address |
| `BRIDGE_SOCKET` | unset | absolute path of a UNIX socket for the bridge to listen on **instead of** `BRIDGE_PORT` (no TCP port is opened) — see [Listening on UNIX sockets](#listening-on-unix-sockets-shared-macs) |
| `SERVER_SOCKET` | unset | the same for the server, instead of `PORT` / `HOST` |
| `CMUX_BIN` | macOS app path | path to the cmux CLI |
| `BACKEND` | `cmux` | `tmux` drives a tmux server instead of the cmux app — see [Headless backend (tmux)](#headless-backend-tmux) |
| `CMUX_MACHINE_LABEL` | `My Mac` | display name for the single default machine. Its id is `mac-` + the first 8 characters of the server id (the `server-id` file next to `DEVICES_FILE`), so it stays the same across restarts and differs per Mac; `default` (its id before 0.6.0) is still accepted as an alias |
| `CMUX_MACHINE_ACCESS_ID` / `CMUX_MACHINE_ACCESS_SECRET` | — | optional Cloudflare Access service token for a bridge behind a gated named tunnel |
| `FS_ROOTS` | `workspace-cwds` | directories the Files tab may read: colon-separated absolute paths and/or the literal `workspace-cwds`. `FS_ROOTS=/` exposes the whole disk — see Security notes |
| `FS_READ_MAX` | `1048576` | max bytes read from one file; larger files are shown truncated |
| `FS_PAGE_MAX` | `500` | ceiling on the per-page entry count a client may request |
| `RADAR_ENABLED` | unset (**off**) | set to `1` to mount the radar collector and its `/api/radar/*` routes — see [Radar](#radar-p5) |
| `RADAR_DIR` | `~/.radar` | radar's own directory: config, snapshot, aliases, decisions |
| `PUBLIC_URL` | request `Host` | the address the native app pairs with, put in the pairing QR (e.g. `https://mux.example.test`); run `cmux-remote-pair` on the host to show the QR |
| `DEVICES_FILE` | `~/.config/cmux-remote/devices.json` | paired native-app devices: sha256 of each device key, never the key (0600) |

### Multiple machines

Register more Macs either inline as JSON or via a gitignored file. Later sources override earlier ones by
`id`.

```bash
# inline: extends/overrides the single default machine above
CMUX_MACHINES='[{"id":"laptop","label":"Laptop","baseUrl":"https://laptop.example.com","secret":"..."}]'

# or point at a gitignored JSON file
CMUX_CONFIG=./config.json
```

```jsonc
// config.json — gitignored; real URLs/secrets live here, never committed
{
  "machines": [
    { "id": "studio", "label": "Studio Mac", "baseUrl": "https://...", "secret": "..." },
    { "id": "laptop", "label": "Laptop",     "baseUrl": "https://...", "secret": "...",
      "accessIdEnv": "CMUX_LAPTOP_CF_ACCESS_ID", "accessSecretEnv": "CMUX_LAPTOP_CF_ACCESS_SECRET" }
  ]
}
```

`accessIdEnv` / `accessSecretEnv` are env var NAMES (`^[A-Z][A-Z0-9_]{0,63}$`) holding the Cloudflare
Access service token, so no token value sits in the file. The name wins over raw `accessId`/`accessSecret`
(still accepted). A missing var sends no headers and the startup line says `[CF Access: missing <NAME>]`.
The same two fields work on radar `bridges[]` rows; they are never sent to `unix:` bridges.

Adding a machine is just another row. The repo ships only `config.example.json` with placeholders.

What each extra Mac needs, and the two things that trip a first multi-machine setup:

- **Its own `bridge.js` with its own `BRIDGE_SECRET`** — `secret` in the row must equal it. A mismatch
  shows in the UI as *bridge refused the secret*.
- **A bridge the server can actually reach.** The bridge binds `127.0.0.1` by default, which only a
  server on the same Mac can reach; the startup log says so. On every other Mac either set
  `BRIDGE_HOST=0.0.0.0` (LAN — the secret is the only gate, so trusted networks only) or leave it on
  loopback and point a tunnel at `:8799`, using that URL as `baseUrl` (add `accessId`/`accessSecret`
  if Cloudflare Access fronts it). A wrong `baseUrl` or a loopback-only bridge shows as *bridge
  unreachable*.

Pick a stable `id`: the phone remembers it across launches and reopens on that machine. The switcher
is in the workspace menu (tap the header) whenever more than one machine is registered. The server
log lists every machine it parsed at startup — a Mac missing there was never read out of
`CMUX_MACHINES` / `CMUX_CONFIG`.

Radar keeps its own per-machine list (`bridges[]` in its config, see [Radar](#radar-p5)); registering
a machine here does not register it there.

### Headless backend (tmux)

cmux is a desktop app, so a bridge normally needs someone logged in to the Mac's desktop. For a Mac
where nobody ever logs in — a shared or headless box whose users only reach it through the web UI —
the bridge can drive a **tmux server** instead. Set `BACKEND=tmux` on that bridge. It answers every
route with the same JSON the cmux backend produces, from a built-in cmux CLI emulator
(`lib/tmux-cli.js`); the server and the page need no configuration at all.

| Variable (bridge) | Default | Notes |
|---|---|---|
| `BACKEND` | `cmux` | `cmux` or `tmux`. Any other value makes the bridge refuse to start, so a typo never picks a backend silently |
| `TMUX_BIN` | `/opt/homebrew/bin/tmux`, then `/usr/local/bin/tmux`, then `tmux` on `PATH` | tmux 3.2 or newer |
| `TMUX_SOCKET` | `${TMUX_TMPDIR:-/tmp}/tmux-<uid>/default` | the tmux server to drive. Point it at a private socket for a server started at boot (`tmux -u -D -S <socket> -f <conf>`) |
| `TMUX_SESSION` | `main` | created when the server has no session at all; new workspaces are added to it |

How the model maps:

| cmux | tmux |
|---|---|
| window | session |
| workspace | window |
| pane | pane (real split geometry, so the multi-pane mirror and divider drags work) |
| tab (surface) | the same pane — exactly one tab per pane |

Ids handed to the page are UUIDs derived from the tmux server's start time, so after a tmux restart an
id cached by a phone is refused instead of reaching whichever pane now has that number.

What a tmux machine does not have (the page hides what it can, from the `capabilities` the bridge
reports in `/cmux/tree`):

- **No browser tabs.** The `+🌐` button and "+ Browser tab here" are hidden; every `/cmux/browser/*`
  route answers `501 {"error":"unsupported_backend","backend":"tmux"}`.
- **No sidebar statuses.** tmux has no status source, so tabs never show running / needs-input.
- **No radar.** The Radar and Inbox buttons are hidden, and radar's dispatch, inbox reply and
  handoff routes answer `501 {"error":"unsupported_backend","backend":"tmux",…}` without touching a pane.
- **One tab per pane.** "New tab" splits the pane instead; split-off always refuses.
- **Sessions do not survive a reboot.** A fresh `main` workspace appears when the tmux server
  restarts.
- **The terminal size is the tmux window's size**, not the phone's; the page's font fit does the rest.
- **Nothing that needs a desktop session works from a pane**: the login keychain stays locked,
  `open` / `pbcopy` / GUI apps fail, and macOS privacy prompts cannot be answered — keep work outside
  the privacy-protected folders (`~/Desktop`, `~/Documents`, `~/Downloads`).

Security: **the tmux socket is a full shell for its user.** Anyone who can connect to it can type
into every pane. Keep it in a directory only that user can enter (tmux itself refuses a socket
directory other users can reach), exactly as you would protect the user's own login. Typed text is
handed to tmux on stdin, never on a command line another local user could read with `ps`.

### Listening on UNIX sockets (shared Macs)

On a Mac with several user accounts, a loopback TCP port is not private. Any local user can bind any
free port above 1024, so another user can take the server's or the bridge's port first — at boot,
or in the seconds after a restart — and receive every request sent to it: the browser's
`SERVER_TOKEN` (via the tunnel) or the server's `BRIDGE_SECRET`. A UNIX socket inside a directory
only you can enter cannot be bound or reached by them.

Both processes can listen on a UNIX socket instead of a port. **This is opt-in**: with the settings
below unset, everything listens on TCP exactly as before.

| Setting | Set on | Value |
|---|---|---|
| `BRIDGE_SOCKET` | bridge | absolute socket path, e.g. `/Users/you/.local/state/cmux-remote/run/bridge.sock`. `BRIDGE_PORT` / `BRIDGE_HOST` are then ignored |
| `SERVER_SOCKET` | server | absolute socket path, e.g. `/Users/you/.local/state/cmux-remote/run/server.sock`. `PORT` / `HOST` / `SERVER_HOST` are then ignored |
| `unix:` baseUrl | server (`CMUX_MACHINE_URL`, `CMUX_MACHINES`, `CMUX_CONFIG`) | `unix:` + the bridge's socket path, e.g. `CMUX_MACHINE_URL=unix:/Users/you/.local/state/cmux-remote/run/bridge.sock` |

```bash
BRIDGE_SOCKET=/Users/you/.local/state/cmux-remote/run/bridge.sock
SERVER_SOCKET=/Users/you/.local/state/cmux-remote/run/server.sock
CMUX_MACHINE_URL=unix:/Users/you/.local/state/cmux-remote/run/bridge.sock
```

The startup log says `cmux-remote bridge on unix:<path>` / `cmux-remote server on unix:<path> with
N machine(s)`, and a socket machine is listed as `→ unix:<path>`.

Rules, checked before anything is bound. Any violation prints `refusing to start: <code>: <detail>`
and exits 1 — there is **no** silent fallback to TCP:

- **The path** is absolute and normalised (no `..`, `//` or trailing `/`), uses only
  `A-Z a-z 0-9 . _ / -`, and is **at most 103 bytes**. Node on macOS silently binds a *truncated*
  name for longer paths, so the socket would appear somewhere else; 103 leaves room for the
  terminating NUL other clients (curl, cloudflared) need.
- **The directory** must be its own real path (not reached through a symlink), a directory owned by
  you with **no group or other permission bits** (`chmod 700`), and every directory above it must be
  owned by root or you and not writable by others unless sticky (like `/tmp`). A missing directory
  is created with mode 0700. An existing directory with the wrong mode or owner is **refused, never
  `chmod`-ed** — something may already have been planted in it while it was open.
- **A stale socket** — the file a killed process leaves behind — is removed at start (`removed stale
  socket <path>`) only when three connects to it over ~300 ms are all refused (a live listener whose
  accept queue is momentarily full refuses too, but not for long). If something answers, the new
  process exits with `socket_in_use` instead of taking over a live endpoint. Anything that is not a
  socket at the path is left alone and refused.
- The socket is created with mode 0600. The server checks the directory of every `unix:` machine
  the same way before it sends that bridge its secret.
- **In socket mode the local bridge must be `unix:` too.** A machine at `http(s)://` on this Mac
  (127.x, `localhost`, `::1`, `0.0.0.0`) — say a leftover `CMUX_MACHINE_URL=http://127.0.0.1:…` —
  would still receive `BRIDGE_SECRET` on a loopback port, so the server refuses to start
  (`loopback_tcp_machine`). Machines on other hosts may stay `http(s)`.
- **An empty setting cannot hide the path.** The environment wins over `.env` (as for every
  variable), so `SERVER_SOCKET=` / `BRIDGE_SOCKET=` set but empty in the environment would hide the
  path in `.env` and start on TCP; instead the process refuses to start (`socket_setting_shadowed`).

**cloudflared** can use the socket as its origin, so the server needs no port at all. In
`~/.cloudflared/config.yml`:

```yaml
ingress:
  - hostname: cmux.example.com
    service: unix:/Users/you/.local/state/cmux-remote/run/server.sock
  - service: http_status:404
```

cloudflared must run as the same user (it has to enter the 0700 directory). Check the file with
`cloudflared tunnel --config ~/.cloudflared/config.yml ingress validate` before restarting it.

**Radar stays TCP-only.** Radar's reply and dispatch routes reach bridges by `http(s)` URL, and an
unconfigured install defaults to `http://127.0.0.1:8799` — exactly the kind of fixed port this mode
avoids. So in socket mode (`SERVER_SOCKET` set, or any `unix:` machine) the server does not load
radar, even with `RADAR_ENABLED=1`, and logs `radar: NOT started — …`; `/api/radar/*` answers 404.
The `radar handoff` CLI also talks to the server over `http(s)` only.

---

## Running as a background service

The live instance does **not** run from the working tree. A deploy copies the tree to a release
directory keyed by commit sha —

```
~/Library/Application Support/cmux-remote/releases/<sha>     # + its own .env
~/Library/Application Support/cmux-remote/CURRENT_RELEASE     # pointer to the live one
```

— and two per-user launchd agents (`<your-prefix>.cmux-remote.bridge` / `.server`) run `bridge.js`
and `server.js` with `WorkingDirectory` set to that release. Logs go to
`~/Library/Logs/cmux-remote/`.

`scripts/cmux-remote-ctl.sh` is the only thing you should point at that deploy:

```bash
./scripts/cmux-remote-ctl.sh status            # release in play, pids, last exit, port listeners
./scripts/cmux-remote-ctl.sh restart           # kickstart -k both agents, same release and .env
./scripts/cmux-remote-ctl.sh stop              # bootout (KeepAlive relaunches anything merely killed)
./scripts/cmux-remote-ctl.sh start             # bootstrap both plists again
./scripts/cmux-remote-ctl.sh logs [--follow]   # tail both stderr logs
```

It resolves the agent label prefix from launchd, so no machine-specific identifier is committed
here; override with `CMUX_REMOTE_LABEL_PREFIX`. It talks to launchd only — it never launches a
process out of the working tree (a repo-cwd job has no `.env` and would take `8080`/`8799` from the
release it displaced) and never kills by port (that is what used to take the live server down).
`status` prints a `!!` line if an agent is running out of the working tree.

### Publishing a release

```bash
./scripts/cmux-remote-deploy.sh deploy            # HEAD -> releases/<sha12>, then activate it
./scripts/cmux-remote-deploy.sh deploy <ref>      # any commit
./scripts/cmux-remote-deploy.sh rollback          # back to PREVIOUS_RELEASE (itself undoable)
./scripts/cmux-remote-deploy.sh list              # releases, newest first, LIVE / previous marked
```

On the mini the plists live outside `~/Library/LaunchAgents`: set `CMUX_REMOTE_AGENTS_DIR=<mini-launchagents-dir>` (the real path is in the server inventory) before `deploy`. A deploy that stopped after export with no plist needs a re-run with `--force`.

A release is `git archive <ref>` exploded into `releases/<sha12>`, plus the `.env` carried forward
from the release currently live (`--env <file>` to seed the first one). **Only tracked content at a
commit can ship** — uncommitted work cannot leak into, or silently differ from, what is running, and
a dirty worktree is refused outright (`--ignore-dirty` to override, having been told what will not
ship). Re-exporting an existing release needs `--force`.

The order is: export to a temp dir → `node -c` every entry point *inside the new release*, while the
old one is still serving → rename into place → repoint both plists → flip `CURRENT_RELEASE` →
`kickstart -k` → probe. **A failed probe rolls itself back** and leaves the bad release on disk for
inspection. If the rollback target is unhealthy too, the script says the deploy is down rather than
pretending otherwise. Old releases are pruned to `CMUX_REMOTE_KEEP` (default 5); the live release
and the rollback target are never pruned.

The probe is `GET http://127.0.0.1:8080/` by default. `CMUX_REMOTE_HEALTH_CMD` replaces it with any
command (exit 0 = healthy) for when a bare GET is not a real answer; `CMUX_REMOTE_HEALTH_URL=`
disables it.

Both scripts share `scripts/lib/cmux-launchd.sh`, and every path, label and binary in it is
overridable — which is how `test/release-deploy.test.js` exercises deploy, rollback, prune and the
auto-rollback against a sandbox (temp support/agents dirs, a stub `launchctl`) instead of the real
deploy.

To run the tree directly for development, start it in the foreground instead — `npm run server` and
`npm run bridge`, with your own `.env` — and stop the deployed agents first so the ports are free.

---

## HTTP API

Handy for debugging or scripting. The **server** exposes `/api/cmux/*` (token-gated via `Authorization:
Bearer <SERVER_TOKEN>`, `x-app-token`, or `?token=` — the latter for `EventSource`, which can't set
headers); it relays to the **bridge**'s `/cmux/*` (secret-gated via `x-bridge-secret`). JSON responses
are marked no-store; the `*stream*` endpoints are long-lived SSE.

| Method & path | Purpose |
|---|---|
| `GET /api/cmux/machines` | list registered machines (id + label only) |
| `GET /api/cmux/bootstrap?machine=` | machines + the (default) machine's tree in one round trip — what the UI boots from |
| `GET /api/cmux/fleet` | every registered machine's tree in one call: `{at, machines:[{id,label,ok,workspaces}\|{id,label,ok:false,error}]}` — the attention sidebar polls this instead of `/tree`. Parallel fan-out, 8s cap per bridge; a dead machine is one `ok:false` slot, never a failed call |
| `GET /api/cmux/tree?machine=` | full workspace → tab tree with per-tab status |
| `GET /api/cmux/grid?machine=&surface=&h=` | colored render-grid for one tab (styles + spans + cursor + `h` hash); pass the last `h` back — unchanged grid returns `{same:1}` |
| `GET /api/cmux/grid-stream?machine=&surface=&h=` | SSE push of grid frames — one frame per hash change; `h` suppresses the initial frame if still current |
| `GET /api/cmux/panes-stream?machine=&surfaces=a,b,c&h=h1,h2,h3` | SSE push for **several** panes over one connection — frames are `{surface, grid, h}`; the bridge walks the surfaces one at a time (concurrent `terminal.replay` calls starve each other) and sends only what changed. Max 6 surfaces |
| `GET /api/cmux/layout?machine=&workspace=&h=` | pane geometry for a workspace: each pane as fractions of the pane bounding box (`x,y,w,h`) plus the derived dividers (`handles`), the desktop box size, and which pane is focused. `h` dedupes like `/grid` |
| `GET /api/cmux/layout-stream?machine=&workspace=&h=` | SSE push of layout frames — this is how a split created or dragged **on the Mac** reaches the mirror |
| `POST /api/cmux/new-pane` | `{machine, workspace, direction, type?, pane?}` — split (`left\|right\|up\|down`). cmux splits the **focused** pane and has no `--relative-to`, so `pane` is focused first |
| `POST /api/cmux/upload?machine=` | raw body, filename in `x-file-name` (percent-encoded) — writes the file under `UPLOAD_DIR/<date>/` and answers `{path,name,bytes}`. The only non-JSON POST in the API |
| `POST /api/cmux/close-pane` | `{machine, workspace, pane}` — kill a pane and every tab in it. cmux has no close-pane either: a pane exists only while it holds surfaces, so this closes them all (list read from the live tree, not from the client) |
| `POST /api/cmux/drop-surface` | `{machine, workspace, surface, pane, edge}` — the drag-to-arrange move. `edge: 'center'` drops the tab **into** the target pane; `left\|right\|up\|down` drops it as a new pane on that side. Emptying the source pane collapses it |
| `POST /api/cmux/move-to-workspace` | `{machine, workspace, pane, target}` or `{machine, surface, target}` — move a whole pane (every tab, order kept) into workspace `target` as its own pane, split right of that workspace's focused (else last) pane. Never takes focus. 404 `no_such_workspace` / `no_such_pane`, 423 for a private pane or workspace |
| `GET /api/cmux/accounts/usage` | passive per-account status. Opt-in `HYPERMUX_ACCOUNT_USAGE_FILE` (absolute path): a JSON file your own script writes, `{updatedAt, accounts:[{name, status: allowed\|allowed_warning\|rejected\|invalid, util5h, util7d (0..1 or percent), reset5h, reset7d (epoch s), checkedAt, source}]}`, merged per account (`rejected` -> `limited`). Never probes anything. File cap 256 KB / 64 accounts, bad file ignored, cached 60 s. The response also carries `usageFile: {state: unset\|unreadable\|no_readings\|ok, updatedAt, withData}` so the app can say why no 5h / 7d reading shows (D175) |
| `GET /api/sessions` outline fields | p45: with bridge env `HYPERMUX_TASKS_DIR` set, session rows also carry optional `taskName`, `spawnedBy`, `continues` (names from the task file's `from:` / `continues:` frontmatter) and, k176, `lead` / `lane` (from `lead:` / `lane:`; a holder with no task file of its own gets them from its line file `<line>.md` with `line: <line>`) and, p53, `parent` (from `parent:`; a line-resolved holder also gets its line file's `parent` and `line: <line>`). Add `parent: <name>` to a session's task file to nest it under that session (or line) in the outline (sessions/CONTRACT.md §Session). Unset = no fields; the bridge logs `tasks: dir set` or `tasks: dir unset` at start (never the path) |
| `GET /api/cmux/tasks?machine=&name=` | p41 D152, opt-in: bridge env `HYPERMUX_TASKS_DIR` (absolute) — read `<dir>/<name>.md` (name `^[a-z0-9-]+$`, must resolve inside the dir) → `{goal, doneMeans, status:{word,text}, asks:[{id,what,options[]}], reports (last 8), fromSean:[{id,text,done,added}]}`. 404 `disabled` / `not_found`, 400 `bad_name`, 413 `too_large` (file > 1 MB) |
| `POST` / `PATCH /api/cmux/tasks/item` | `{machine, name, text}` appends `- [ ] <text> (added <ISO>)` under `## From Sean` (created before `## Reports`); `{machine, name, id, done?, text?}` ticks / edits one item. Text one line, ≤ 500 chars (413 `text_too_long`); ≤ 200 items (409 `too_many`); 404 `no_item` |
| `POST /api/cmux/split-off` | `{machine, surface, direction, workspace?}` — move an existing tab out into its own pane. **Fails on a single-tab pane** (`invalid_state`); the UI uses `drop-surface` instead |
| `POST /api/cmux/focus-pane` | `{machine, pane, workspace?}` — focus a pane on the desktop |
| `POST /api/cmux/focus-surface` | `{machine, surface}` — select a tab inside its pane |
| `POST /api/cmux/resize-pane` | `{machine, workspace, paneA, paneB, axis, target}` — drag a divider: `paneA`/`paneB` are the panes either side of it and `target` is where it should land (0..1 of the layout box) |
| `POST /api/cmux/equalize` | `{machine, workspace}` — even out every split |
| `GET /api/cmux/screen?machine=&surface=&lines=` | plain-text snapshot / scrollback paging |
| `GET /api/cmux/history?machine=&surface=&rows=` | the scrollback **above** the render-grid, as plain rows — cmux caps `terminal.replay` at 240 scrollback rows and takes no parameter to raise it, so this is what makes a pane remember `rows` (default 2000) instead of one screen. Answers `{rows, aligned, styledRows, scrollbackRows, bufferRows}`; `aligned:false, approx:true` when the seam could not be found by content and was placed by row count; `complete:true` when nothing sits above the replay window (the read is skipped only once the bridge has learned its cmux's replay cap), `altScreen:true` for a full-screen TUI, where cmux defines the scrollback as empty and the history behind it belongs to another screen. Fetched once per pane (retried until answered), never on the streaming frames |
| `GET /api/cmux/stream?machine=&surface=` | SSE of base64 plain-text screen frames, emitted on change |
| `POST /api/cmux/send` | `{machine, surface, text, submit}` — type text, optionally press enter |
| `POST /api/cmux/key` | `{machine, surface, key}` — press one allow-listed key |
| `POST /api/cmux/new-surface` | `{machine, workspace, pane?}` — add a terminal tab (to a specific pane, if given) |
| `POST /api/cmux/new-workspace` | `{machine, cwd?, command?}` — create a workspace |
| `POST /api/cmux/close-tab` | `{machine, surface}` — close a tab |
| `POST /api/cmux/rename-workspace` | `{machine, workspace, title}` — give a workspace a name of its own. Without one cmux labels it after whatever tab is in front of it, so several can read the same thing. An **empty** title clears the custom name and hands the label back to that derived default |
| `POST /api/cmux/close-workspace` | `{machine, workspace}` — close a workspace and all its tabs |
| `POST /api/cmux/browser/open` | `{machine, workspace, url?}` — open a browser tab |
| `GET /api/cmux/browser/info?machine=&surface=` | current url/title/viewport of a browser tab |
| `GET /api/cmux/browser/stream?machine=&surface=` | SSE of base64 JPEG/PNG screenshot frames, emitted on change (adaptive cadence) |
| `POST /api/cmux/browser/tap` | `{machine, surface, fx, fy}` — click at a viewport fraction; anchor taps become real `goto` navigations |
| `POST /api/cmux/browser/type` | `{machine, surface, text}` — replace the focused field's value (React-safe) |
| `POST /api/cmux/browser/key` | `{machine, surface, key}` — press one allow-listed key on the page |
| `POST /api/cmux/browser/scroll` | `{machine, surface, dy, dx?}` — scroll the page |
| `POST /api/cmux/browser/nav` | `{machine, surface, action, url?}` — goto / back / forward / reload |
| `POST /api/cmux/browser/zoom` | `{machine, surface, dir}` — page zoom in / out / reset |
| `GET /api/cmux/fs/roots?machine=` | browsable roots — cmux's open workspace directories and/or the paths in `FS_ROOTS` |
| `GET /api/cmux/fs/list?machine=&path=&offset=&limit=&h=` | one page of a directory (`entries`, `total`, `parent`, `h`); pass the last `h` back and an unchanged listing returns `{same:1}` |
| `GET /api/cmux/fs/read?machine=&path=` | one file — `text` (with a `lang` hint and a `truncated` flag), `image` (data URI), `binary`, or `special` |
| `GET /api/cmux/fs/download-ticket?machine=&path=` | mint a short-lived `{ticket, ttl}` for one file (requires `SERVER_TOKEN`) |
| `GET /api/cmux/fs/download?ticket=` | the file's original bytes as an attachment — streamed, `Range`-capable, no size cap. The **only** `/api` route not gated by `SERVER_TOKEN`: the ticket is its credential |

---

## Radar (p5)

Radar is a **collector** that reads ground truth off the local disks — repos, branches, worktrees,
merge state — and publishes a snapshot to `~/.radar/state.json`. It is **read-only outside its own
directory**: it never writes to git, Jira, a database, or a deploy, and it removes nothing. Cleanup
output is command strings for you to run yourself.

It works standalone via the CLI with no server at all:

```bash
npm run radar -- status          # render the current snapshot (scans if stale)
npm run radar -- scan            # force a scan and publish state.json
npm run radar -- help            # tag / decide / decided / flag
```

### The Radar tab

With `RADAR_ENABLED=1` the web UI grows a **◎** control next to **📁** in the tab strip. It is the
same board the CLI prints, in the reading order that is also the priority order: **one hero** (the
single most urgent thing) → **a queue of at most four rows** with a `+N more` expander → folded
sections for `moving`, `parked` and `worktrees to clean`. Folds are remembered per browser.

Two colours carry meaning and nothing else does. **Green is action or live** — the Jump button,
`● live now`, the sweep. **Red is urgent** — the NOW label, the hero frame, a cache deadline, a
ladder violation. Everything else, *including finished ladder stages*, is neutral and reads by
shape: filled = done, outlined = current, hatched = **unknown**. Unknown never looks like progress.

The tab fetches only its own server's `/api/radar/state`, once a minute. On a machine configured as
`role: "viewer"` that route is proxied to the leader **by the viewer's server** using
`leaderBaseUrl` + `leaderTokenRef` — so the browser stays same-origin and never holds a leader
credential. If a fetch fails the last snapshot keeps rendering behind a `state stale — fetch failed`
badge and the next tick retries; a `401` raises a re-auth prompt.

Every write (`tag`, `decide`, `close`, `flag`) is optimistic: the row disappears immediately, and if
the server refuses, the row comes back with the server's message as an inline chip beside it.
`runbook` and `context` popovers are read-only — radar merges nothing, deploys nothing, and removes
no worktree; cleanup is a command string with a copy button.

The whole tab is one self-contained file (`public/radar.js`) that ships its own styles and DOM and
is reached through a single global. If it fails to load or throws while mounting, no chip renders
and the terminal mirror is untouched.

```bash
# browser proof (Playwright is borrowed — this repo has no dependencies)
PLAYWRIGHT_DIR=/path/to/node_modules/playwright/index.mjs node test/p5-radar-smoke.mjs
# and the same UI against YOUR real repos, with screenshots
RADAR_DIR=/tmp/radar-real SHOT_DIR=/tmp/shots \
  PLAYWRIGHT_DIR=/path/to/node_modules/playwright/index.mjs node test/p5-radar-real.mjs
```

### Turning it on in the server

Radar is **off by default**, and off means the module is never even loaded: with `RADAR_ENABLED`
unset, nothing under `radar/` is required, no timer is installed, no handler is registered, and
every `/api/radar/*` path 404s exactly as it did before radar existed.

```bash
RADAR_ENABLED=1 node server.js          # or set RADAR_ENABLED=1 in the release .env, then restart
```

| Method & path | Purpose |
|---|---|
| `GET /api/radar/state` | the last atomic snapshot, verbatim (`radar/state.schema.json` is the contract). `503 no_snapshot` before the first scan — an empty board and a board that was never computed must not look alike |
| `POST /api/radar/scan` | force a scan; coalesced, so concurrent callers join the one in-flight scan instead of starting a second git fan-out. Returns a receipt (`ok`, `published`, `durationMs`, `warnings`), not the snapshot |
| `POST /api/radar/tag` | `{kind:"branch", repo, branch, epic}` — pin an orphan branch to an epic (`branchOverrides`). `{kind:"spec", specFolder, epic}` — pin an orphan spec folder (appends its p-numeral to `aliases.epics[epic]`). Both take effect on the next scan |
| `POST /api/radar/decide` | `{title, context?, epic?}` — open a decision item |
| `POST /api/radar/decisions/:id/close` | close one (reopening is a new `decide` with a new id) |
| `POST /api/radar/flag` | `{epic, state:"on"\|"off"\|"n/a"}` — assert feature-flag state. Radar never detects a flag; the response says `asserted: true` |

All of them sit behind the same `SERVER_TOKEN` gate as `/api/cmux/*`, with **one extra rule**: a
radar route refuses a token in the URL. The shared gate accepts `?token=` because `EventSource`
cannot set headers, and no radar route is an `EventSource` — so a token in a radar URL (which would
land in browser history, referrers, and every access log that records query strings) is answered
`401 token_in_url` even when the token is valid. **`Authorization: Bearer <SERVER_TOKEN>` only.**
Bodies are capped at 16 KB (`413`); malformed input is `400`; a well-formed request naming something
radar does not know is `422`.

### Deploy notes

**Syntax-gate before every restart.** `node -c` parses without executing, so a typo is caught while
the old process is still serving instead of after you have killed it:

```bash
cd /path/to/cmux-remote
npm test && ./scripts/cmux-remote-deploy.sh deploy   # deploy syntax-gates the release itself
```

**Rollback is unsetting one variable.** Remove `RADAR_ENABLED` from `.env` (or the environment) and
restart. That is the entire procedure — there is no second switch, no migration, and no state to
undo. The collector's interval is cleared on shutdown, and with the variable unset it is never
created in the first place.

Radar is an add-on to a terminal mirror people depend on, so it is wired to fail alone: the module
load, the scheduler, the boot scan, and every request handler each sit in their own `try`/`catch`,
and a collector that throws on every single call still leaves `/api/cmux/*` and the UI answering
`200` (`test/radar-server.test.js` proves exactly that against a real server child with a poisoned
collector). A failure shows up as a radar-scoped error and a line on stderr, never as a dead cmux.

---

### Mac screen (off by default)

`SCREEN_VIEW=1` lets a paired device see the whole Mac desktop (`/api/cmux/screen/info`, `/api/cmux/screen/shot`);
`SCREEN_CONTROL=1` lets it click, scroll, type and press allow-listed keys (`/api/cmux/screen/tap|scroll|type|key`),
and move / press / drag / release the left button (`/api/cmux/screen/mouse` `{type: move|down|drag|up, fx, fy}`;
moves capped 30/s and coalesced, a held button with no drag/up for 5 s gets a safety release).
Unset, every screen route answers `403 screen_disabled`. macOS charges the grants to the binary the
LaunchAgent runs (the `node` binary, or the compiled hypermux binary), not to `osascript`:
Screen Recording (System Settings > Privacy & Security > Screen & System Audio Recording) for view,
Accessibility (System Settings > Privacy & Security > Accessibility) for control. Restart the server
after granting. This is full remote control of the Mac — anyone holding a paired device key can drive
every app, including ones the private-surface gate hides inside cmux. Turn it on only on Macs you mean to drive.

## Security notes

- **Two secrets, two layers.** `SERVER_TOKEN` guards who can open the UI; `BRIDGE_SECRET` guards which
  server can drive a given Mac. Set both whenever anything is reachable beyond a trusted LAN.
- **Secrets never reach the browser.** The client receives machine labels only. Bridge URLs, secrets, and
  Cloudflare Access tokens are injected server-side.
- **Inputs are validated.** Surface/workspace ids are regex-checked, keys are allow-listed, and text is
  passed to cmux as argv — no shell, no injection. Request bodies are capped at 256 KB.
- **Filesystem browse is read-only and root-scoped.** There is no write endpoint — nothing can create,
  rename, or delete a file. `FS_ROOTS` defaults to `workspace-cwds`, i.e. only the directories cmux
  currently has open. Every path is resolved with `realpath` *before* it is checked against the roots,
  so `../` and symlinks cannot escape one, and non-regular files (devices, FIFOs, sockets) are never
  read — opening a FIFO would otherwise block the bridge forever. Reads are capped by `FS_READ_MAX`.
- **Downloads use a ticket, not the token.** A download is a navigation, and a navigation cannot send
  an `Authorization` header — so the client trades `SERVER_TOKEN`, over an authenticated request, for
  a random ticket bound to one machine and one path, valid for two minutes. That keeps the key to the
  whole UI out of browser history, share sheets, and any log that records query strings. A ticket can
  do exactly one thing: fetch that one file. It is deliberately reusable within its TTL, because a
  resumed byte-range is a second request for the same file. The path a ticket carries is **not**
  trusted — it goes through the same `realpath` jail as everything else, so a ticket for
  `/etc/passwd` is refused like any other out-of-root path. Note that `FS_READ_MAX` does not apply:
  a download is the whole file, by design.
- **`FS_ROOTS=/` is a deliberate, and large, decision.** It makes the entire disk readable by anyone
  holding `SERVER_TOKEN`: SSH keys, cloud credentials, browser cookie stores, `.env` files, and
  `BRIDGE_SECRET` itself. That turns a leaked UI token from "someone can watch my terminals" into
  "someone can take every credential on the machine". If you set it, use a long random
  `SERVER_TOKEN` and keep an identity gate (Cloudflare Access, Tailscale) in front of the tunnel.
  On macOS the bridge also needs Full Disk Access granted to its `node` binary before `~/Desktop`,
  `~/Documents`, and `~/Downloads` will list — until then those return a permission error rather
  than appearing empty.
- **Rendered markdown is sanitized.** `marked` passes raw HTML through by design and the viewer runs
  in the same origin that holds `SERVER_TOKEN`, so rendered output always goes through DOMPurify
  before insertion; code and raw markdown are inserted as text and never touch `innerHTML`.
- **On a Mac shared by several users, use UNIX sockets.** Any local user can bind a free loopback
  port before your server or bridge does and collect the token or secret sent to it. Set
  `SERVER_SOCKET` / `BRIDGE_SOCKET` (and a `unix:` machine URL) to sockets inside a 0700 directory of
  yours — see [Listening on UNIX sockets](#listening-on-unix-sockets-shared-macs). Root and admin
  accounts can still reach them, as they can reach everything else of yours.
- **Nothing sensitive is committed.** `.env`, `config.json`, logs, and `node_modules` are gitignored; the
  repo carries only `.env.example` and `config.example.json` with placeholder values.

---

## Project layout

```
cmux-remote/
├── bridge.js              # runs on each Mac — drives cmux, exposes /cmux/* (:8799)
├── fsbrowse.js            # filesystem browse: roots, realpath jail, paged listing, file reads
├── panelayout.js          # pane geometry: cmux pixel frames → bbox fractions + derived dividers
├── server.js              # UI host + /api/cmux/* proxy (:8080); owns the machine registry
├── radar-server.js        # /api/radar/* routes — required ONLY when RADAR_ENABLED is set
├── radar/                 # the radar collector: config, git module, derivations, CLI, schema
├── loadenv.js             # tiny zero-dep .env loader (used by both)
├── lib/                   # tmux backend (tmux-cli.js …), UNIX-socket listener + client (unix-listen.js, unix-fetch.js)
├── public/
│   ├── index.html         # the web UI (PWA metas + service-worker registration)
│   ├── app.js             # pane mirror (one view per cmux pane), browser mirror, input modes, caches
│   ├── sw.js              # service worker — cache-first app shell, background revalidate
│   ├── manifest.webmanifest  # standalone-app manifest
│   ├── icon-180.png       # Home-Screen icon
│   └── vendor/            # committed client libs (marked, DOMPurify, highlight.js) — no npm install
├── test/                  # node:test units (fs jail, pane layout) + Playwright smokes (phone, multi-pane)
├── scripts/               # ops + harnesses: cmux-remote-ctl.sh (launchd control), eval/browser runs
├── config.example.json    # placeholder machine registry
├── .env.example           # every env var, placeholders only
└── LICENSE                # MIT
```

---

## License

MIT — see [LICENSE](LICENSE).
