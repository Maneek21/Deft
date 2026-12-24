import assert from 'node:assert/strict';
import test from 'node:test';
import { loadTaskReviewLabels, taskIdFields, taskKeyFields, taskReviewAssignmentLines, taskReviewDisplayParams, taskReviewTargets, type TaskReviewLabels } from './agent-task-review-labels';
import { getAgentActionPresentation } from './agent-action-presentation';

const member = '11111111-1111-4111-8111-111111111111';
const project = '22222222-2222-4222-8222-222222222222';
const response = (value: unknown, ok = true) => ({ ok, json: async () => value });
const deferred = <T>() => { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done; }); return { promise, resolve }; };

test('canonical IDs resolve through the existing scoped endpoints; repeated subtask targets are deduplicated and immutable params survive', async () => {
  const params = { assignee_id: member, project_id: project, assignee_name: 'Unverified name', project_name: 'Unverified project', subtasks: [{ assignee_id: member }] };
  const original = structuredClone(params), paths: string[] = [], seen: TaskReviewLabels[] = [];
  const lookup = loadTaskReviewLabels({ key: 'session/action/targets', targets: taskReviewTargets(params), current: () => true,
    request: async path => { paths.push(path); return response(path.includes('/members/') ? { id: member, name: 'Noah Chen' } : { id: project, name: 'Northstar', is_deleted: false }); }, publish: value => seen.push(value) });
  await lookup.finished;
  assert.deepEqual(paths, [`/api/members/${member}`, `/api/projects/${project}`]);
  assert.equal(taskReviewAssignmentLines(params, seen[0]), `Assignee: Noah Chen (ID: ${member})\nProject: Northstar (ID: ${project})`);
  const pendingPresentation = getAgentActionPresentation({ action: 'task_create', params: taskReviewDisplayParams(params) });
  assert.ok(!JSON.stringify(pendingPresentation).includes('Unverified'));
  const resolvedPresentation = getAgentActionPresentation({ action: 'task_create', params: taskReviewDisplayParams(params, seen[0]) });
  assert.ok(JSON.stringify(resolvedPresentation).includes('Noah Chen'));
  assert.ok(JSON.stringify(resolvedPresentation).includes('Northstar'));
  assert.deepEqual(params, original);
});

test('delayed responses from an earlier action, target or session cannot publish after cleanup', async () => {
  for (const key of ['old-action', 'old-target', 'old-session']) {
    const held = deferred<ReturnType<typeof response>>(), seen: TaskReviewLabels[] = []; let signal!: AbortSignal;
    const lookup = loadTaskReviewLabels({ key, targets: [{ kind: 'members', id: member }], current: () => true,
      request: async (_path, options) => { signal = options.signal; return held.promise; }, publish: value => seen.push(value) });
    lookup.dispose(); held.resolve(response({ id: member, name: 'Old result' })); await lookup.finished;
    assert.equal(signal.aborted, true); assert.deepEqual(seen, []);
  }
});

test('a session change during JSON decoding drops the queued result without needing a render first', async () => {
  const held = deferred<unknown>(), seen: TaskReviewLabels[] = []; let current = true;
  const lookup = loadTaskReviewLabels({ key: 'old', targets: [{ kind: 'members', id: member }], current: () => current,
    request: async () => ({ ok: true, json: () => held.promise }), publish: value => seen.push(value) });
  await Promise.resolve(); current = false; held.resolve({ id: member, name: 'Old result' }); await lookup.finished;
  assert.deepEqual(seen, []);
});

