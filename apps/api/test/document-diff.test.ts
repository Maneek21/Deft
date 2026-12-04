/**
 * The changes view's diff (plan Task S5; lib/document-diff.ts): top-level
 * blocks matched by id, and a word diff inside each changed block, written
 * here (no `diff` dependency) with a size cap. Pure: no database.
 *
 * Run:
 *   pnpm --filter @deft/api test test/document-diff.test.ts
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import type { JSONContent } from '../src/collab/persistence.js';
import { diffJson, diffWords, WORD_DIFF_MAX_CELLS, WORD_DIFF_TOTAL_CELLS } from '../src/lib/document-diff.js';

const p = (id: string, text: string): JSONContent => ({ type: 'paragraph', attrs: { id }, content: text ? [{ type: 'text', text }] : [] });
const doc = (...content: JSONContent[]): JSONContent => ({ type: 'doc', content });

test('diffJson reports added, removed, changed and moved blocks with word-level inline changes', () => {
  const before = doc(p('p1', 'The quick brown fox'), p('p2', 'Delete me'), p('p3', 'Stay'), p('p4', 'Move me'));
  const after = doc(p('p4', 'Move me'), p('p1', 'The quick red fox jumps'), p('p3', 'Stay'), p('p5', 'Brand new'));

  assert.deepEqual(diffJson(before, after), [
    { block_id: 'p4', change: 'moved', after_text: 'Move me' },
    {
      block_id: 'p1', change: 'changed', before_text: 'The quick brown fox', after_text: 'The quick red fox jumps',
      inline: [
        { op: 'eq', text: 'The quick ' },
        { op: 'del', text: 'brown' },
        { op: 'ins', text: 'red' },
        { op: 'eq', text: ' fox' },
        { op: 'ins', text: ' jumps' },
      ],
    },
    { block_id: 'p2', change: 'removed', before_text: 'Delete me' },
    { block_id: 'p5', change: 'added', after_text: 'Brand new' },
  ], 'in the new order, a removed block where it stood; an unchanged block (p3) is left out');

  // Identical content, nothing to report; a block that only moved and changed counts as changed.
  assert.deepEqual(diffJson(before, before), []);
  const movedAndChanged = diffJson(doc(p('a', 'one'), p('b', 'two')), doc(p('b', 'two!'), p('a', 'one')));
  assert.deepEqual(movedAndChanged.map((c) => [c.block_id, c.change]), [['b', 'changed']],
    'a reorder of two blocks reports the one that left the longest unchanged run, and a changed block once');

  // A change of attributes alone (a heading's level) is a change with no text change.
  const heading = (level: number): JSONContent => ({ type: 'heading', attrs: { id: 'h', level }, content: [{ type: 'text', text: 'Title' }] });
  const [levelChange] = diffJson(doc(heading(1)), doc(heading(2)));
  assert.equal(levelChange!.change, 'changed');
  assert.deepEqual(levelChange!.inline, [{ op: 'eq', text: 'Title' }]);

  // The word diff on its own: whitespace runs are tokens, changes merge into runs.
  assert.deepEqual(diffWords('a b c', 'a  c d'), [
    { op: 'eq', text: 'a' },
    { op: 'del', text: ' b ' },
    { op: 'ins', text: '  ' },
    { op: 'eq', text: 'c' },
    { op: 'ins', text: ' d' },
  ]);
  assert.deepEqual(diffWords('', 'new'), [{ op: 'ins', text: 'new' }]);
  assert.deepEqual(diffWords('same', 'same'), [{ op: 'eq', text: 'same' }]);
});

test('a changed block too large for the word diff gets its before and after text and no inline changes', () => {
  // 1,100 distinct words each side, differing at both ends, so nothing trims: about 4.8 million token pairs.
  const words = (prefix: string) => Array.from({ length: 1100 }, (_, i) => `${prefix}${i}`).join(' ');
  const beforeText = words('old');
  const afterText = words('new');
  const tokens = (s: string) => s.match(/\s+|[^\s]+/g)!.length;
  assert.ok(tokens(beforeText) * tokens(afterText) > WORD_DIFF_MAX_CELLS, 'the fixture is over the cap');

  assert.equal(diffWords(beforeText, afterText), null, 'over the cap, the word diff gives up');
  const [change] = diffJson(doc(p('big', beforeText)), doc(p('big', afterText)));
  assert.deepEqual(change, { block_id: 'big', change: 'changed', before_text: beforeText, after_text: afterText });

  // The common ends are trimmed before the cap is measured: a small edit in a long block still gets inline changes.
  const long = words('w');
  const edited = long.replace('w550', 'changed');
  const [small] = diffJson(doc(p('long', long)), doc(p('long', edited)));
  assert.ok(small!.inline, 'a small change in a long block is still diffed');
  assert.deepEqual(small!.inline!.filter((op) => op.op !== 'eq'), [{ op: 'del', text: 'w550' }, { op: 'ins', text: 'changed' }]);

  // One comparison has a budget across its blocks: 21 blocks just under the cap each, and the 21st is past it.
  const half = (prefix: string, block: number) => Array.from({ length: 500 }, (_, i) => `${prefix}${block}x${i}`).join(' ');
  const blocks = Array.from({ length: 21 }, (_, k) => k);
  assert.ok(tokens(half('a', 0)) ** 2 <= WORD_DIFF_MAX_CELLS && 20 * tokens(half('a', 0)) ** 2 <= WORD_DIFF_TOTAL_CELLS
    && 21 * tokens(half('a', 0)) ** 2 > WORD_DIFF_TOTAL_CELLS, 'the fixture spends the budget on the 21st block');
  const many = diffJson(doc(...blocks.map((k) => p(`b${k}`, half('a', k)))), doc(...blocks.map((k) => p(`b${k}`, half('z', k)))));
  assert.equal(many.length, 21);
  assert.ok(many.slice(0, 20).every((c) => c.inline), 'the first 20 changed blocks get inline changes');
  assert.equal(many[20]!.inline, undefined, 'past the budget, a changed block gets its texts only');
  assert.equal(many[20]!.after_text, half('z', 20));
});
