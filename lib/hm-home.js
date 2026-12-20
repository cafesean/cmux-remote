// p62 S1: one opt-in state root for the HyperMux Server helper.
//
// HYPERMUX_HOME unset (every hand-installed server today) -> every path is exactly what it was.
// HYPERMUX_HOME set to an ABSOLUTE path -> server/bridge state lands under it instead. A relative
// value is ignored (treated as unset) so a launchd plist with a typo can never scatter state into
// the process CWD (= the release dir). Per-file env seams (PUSH_STATE_FILE, HYPERMUX_ACCOUNTS_FILE,
// HYPERMUX_PRIVATE_FILE, UPLOAD_DIR) still win over both, as before.
//
// NOT routed through here, ever: devices.json and server-id (lib/pairing.js). They stay at
// ~/.config/cmux-remote/ so a phone paired to a hand install keeps working after a move.
const os = require('os');
const path = require('path');

function home(env = process.env) {
  const h = env.HYPERMUX_HOME;
  if (typeof h !== 'string' || !h.trim() || !path.isAbsolute(h)) return '';
  return h;
}

// name: file name under HYPERMUX_HOME; legacy: today's absolute path.
function statePath(name, legacy, env = process.env) {
  const h = home(env);
  return h ? path.join(h, name) : legacy;
}

function uploadDir(env = process.env) {
  if (env.UPLOAD_DIR) return env.UPLOAD_DIR;
  const h = home(env);
  return h ? path.join(h, 'uploads') : `${os.homedir()}/Downloads/cmux-remote`;
}

// HyprMux Bridge app default (scripts/bridge-app/hyprmux-runtime.js): ~/HyprMux-Uploads unless the Bridge env
// file already names UPLOAD_DIR (the user's own choice wins). ~/Downloads is privacy-protected for a background
// agent and can be an alias file; the path has no spaces because it is typed into the agent's prompt.
function bridgeUploadDefault(envText, homeDir = os.homedir()) {
  return /^UPLOAD_DIR=/m.test(String(envText || '')) ? null : path.join(homeDir, 'HyprMux-Uploads');
}

// HyprMux Bridge app state dir: the env file (PORT, SERVER_TOKEN, HMX_DISCOVERY_PORT), devices.json, logs/. The
// one definition, used by the bundled runtime (scripts/bridge-app/hyprmux-runtime.js) and bin/cmux-remote-pair.js.
function bridgeStateDir(homeDir = os.homedir()) {
  return path.join(homeDir, 'Library', 'Application Support', 'HyprMux');
}

// True when serverDir is <Something>.app/Contents/Resources/server, the package root inside the Bridge app
// (scripts/bridge-app/build-runtime.sh copies bin/, lib/, ... there).
function inBridgeBundle(serverDir) {
  const parts = path.resolve(serverDir).split(path.sep);
  const n = parts.length;
  return n >= 4 && parts[n - 1] === 'server' && parts[n - 2] === 'Resources' && parts[n - 3] === 'Contents'
    && parts[n - 4].endsWith('.app');
}

module.exports = { home, statePath, uploadDir, bridgeUploadDefault, bridgeStateDir, inBridgeBundle };
