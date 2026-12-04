import assert from 'node:assert/strict';
import test from 'node:test';
import { authorshipLine, creditedNames, writerName } from './document-authorship';

// Who wrote what (S6): ids from S5's routes, named through the viewer's members list only.

const names = new Map([['maya', 'Maya Chen'], ['sam', 'Sam Lee'], ['defty', 'Defty']]);
const at = () => '2 hours ago';

test('a person reads by name; an agent edit reads as the asker via the agent', () => {
  assert.deepEqual(writerName({ user_id: 'maya', agent_user_id: null }, names), { text: 'Maya Chen', agent: false });
  assert.deepEqual(writerName({ user_id: 'sam', agent_user_id: 'defty' }, names), { text: 'Sam Lee via Defty', agent: true });
  assert.deepEqual(writerName({ user_id: null, agent_user_id: 'defty' }, names), { text: 'Defty', agent: true });
  assert.deepEqual(writerName({ user_id: 'defty', agent_user_id: 'defty' }, names), { text: 'Defty', agent: true });
});

test('someone the viewer may not see is never named and never shown by id', () => {
  assert.equal(writerName({ user_id: 'hidden-id', agent_user_id: null }, names).text, 'A collaborator');
  assert.equal(writerName({ user_id: 'hidden-id', agent_user_id: 'defty' }, names).text, 'A collaborator via Defty');
  assert.equal(writerName({ user_id: null, agent_user_id: null }, names).text, 'A collaborator');
  assert.equal(writerName(null, names).text, 'A collaborator');
});

test('the hover line names who wrote the block and who changed it last', () => {
  assert.equal(
    authorshipLine({ created_by: { user_id: 'maya', agent_user_id: null }, last_by: { user_id: 'sam', agent_user_id: 'defty' }, last_at: '2026-12-04T10:00:00Z' }, names, at),
    'Written by Maya Chen, 2 hours ago · Last changed by Sam Lee via Defty',
  );
  assert.equal(
    authorshipLine({ created_by: null, last_by: { user_id: 'maya', agent_user_id: null }, last_at: '2026-12-04T10:00:00Z' }, names, at),
    'Last changed by Maya Chen, 2 hours ago',
  );
});

test('a change credited to the same writer twice names them once', () => {
  assert.deepEqual(creditedNames([
    { user_id: 'maya', agent_user_id: null }, { user_id: 'sam', agent_user_id: 'defty' }, { user_id: 'maya', agent_user_id: null },
  ], names), [{ text: 'Maya Chen', agent: false }, { text: 'Sam Lee via Defty', agent: true }]);
});