test('unavailable, mismatched and deleted labels preserve exact IDs and never substitute proposal-supplied names', async () => {
  for (const value of [null, { id: project, name: 'Wrong identity' }, { id: member, name: 'Inactive', is_active: false }]) {
    const seen: TaskReviewLabels[] = [];
    await loadTaskReviewLabels({ key: 'current', targets: [{ kind: 'members', id: member }], current: () => true,
      request: async () => response(value, value !== null), publish: item => seen.push(item) }).finished;
    assert.equal(taskReviewAssignmentLines({ assignee_id: member, assignee_name: 'Unverified' }, seen[0]), `Assignee: ID: ${member}`);
  }
  const seen: TaskReviewLabels[] = [];
  await loadTaskReviewLabels({ key: 'current', targets: [{ kind: 'projects', id: project }], current: () => true,
    request: async () => response({ id: project, name: 'Deleted', is_deleted: true }), publish: value => seen.push(value) }).finished;
  assert.equal(taskReviewAssignmentLines({ project_id: project }, seen[0]), `Project: ID: ${project}`);
});

const task = '986c32e8-6818-4c7a-90e3-20a616df5f3d', other = '33333333-3333-4333-8333-333333333333';

test('every field of an action that holds a task by its raw id is found, and nothing that only looks like one', () => {
  const found = (action: string, params: Record<string, unknown>) => taskIdFields({ action, params }).map((field) => `${field.key} ${field.id}`);
  assert.deepEqual(found('task_update', { task_id: task, patch: { comment: 'x', parent_task_id: other } }), [`task_id ${task}`, `parent_task_id ${other}`]);
  assert.deepEqual(found('add_task_comment', { id: task }), [`id ${task}`]);
  assert.deepEqual(found('comment_on_task', { task_identifier: task }), [`task_identifier ${task}`]);
  assert.deepEqual(found('add_dependency', { source_task_identifier: task, target_task_id: other }), [`source_task_identifier ${task}`, `target_task_id ${other}`]);
  assert.deepEqual(found('link_decision_to_tasks', { task_ids: [task, 'BCN-2', other], requester_visible_task_ids: [task] }), [`task_ids ${task}`, `task_ids ${other}`], 'each task once');
  assert.deepEqual(found('create_plan', { steps: [{ id: other, params: { task_identifier: task } }] }), [`task_identifier ${task}`]);
  assert.deepEqual(found('task_update', { task_id: 'BCN-11' }), [], 'a key says which task it is');
  // An App's own fields, and what a connected tool is sent, are not Deft's tasks.
  assert.deepEqual(found('module_record_update', { record_id: task, patch: { task_id: task } }), []);
  assert.deepEqual(found('mcp__tracker__comment', { task_id: task }), []);
  assert.deepEqual(taskIdFields({ action: 'update', connected_tool: true, params: { task_id: task } }), []);
  assert.deepEqual(taskIdFields({ action: 'comment_on_task', content_redacted: true, params: { task_id: task } }), []);
});

test('a task is named by its key and title through its own endpoint; refused, failed, deleted or another one it has no name', async () => {
  const load = async (request: (path: string) => Promise<ReturnType<typeof response>>) => {
    const seen: TaskReviewLabels[] = [];
    await loadTaskReviewLabels({ key: 'k', targets: [{ kind: 'tasks', id: task }], current: () => true, request, publish: (value) => seen.push(value) }).finished;
    return seen[0]?.names;
  };
  const row = { id: task, number: 11, project_prefix: 'BCN', title: ' Press  embargo\nlist ', is_deleted: false };
  const paths: string[] = [];
  assert.deepEqual(await load(async (path) => { paths.push(path); return response(row); }), { [`tasks:${task}`]: 'BCN-11 "Press embargo list"' });
  assert.deepEqual(paths, [`/api/tasks/${task}`]);
  for (const value of [{ ...row, id: other }, { ...row, is_deleted: true }, { ...row, number: null }, { ...row, project_prefix: '' }, null]) assert.deepEqual(await load(async () => response(value)), {});
  assert.deepEqual(await load(async () => response({ error: 'Task not found', code: 'NOT_FOUND' }, false)), {});
  assert.deepEqual(await load(async () => { throw new TypeError('network'); }), {});
  // A bulk change holds up to 50 tasks.
  const many = Array.from({ length: 60 }, (_, i) => ({ kind: 'tasks' as const, id: `${String(i).padStart(8, '0')}-3333-4333-8333-333333333333` })), asked: string[] = [];
  await loadTaskReviewLabels({ key: 'k', targets: many, current: () => true, request: async (path) => { asked.push(path); return response(null, false); }, publish: () => undefined }).finished;
  assert.equal(asked.length, 50);
});

