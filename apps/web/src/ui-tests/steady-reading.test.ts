/**
 * What the person reads stays put when an approval card moves to the agent's
 * message (hooks/use-steady-reading.ts, 170 piece 32): the arithmetic, with
 * rows whose positions are given.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { readingPlace, steadyBy } from '../hooks/use-steady-reading';
import { placementKey } from '../lib/approval-place';

const rowsAt = (tops: number[], height = 40) => tops.map((top, index) => ({ id: `m${index}`, getBoundingClientRect: () => ({ top, bottom: top + height }) }));
const idOf = (row: unknown) => (row as { id: string }).id;

test('the row read is the first whose bottom is below the list\'s top, with its offset; the search measures only a few rows', () => {
  let measured = 0;
  const rows = Array.from({ length: 1000 }, (_, index) => ({ id: `m${index}`, getBoundingClientRect: () => { measured += 1; return { top: index * 40 - 20_000, bottom: index * 40 - 19_960 }; } }));
  const place = readingPlace(0, rows, idOf);
  assert.deepEqual(place, { id: 'm500', offset: 0 });
  assert.ok(measured < 40, `measured ${measured} rows`);
  assert.deepEqual(readingPlace(100, rowsAt([0, 50, 90, 140]), idOf), { id: 'm2', offset: -10 }, 'm1 ends at 90, above the top; m2 ends at 130');
  assert.equal(readingPlace(1000, rowsAt([0, 50]), idOf), null, 'nothing below the top');
});

test('a card above the row read went away: scroll back by the height it took; nothing moved: nothing', () => {
  const before = { id: 'm3', offset: 10 };
  // The card (120 high) above m3 left; m3 now starts 120 higher.
  assert.equal(steadyBy(0, before, { getBoundingClientRect: () => ({ top: -110, bottom: -70 }) }), -120);
  assert.equal(steadyBy(0, before, { getBoundingClientRect: () => ({ top: 10, bottom: 50 }) }), 0);
  assert.equal(steadyBy(0, before, { getBoundingClientRect: () => ({ top: 10.4, bottom: 50 }) }), 0, 'under a pixel is rounding');
  assert.equal(steadyBy(0, before, null), 0, 'the row is gone');
});

test('the placement key changes only when a card sits under another message than its own', () => {
  const card = { id: 'c' };
  assert.equal(placementKey(new Map([['ask', [{ sourceId: 'ask', action: card }]]])), '');
  assert.equal(placementKey(new Map([['reply', [{ sourceId: 'ask', action: card }]]])), 'c>reply');
});
