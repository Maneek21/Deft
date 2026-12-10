import { test } from 'node:test';
import assert from 'node:assert/strict';
import { proposalOrder, type ProposalChange } from '../src/proposal-order.js';

const added = (block_id: string, previous_block_id: string | null): ProposalChange => ({ block_id, removed: false, previous_block_id });
const changed = added;
const removed = (block_id: string): ProposalChange => ({ block_id, removed: true, previous_block_id: null });

test('a new first block goes in before every other block', () => {
  assert.deepEqual(proposalOrder(['A', 'B'], [added('N', null)], ['N']), ['N', 'A', 'B']);
});

test('a new block goes in after the existing block before it', () => {
  assert.deepEqual(proposalOrder(['A', 'B', 'C'], [added('N', 'B')], ['N']), ['A', 'B', 'N', 'C']);
});

test('the A/Z/X case: a new block after another new block follows it, whatever the review order', () => {
  // Insert X after A, then replace A with "A + Z": the proposed order is A, Z, X, B, but the review lists X before Z.
  const changes = [added('X', 'Z'), changed('A', null), added('Z', 'A')];
  assert.deepEqual(proposalOrder(['A', 'B'], changes, ['X', 'A', 'Z']), ['A', 'Z', 'X', 'B']);
});

test('the A/Z/X case: X alone, whose previous Z is neither there nor going in, goes to the end', () => {
  const changes = [added('X', 'Z'), changed('A', null), added('Z', 'A')];
  assert.deepEqual(proposalOrder(['A', 'B'], changes, ['X']), ['A', 'B', 'X']);
});

test('a removed block is dropped, and one already gone counts with nothing to do', () => {
  assert.deepEqual(proposalOrder(['A', 'B', 'C'], [removed('B'), removed('Q')], ['B', 'Q']), ['A', 'C']);
});

test('a changed block missing from the current document goes in after its previous block', () => {
  assert.deepEqual(proposalOrder(['A', 'C'], [changed('B', 'A')], ['B']), ['A', 'B', 'C']);
});

test('unselected changes and ids the review does not list change nothing; unchanged blocks keep their order', () => {
  const changes = [added('N', 'A'), removed('B')];
  assert.deepEqual(proposalOrder(['A', 'B', 'C'], changes, []), ['A', 'B', 'C']);
  assert.deepEqual(proposalOrder(['A', 'B', 'C'], changes, ['C', 'unknown']), ['A', 'B', 'C']);
  assert.deepEqual(proposalOrder(['A', 'B', 'C'], changes, ['B', 'B']), ['A', 'C']);
});

test('the inputs are not changed', () => {
  const current = ['A', 'B'];
  const changes = [added('N', 'A')];
  const selected = ['N'];
  proposalOrder(current, changes, selected);
  assert.deepEqual(current, ['A', 'B']);
  assert.deepEqual(changes, [added('N', 'A')]);
  assert.deepEqual(selected, ['N']);
});
