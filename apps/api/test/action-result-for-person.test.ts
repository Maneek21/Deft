import assert from 'node:assert/strict';
import { test } from 'node:test';
import { actionResultForPerson, documentTextParamsForViewer, receiptForViewer } from '../src/lib/document-draft-params.js';

const saved = { id: 'task', comment_id: 'item', updated_at: 'today', notices: ['sent'] };
const fields = { status: 'todo', allowed_next_statuses: ['done'], title: 'Plan', due_date: null, priority: 'p2', assignee_id: 'member' };
const task = Object.freeze({ ...saved, ...fields });

for (const action of ['task_update', 'add_task_comment']) {
  test(`${action} shows the requested fields and the outcome`, () => {
    assert.deepEqual(actionResultForPerson(action, { patch: { comment: 'Ready' }, title: 'Other' }, task), saved);
    assert.deepEqual(actionResultForPerson(action, { patch: { status: 'todo' } }, task),
      { ...saved, status: 'todo', allowed_next_statuses: ['done'] });
    assert.deepEqual(actionResultForPerson(action, { due_date: null, title: 'Plan' }, task), { ...saved, due_date: null, title: 'Plan' });
    assert.deepEqual(actionResultForPerson(action, { patch: fields }, task), task);
  });
}

test('wiki_update keeps the page reference and the requested fields', () => {
  const page = { page_id: 'page', version: 2, changed_fields: ['content'] };
  const names = { title: 'Plan', type: 'fact', scope: 'space' };
  const result = { ...page, ...names, slug: 'plan' };
  assert.deepEqual(actionResultForPerson('wiki_update', { patch: { content: 'Revised' } }, result), page);
  assert.deepEqual(actionResultForPerson('wiki_update', { slug: 'plan', patch: names }, result), result);
  assert.deepEqual(actionResultForPerson('wiki_update', { page_id: 'page', slug: 'other', patch: names }, result), { ...page, ...names });
  assert.deepEqual(actionResultForPerson('wiki_update', { title: 'Plan' }, result), { ...page, title: 'Plan' });
});

test('task_create includes the project name when supplied', () => {
  const result = { project_id: 'p', title: 'Plan', project_name: 'Port' };
  assert.deepEqual(actionResultForPerson('task_create', { project_id: 'p' }, result), { project_id: 'p', title: 'Plan' });
  assert.deepEqual(actionResultForPerson('task_create', { project_name: 'Port' }, result), result);
});

test('what the server compares a proposal with is not part of the card', () => {
  const before = (state: object) => documentTextParamsForViewer({ action: 'task_update', params: {}, before_state: state }, 'member').before_state;
  assert.equal(before({ task_basis: { title: 'Plan' } }), null);
  assert.deepEqual(before({ wiki_proposal_target: { v: 1, slug: 'plan' }, asked_in: ['room'], status: 'todo' }), { status: 'todo' });
  assert.deepEqual(before({ status: 'todo' }), { status: 'todo' });
});

test('other actions and non-record results are unchanged', () => {
  assert.equal(actionResultForPerson('create_task', {}, task), task);
  for (const result of [null, undefined, 'ready', false, 0, [task]]) {
    assert.equal(actionResultForPerson('task_update', {}, result), result);
  }
});

test('an action with an error and its receipt follow the same request for a person', () => {
  const row = { action: 'task_update', params: { patch: { priority: 'p2' } }, result: task, error: 'Incomplete' };
  const receipt = { action_name: row.action, action_params_json: row.params, result_json: task };
  const expected = { ...saved, priority: 'p2' };
  assert.deepEqual([documentTextParamsForViewer(row, 'member').result, receiptForViewer(receipt).result_json], [expected, expected]);
  assert.equal(documentTextParamsForViewer(row, 'member', 'agent'), row);
  assert.equal(receipt.result_json, task);
});
