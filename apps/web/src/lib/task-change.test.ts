import assert from 'node:assert/strict';
import test from 'node:test';
import { PAUSED_WRITE_MESSAGE } from './paused-notice';
import { mayBeSaved, sendTaskChange, taskRefusalText } from './task-change';

const answer = (status: number, body: unknown) => sendTaskChange(async () => new Response(JSON.stringify(body), { status }));

test('a refused status says where the task stands and where it can go, in the words of the screen', () => {
  assert.equal(taskRefusalText(400, {
    error: 'Invalid status transition', code: 'INVALID_TRANSITION',
    current_status: 'todo', requested_status: 'in_review', allowed_next_statuses: ['in_progress', 'done', 'cancelled'],
  }), "A task in To Do can't go straight to In Review. It can go to In Progress, Done or Cancelled.");
  assert.doesNotMatch(taskRefusalText(400, { error: 'Cannot move every selected task to in_review', code: 'INVALID_STATUS_TRANSITION' }), /in_review/);
});

test('any other refusal keeps the sentence of the server, and a failure says to try again', () => {
  assert.equal(taskRefusalText(403, { error: "This agent is personal to Mara", code: 'FORBIDDEN' }), 'This agent is personal to Mara.');
  assert.equal(taskRefusalText(409, { error: 'Ask Mara. Then try.', code: 'X' }), 'Ask Mara. Then try.');
  for (const [status, body] of [[500, { error: 'Failed to update task', code: 'INTERNAL_ERROR' }], [400, { error: 'Invalid input' }], [502, null]] as const) {
    assert.equal(taskRefusalText(status, body), 'The server could not do it. Try again.');
  }
});

test('a change without a connection is not saved, and one the server holds already is no refusal', async () => {
  assert.deepEqual(await sendTaskChange(async () => { throw new TypeError('Failed to fetch'); }),
    { ok: false, status: 0, code: '', reason: 'Check your connection and try again.' });
  const same = await answer(400, { error: 'No fields to update', code: 'NO_CHANGE' });
  assert.equal(same.ok === false && same.unchanged, true);
  assert.deepEqual(await answer(200, { id: 't1' }), { ok: true, data: { id: 't1' } });
});

test('a 503 PAUSED task refusal keeps the calm paused reason instead of a generic server error', async () => {
  assert.equal(taskRefusalText(503, { code: 'PAUSED', error: PAUSED_WRITE_MESSAGE }), PAUSED_WRITE_MESSAGE);
  const refused = await answer(503, { code: 'PAUSED', error: PAUSED_WRITE_MESSAGE });
  assert.deepEqual(refused, {
    ok: false, status: 503, code: 'PAUSED', reason: PAUSED_WRITE_MESSAGE, error: PAUSED_WRITE_MESSAGE,
  });
  // Nothing was done, so a later save replaces no value of this one. Without an answer that is not known.
  assert.equal(mayBeSaved({ status: 503, code: 'PAUSED' }), false);
  assert.equal(mayBeSaved({ status: 409, code: 'FIELD_CHANGED' }), false);
  assert.equal(mayBeSaved({ status: 502, code: '' }), true);
  assert.equal(mayBeSaved({ status: 0 }), true);
});
