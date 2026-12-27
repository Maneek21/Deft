import test from 'node:test';
import assert from 'node:assert/strict';
import { changedParts } from '../lib/knowledge-activity';

test('the activity of Knowledge says in words what a change touched', () => {
  assert.equal(changedParts(['content', 'previous_content', 'version']), 'Changed: text');
  assert.equal(changedParts(['title', 'scope', 'space_id', 'version']), 'Changed: title, who can read it, channel');
  assert.equal(changedParts(['some_new_field']), 'Changed: some new field');
  // Only the links to other pages were set: the log names no field.
  assert.equal(changedParts([]), 'Changed: links to other pages');
});
