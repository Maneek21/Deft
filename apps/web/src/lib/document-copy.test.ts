import assert from 'node:assert/strict';
import test from 'node:test';
import { acceptLabel, changesCount, AGENT_EDIT_MODE_LABEL, AGENT_EDIT_MODE_DESCRIPTION } from './document-copy';

test('the primary accept label follows the selected count', () => {
  assert.equal(acceptLabel(3, 3), 'Accept all');
  assert.equal(acceptLabel(2, 3), 'Accept 2 of 3');
  assert.equal(acceptLabel(0, 3), 'Choose a change to accept');
});

test('change counts use singular and plural', () => {
  assert.equal(changesCount(1), '1 change');
  assert.equal(changesCount(2), '2 changes');
});

test('every agent edit mode has a description', () => {
  for (const mode of Object.keys(AGENT_EDIT_MODE_LABEL) as Array<keyof typeof AGENT_EDIT_MODE_LABEL>) {
    assert.ok(AGENT_EDIT_MODE_DESCRIPTION[mode]);
  }
});
