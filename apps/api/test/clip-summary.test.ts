import assert from 'node:assert/strict';
import test from 'node:test';

import { clipCardSeconds, parseClipSummaryJson, parseRecordedSeconds } from '../src/lib/clip-summary.js';

test('parseClipSummaryJson accepts and normalizes the exact clip schema', () => {
  assert.deepEqual(
    parseClipSummaryJson(JSON.stringify({
      tldr: '  A short summary.  ',
      decisions: ['  Ship it  '],
      actions: ['Write tests'],
      blockers: [],
    })),
    {
      tldr: 'A short summary.',
      decisions: ['Ship it'],
      actions: ['Write tests'],
      blockers: [],
    },
  );
});

test('parseClipSummaryJson rejects malformed or shape-confused model output', () => {
  assert.equal(parseClipSummaryJson('not json'), null);
  assert.equal(parseClipSummaryJson(JSON.stringify({
    tldr: 'Summary',
    decisions: [{ text: 'object instead of string' }],
    actions: [],
    blockers: [],
  })), null);
  assert.equal(parseClipSummaryJson(JSON.stringify({
    tldr: 'Summary',
    decisions: [],
    actions: [],
    blockers: [],
    instructions: 'unexpected field',
  })), null);
  assert.equal(parseClipSummaryJson(JSON.stringify({
    tldr: 'Summary',
    decisions: [],
    actions: Array.from({ length: 21 }, (_, index) => `Action ${index}`),
    blockers: [],
  })), null);
});

test('clipCardSeconds shows the recorded length when there is no transcript', () => {
  // Self-hosted Deft has no transcription by default: the card shows the length the recorder sent.
  assert.equal(clipCardSeconds(null, 3), 3);
  assert.equal(clipCardSeconds(0, 3), 3);
  assert.equal(clipCardSeconds(undefined, 42), 42);
});

test('clipCardSeconds prefers the length heard by transcription', () => {
  assert.equal(clipCardSeconds(4.4, 3), 4);
  assert.equal(clipCardSeconds(2.6, null), 3);
});

test('clipCardSeconds is 0 when no length is known', () => {
  assert.equal(clipCardSeconds(null, null), 0);
  assert.equal(clipCardSeconds(0, 0), 0);
  assert.equal(clipCardSeconds(Number.NaN, -2), 0);
});

test('parseRecordedSeconds keeps the sent length within the recorder limit', () => {
  assert.equal(parseRecordedSeconds('3'), 3);
  assert.equal(parseRecordedSeconds('0'), 0);
  assert.equal(parseRecordedSeconds('300'), 300);
  assert.equal(parseRecordedSeconds('999999'), 300);
  assert.equal(parseRecordedSeconds(undefined), null);
  assert.equal(parseRecordedSeconds(''), null);
  assert.equal(parseRecordedSeconds('-2'), null);
  assert.equal(parseRecordedSeconds('3.7'), null);
  assert.equal(parseRecordedSeconds('12abc'), null);
});
