'use strict';
// HMX-216 #123: a framed █ NEEDS YOU banner whose options sit on their own █ row after the ask lost its
// buttons: the row was dropped and the ask came out with no [a / b]. That row now joins the ask in the
// bracket form every app version reads; the numbered and bracket forms stay as they were.
const test = require('node:test');
const assert = require('node:assert');

const { splitCallouts } = require('../sessions/callouts.js');

const lift = (rows) => splitCallouts(rows.join('\n'), { seanBanner: true });
const needsYou = (body) => ({ type: 'needs-you', title: 'Needs you', body, options: [] });

test('#123: framed banner, options on their own █ row after the ask, joins as [a / b]', () => {
  const r = lift(['████████████████', '██  NEEDS YOU', '██  1. Test question for the rig?', '██  Done, works / Done, broken', '████████████████']);
  assert.deepStrictEqual(r, { text: '', callouts: [needsYou('Test question for the rig? [Done, works / Done, broken]')] });
});

test('#123: each ask takes the options row right after it; | between options is kept', () => {
  const r = lift(['████', '██ NEEDS YOU', '██ 1. Ship it?', '██ yes (rec) | no', '██ 2. Retry login?', '██ now / later', '████']);
  assert.deepStrictEqual(r.callouts, [needsYou('Ship it? [yes (rec) | no]\nRetry login? [now / later]')]);
});

test('#123: a frame row, a row with no separator, and an ask that has [options] already are not joined', () => {
  assert.deepStrictEqual(lift(['████', '██ NEEDS YOU', '██ 1. Pick one?', '████']).callouts, [needsYou('Pick one?')]);
  assert.deepStrictEqual(lift(['████', '██ 1. A long ask that', '██    wraps onto a second row', '████']).callouts, [needsYou('A long ask that')]);
  assert.deepStrictEqual(lift(['████', '██ 1. Ship it? [yes / no]', '██ now / later', '████']).callouts, [needsYou('Ship it? [yes / no]')]);
});

test('#123: an options-looking row before any ask stays out', () => {
  assert.deepStrictEqual(lift(['████', '██ NEEDS YOU / NOW', '██ 1. Pick one?', '████']).callouts, [needsYou('Pick one?')]);
});

// Snapshot taken on 760bf0e: these shapes must come out byte-identical.
const SNAPSHOT = {
  "shapes": {
    "numbered": "Intro\n\n████████████████\n██  NEEDS YOU\n██  1. Pick the tunnel\n██  2. Approve the push\n████████████████\n\nAfter",
    "bracket": "█████████████████████\n██  NEEDS YOU\n██  1. Ship it? [yes (rec) / no]\n██  2. Retry login? [now / later]\n█████████████████████",
    "wrapped": "████\n██  NEEDS YOU\n██  1. A long ask that\n██     wraps onto a second row\n████",
    "noAsk": "x\n████\n██ just a frame\ny",
    "plain": "⛔ NEEDS YOU:\n1. Merge it?\n2. Tag it?"
  },
  "snap": {
    "numbered": {
      "text": "Intro\n\nAfter",
      "callouts": [
        {
          "type": "needs-you",
          "title": "Needs you",
          "body": "Pick the tunnel\nApprove the push",
          "options": []
        }
      ]
    },
    "bracket": {
      "text": "",
      "callouts": [
        {
          "type": "needs-you",
          "title": "Needs you",
          "body": "Ship it? [yes (rec) / no]\nRetry login? [now / later]",
          "options": []
        }
      ]
    },
    "wrapped": {
      "text": "",
      "callouts": [
        {
          "type": "needs-you",
          "title": "Needs you",
          "body": "A long ask that",
          "options": []
        }
      ]
    },
    "noAsk": {
      "text": "x\n████\n██ just a frame\ny",
      "callouts": []
    },
    "plain": {
      "text": "",
      "callouts": [
        {
          "type": "needs-you",
          "title": "Needs you",
          "body": "Merge it?\nTag it?",
          "options": []
        }
      ]
    }
  }
};

test('#123: numbered, bracket, wrapped, no-ask and plain shapes are unchanged from 760bf0e', () => {
  for (const k of Object.keys(SNAPSHOT.shapes)) {
    assert.deepStrictEqual(splitCallouts(SNAPSHOT.shapes[k], { seanBanner: true }), SNAPSHOT.snap[k], k);
  }
});
