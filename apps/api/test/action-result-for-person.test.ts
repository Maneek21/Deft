import assert from 'node:assert/strict';
import { test } from 'node:test';
import { actionResultForPerson, documentTextParamsForViewer, receiptForViewer } from '../src/lib/document-draft-params.js';

const saved = { id: 'task', comment_id: 'item', updated_at: 'today', notices: ['sent'] };
const fields = { status: 'todo', allowed_next_statuses: ['done'], title: 'Plan', due_date: null, priority: 'p2', assignee_id: 'member' };
const task = Object.freeze({ ...saved, ...fields });

test('task_update shows the requested fields and the outcome', () => {
  assert.deepEqual(actionResultForPerson('task_update', { patch: { comment: 'Ready' }, ...fields }, task), saved);
  assert.deepEqual(actionResultForPerson('task_update', { patch: { status: 'todo' } }, task),
    { ...saved, status: 'todo', allowed_next_statuses: ['done'] });
  assert.deepEqual(actionResultForPerson('task_update', { patch: { due_date: null, title: 'Plan' } }, task), { ...saved, due_date: null, title: 'Plan' });
  assert.deepEqual(actionResultForPerson('task_update', { patch: fields }, task), task);
});

test('a request without a patch, and a task comment, name no field', () => {
  for (const patch of [undefined, null, 'Plan', [fields]]) assert.deepEqual(actionResultForPerson('task_update', { ...fields, patch }, task), saved);
  assert.deepEqual(actionResultForPerson('add_task_comment', { ...fields, comment: 'Ready', patch: fields }, task), saved);
});

test('wiki_update keeps the page reference and the requested fields', () => {
  const page = { page_id: 'page', version: 2, changed_fields: ['content'] };
  const names = { title: 'Plan', type: 'fact', scope: 'space' };
  const result = { ...page, ...names, slug: 'plan' };
  assert.deepEqual(actionResultForPerson('wiki_update', { patch: { content: 'Revised' } }, result), page);
  assert.deepEqual(actionResultForPerson('wiki_update', { slug: 'plan', patch: names }, result), result);
  assert.deepEqual(actionResultForPerson('wiki_update', { page_id: 'page', slug: 'other', patch: names }, result), { ...page, ...names });
  assert.deepEqual(actionResultForPerson('wiki_update', { ...names, patch: { slug: 'plan' } }, result), page);
});

test('task_create includes the project name when supplied', () => {
  const result = { project_id: 'p', title: 'Plan', project_name: 'Port' };
  assert.deepEqual(actionResultForPerson('task_create', { project_id: 'p' }, result), { project_id: 'p', title: 'Plan' });
  assert.deepEqual(actionResultForPerson('task_create', { project_name: 'Port' }, result), result);
});

test('a field that came out otherwise than asked is left to the task or page', () => {
  const day = '2030-04-05T12:00:00.000Z';
  const dated = { ...task, due_date: day };
  for (const other of [null, '', 0, 'Other']) {
    const patch = { title: other, status: other, priority: other, assignee_id: other, due_date: other };
    assert.deepEqual(actionResultForPerson('task_update', { patch }, dated), saved);
    assert.deepEqual(actionResultForPerson('wiki_update', { slug: other, patch: { title: other, type: other, scope: other } },
      { page_id: 'page', title: 'Plan', slug: 'plan', type: 'fact', scope: 'org' }), { page_id: 'page' });
    assert.deepEqual(actionResultForPerson('task_create', { project_name: other }, { id: 'task', project_name: 'Port' }), { id: 'task' });
  }
  for (const asked of [day, '2030-04-05T17:30:00+05:30']) {
    assert.deepEqual(actionResultForPerson('task_update', { patch: { due_date: asked } }, dated), { ...saved, due_date: day });
  }
  for (const asked of [undefined, { toString: null }, [day], new Date(day).getTime(), true, 'soon']) {
    assert.deepEqual(actionResultForPerson('task_update', { patch: { due_date: asked } }, dated), saved);
  }
});

test('who was not notified is said to the agent', () => {
  for (const action of ['task_update', 'task_create', 'wiki_update', 'wiki_create', 'message_post', 'create_task', 'edit_document', 'note_to_wiki']) {
    const row = { action, params: {}, result: { ...saved, skipped_mention_names: ['Ana'] } };
    assert.deepEqual(documentTextParamsForViewer(row, 'member').result, saved);
    assert.equal(documentTextParamsForViewer(row, 'member', 'agent').result, row.result);
    assert.deepEqual(receiptForViewer({ action_name: action, action_params_json: {}, result_json: row.result }).result_json, saved);
  }
  const linked = { task_id: 'task', linked_record: { resource_id: 'record', title: 'Plan' }, skipped_mention_names: ['Ana'] };
  assert.deepEqual(receiptForViewer({ action_name: 'create_task', action_params_json: {}, result_json: linked }).result_json,
    { task_id: 'task', linked_record: { resource_id: 'record' } });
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

test('the text of a Knowledge page stands on a request only when the request changed it', () => {
  const page = { content: 'First words', version: 1 };
  const shown = (content: string, after?: { content: string; version: number }) => {
    const row = { action: 'wiki_write', params: { slug: 'notes', content }, before_state: page, ...(after ? { after_state: after } : {}) };
    const { before_state, after_state } = documentTextParamsForViewer(row, 'member') as { before_state: unknown; after_state?: unknown };
    return [before_state, after_state];
  };
  assert.deepEqual(shown('New words', { content: 'New words', version: 2 }), [page, { content: 'New words', version: 2 }]);
  assert.deepEqual(shown('New words'), [page, undefined], 'before the decision as well');
  assert.deepEqual(shown('   ', { content: 'First words', version: 2 }), [{ version: 1 }, { version: 2 }], 'blank text, the page as it was');
  assert.deepEqual(shown('   '), [{ version: 1 }, undefined]);
  assert.deepEqual(shown('', { content: 'First words', version: 2 }), [{ version: 1 }, { version: 2 }], 'no text asked for');
  assert.deepEqual(shown('   ', { content: '   ', version: 2 }), [page, { content: '   ', version: 2 }], 'the page was cleared');
});
