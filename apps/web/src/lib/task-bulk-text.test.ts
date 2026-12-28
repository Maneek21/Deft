import test from 'node:test';
import assert from 'node:assert/strict';
import { bulkChangeText, countedTasks } from './task-bulk-text';

test('a change of several tasks says how many changed, and how many stayed as they were', () => {
  const said = (changed: number) => `${countedTasks(changed)} moved to Done`;
  assert.equal(bulkChangeText(said, 3, 3), '3 tasks moved to Done');
  assert.equal(bulkChangeText(said, 1, 2), '1 task moved to Done. 1 stayed as it was.');
  assert.equal(bulkChangeText(said, 2, 5), '2 tasks moved to Done. 3 stayed as they were.');
  assert.equal(bulkChangeText(said, 0, 2), 'Nothing changed. The selected tasks stayed as they were.');
  assert.equal(bulkChangeText(said, 0, 1), 'Nothing changed. The selected task stayed as it was.');
});