test('every task an action names by its key is found, each once, and not what a connected tool or an App calls a task', () => {
  const found = (action: string, params: Record<string, unknown>) => taskKeyFields({ action, params }).map((field) => `${field.key} ${field.id}`);
  assert.deepEqual(found('set_priority', { task_identifier: 'BCN-17', priority: 'p1' }), ['task_identifier BCN-17']);
  assert.deepEqual(found('delete_task', { id: 'BCN-17' }), ['id BCN-17']);
  assert.deepEqual(found('bulk_update_tasks', { task_identifiers: ['BCN-1', 'R9G-2', 'BCN-1', task], updates: { status: 'done' } }), ['task_identifiers BCN-1', 'task_identifiers R9G-2']);
  assert.deepEqual(found('add_dependency', { source_task_identifier: 'BCN-1', target_task_identifier: 'BCN-2' }), ['source_task_identifier BCN-1', 'target_task_identifier BCN-2']);
  assert.deepEqual(found('create_task', { title: 'BCN-3', description: 'After BCN-4' }), [], 'words are not a field that names a task');
  assert.deepEqual(found('module_record_update', { patch: { task_id: 'BCN-1' } }), []);
  assert.deepEqual(found('mcp__tracker__comment', { task_id: 'BCN-1' }), []);
  assert.deepEqual(taskKeyFields({ action: 'comment_on_task', content_withheld: true, params: { task_identifier: 'BCN-1' } }), []);
});

test('tasks named by key are read in one request; one that is not in the answer has no name', async () => {
  const load = async (answer: ReturnType<typeof response>) => {
    const seen: TaskReviewLabels[] = [], paths: string[] = [];
    await loadTaskReviewLabels({ key: 'k', targets: ['BCN-17', 'BCN-18', 'BCN-17'].map((id) => ({ kind: 'tasks' as const, id })), current: () => true,
      request: async (path) => { paths.push(path); return answer; }, publish: (value) => seen.push(value) }).finished;
    return { names: seen[0]?.names, paths };
  };
  const row = { id: task, number: 17, project_prefix: 'BCN', title: 'Test C' };
  assert.deepEqual(await load(response([row, { ...row, number: 99, title: 'Never asked for' }])), { names: { 'tasks:BCN-17': 'BCN-17 "Test C"' }, paths: ['/api/tasks/by-key?keys=BCN-17%2CBCN-18'] });
  for (const value of [response([]), response({ error: 'No' }, false), response(null)]) assert.deepEqual((await load(value)).names, {});
});

test('a key that starts with a digit, or is written in small letters, is looked up and named like any other', async () => {
  const params = { task_identifiers: ['9RC-1', 'bcn-17'] };
  assert.deepEqual(taskKeyFields({ action: 'bulk_update_tasks', params }).map(({ id }) => id), ['9RC-1', 'bcn-17']);
  assert.deepEqual(taskKeyFields({ action: 'set_priority', params: { task_identifier: '2026-12' } }), []);
  const paths: string[] = [], seen: TaskReviewLabels[] = [];
  await loadTaskReviewLabels({ key: 'k', targets: ['9RC-1', 'bcn-17'].map((id) => ({ kind: 'tasks' as const, id })), current: () => true, publish: (value) => seen.push(value),
    request: async (path) => { paths.push(path); return response([{ number: 1, project_prefix: '9RC', title: 'Badges' }, { number: 17, project_prefix: 'BCN', title: 'Test C' }]); } }).finished;
  assert.deepEqual(paths, ['/api/tasks/by-key?keys=9RC-1%2Cbcn-17']);
  assert.deepEqual(seen[0]?.names, { 'tasks:9RC-1': '9RC-1 "Badges"', 'tasks:bcn-17': 'BCN-17 "Test C"' });
});
