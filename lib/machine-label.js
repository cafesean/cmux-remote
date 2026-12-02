'use strict';
// k266: the human-facing machine label is the macOS Computer Name (System Settings > General > About),
// not the LocalHostName os.hostname() returns. A migrated Mac can carry a stale LocalHostName.
// Display only: machine ids and registry keys never come from here.
const { execFileSync } = require('child_process');
const cfg = require('../config/limits');

function scutilComputerName() {
  return execFileSync('/usr/sbin/scutil', ['--get', 'ComputerName'], { encoding: 'utf8', timeout: cfg.get('machineLabel', 'scutilTimeoutMs'), stdio: ['ignore', 'pipe', 'ignore'] });
}

const short = (h) => String(h || '').split('.')[0];

// env.CMUX_MACHINE_LABEL wins when it is a deliberate name; the label the Bridge auto-wrote (the short
// hostname) or none at all means "use the Computer Name".
function machineLabel({ env = process.env, hostname = require('os').hostname(), platform = process.platform, readComputerName = scutilComputerName } = {}) {
  const set = String(env.CMUX_MACHINE_LABEL || '').trim();
  if (set && set !== short(hostname) && set !== hostname && set !== cfg.COPY.defaultMachineLabel) return set;
  let cn = '';
  if (platform === 'darwin') { try { cn = String(readComputerName() || '').trim(); } catch (_) { cn = ''; } }
  return cn || set || short(hostname) || cfg.COPY.defaultMachineLabel;
}

module.exports = { machineLabel, scutilComputerName };
