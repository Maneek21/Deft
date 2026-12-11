import assert from 'node:assert/strict';
import test from 'node:test';
import { branchNameKey } from './copy-branch-name-button';

// The branch name uses the task's own project key. The page's key belongs to the project on screen, and a task opened
// from another project (a dependency, a link) keeps the page's key until the page catches up: a branch named with it
// would close another project's task with the same number.
test('the branch name key is the task\'s own project key, before the page\'s', () => {
  assert.equal(branchNameKey('OPS', 'REF'), 'OPS');
  assert.equal(branchNameKey(null, 'REF'), 'REF');
  assert.equal(branchNameKey(undefined, 'REF'), 'REF');
  assert.equal(branchNameKey('', 'REF'), 'REF');
  assert.equal(branchNameKey('OPS', ''), 'OPS');
  assert.equal(branchNameKey(null, null), '');
});
