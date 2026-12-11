import assert from 'node:assert/strict';
import test from 'node:test';
import { parseTaskRefs, taskBranchName, TASK_BRANCH_SLUG_MAX } from '../src/task-refs.js';

// "Copy branch name" on the task page: PREFIX-N-short-slug. The GitHub sync reads a merged PR's branch with the same
// parseTaskRefs it uses on the title and body, so a branch named this way closes exactly its own task.

test('a branch name is the task key, then the title as a short lowercase slug', () => {
  assert.equal(taskBranchName('REF', 12, 'Repaint the hull before launch'), 'REF-12-repaint-the-hull-before-launch');
  assert.equal(taskBranchName('DEFT', 7, '  Fix: login page (Safari) — again!  '), 'DEFT-7-fix-login-page-safari-again');
  assert.equal(taskBranchName('ops', 3, 'Rotate keys'), 'OPS-3-rotate-keys', 'the prefix is the project key, upper case');
});

test('accents become their plain letters; anything else outside a-z and 0-9 is a word break', () => {
  assert.equal(taskBranchName('REF', 1, 'Café menü für Zoë'), 'REF-1-cafe-menu-fur-zoe');
  assert.equal(taskBranchName('REF', 2, 'snake_case and dots.v2/path\\x'), 'REF-2-snake-case-and-dots-v2-path-x');
  assert.equal(taskBranchName('REF', 3, 'Ship 2.0 🚀 now'), 'REF-3-ship-2-0-now');
});

test('a title with nothing to keep gives the task key alone', () => {
  for (const title of ['', '   ', '🚀🚀', '日本語のタスク', '---', '!!!']) {
    assert.equal(taskBranchName('REF', 9, title), 'REF-9', JSON.stringify(title));
  }
});

test('a long title is cut at a word boundary; one very long word is cut to the limit', () => {
  const name = taskBranchName('REF', 4, 'Move every invoice template into the new shared document store for finance');
  const slug = name.slice('REF-4-'.length);
  assert.ok(slug.length <= TASK_BRANCH_SLUG_MAX, slug);
  assert.equal(slug, 'move-every-invoice-template-into-the-new');
  assert.ok(!slug.endsWith('-'));
  const long = taskBranchName('REF', 5, 'a'.repeat(200) + ' tail');
  assert.equal(long, `REF-5-${'a'.repeat(TASK_BRANCH_SLUG_MAX)}`);
});

test('a project key with characters a branch cannot carry keeps only its letters and digits', () => {
  assert.equal(taskBranchName('R&D', 8, 'Bench test'), 'RD-8-bench-test');
  assert.equal(taskBranchName('A B', 8, 'x'), 'AB-8-x');
  assert.equal(taskBranchName('~^:', 8, 'Bench test'), 'task-8-bench-test', 'no usable key: a plain task branch');
});

test('a branch name holds only characters git allows in a branch, and never "..", "@{" or a trailing "."', () => {
  const titles = ['Fix ../../etc', 'a..b', 'end.', 'x@{1}', 'lock.lock', 'tab\there', 'nul\u0000byte', 'ctl\u007fdel'];
  for (const title of titles) {
    const name = taskBranchName('REF', 6, title);
    assert.match(name, /^[A-Za-z0-9-]+$/, `${JSON.stringify(title)} gave ${name}`);
    assert.ok(!name.endsWith('-'));
  }
});

test('the sync reads back exactly the task the branch was named for, whatever its title says', () => {
  const titles = [
    'Repaint the hull', 'Follow up on DEFT-42 and OPS-9', 'UTF-8 handling', 'ABC-12', 'Port X-1 to Y-2',
    'a'.repeat(300), '', 'Q3-2026 planning', 'REF-99',
  ];
  for (const title of titles) {
    const name = taskBranchName('REF', 12, title);
    assert.deepEqual(parseTaskRefs(name), [{ prefix: 'REF', number: 12 }], `${JSON.stringify(title)} gave ${name}`);
    assert.deepEqual(parseTaskRefs(`feature/${name}`), [{ prefix: 'REF', number: 12 }]);
  }
});

test('parseTaskRefs still reads titles and bodies as before', () => {
  assert.deepEqual(parseTaskRefs('Fixes DEFT-42 and OPS-9, DEFT-42 again'), [
    { prefix: 'DEFT', number: 42 }, { prefix: 'OPS', number: 9 },
  ]);
  assert.deepEqual(parseTaskRefs('lowercase deft-42 and https://x.test/path/DEFT42'), []);
  assert.deepEqual(parseTaskRefs(null), []);
  assert.deepEqual(parseTaskRefs(''), []);
});
