import test from 'node:test';
import assert from 'node:assert/strict';
import { changedParts } from '@deft/shared/knowledge-changes';

test('the activity of Knowledge says in words what a change touched', () => {
  assert.equal(changedParts(['content', 'previous_content', 'version']), 'Changed: text');
  assert.equal(changedParts(['title', 'scope', 'space_id', 'version']), 'Changed: title, who can read it, channel');
  assert.equal(changedParts(['some_new_field']), 'Changed: some new field');
  // Only its links were set, or nothing at all: the log names no field.
  assert.equal(changedParts([]), 'Page saved');
  assert.equal(changedParts(['content', 'origin_space_id', 'origin_message_id']), 'Changed: text', 'as a tool logs it');
});
