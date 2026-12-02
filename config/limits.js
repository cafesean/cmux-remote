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
  }),
  choice: {
    choiceScreenTailRows: 40,     // bottom grid rows the menu parser looks at
    choiceScreenTimeoutMs: 1500,  // a screen read slower than this is "no live menu"
    choiceScreenTtlMs: 1500,      // one screen read per surface is shared this long (list + streams)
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
