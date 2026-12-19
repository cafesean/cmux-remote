'use strict';
// p57 RD1 (HMX-216): the direct path (LAN / Tailscale door) ships ON. It stays inert until the Mac has a
// SERVER_TOKEN, a Bridge state dir and (for the Tailscale entry) a signed-in Tailscale; the door itself opens
// only for a minted, pinned, single-use ticket. HMX_LAN_DIRECT=0 turns it off on one Mac.
function lanDirectOn(env = process.env) {
  return env.HMX_LAN_DIRECT !== '0';
}
module.exports = { lanDirectOn };
