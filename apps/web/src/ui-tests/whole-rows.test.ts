import assert from 'node:assert/strict';
import test from 'node:test';
import { wholeRowHeight } from '../lib/editor/whole-rows';

test('a list of names ends below a whole row, and a list that fits keeps its own height', () => {
  assert.equal(wholeRowHeight([80, 132, 184, 236, 288, 368, 420], 420, 340), 288);
  assert.equal(wholeRowHeight([80, 132], 132, 340), null);
  assert.equal(wholeRowHeight([400], 400, 340), null, 'one row taller than the list scrolls');
});
