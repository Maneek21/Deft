import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';

import { createTaskBundle } from '../src/lib/task-bundle.js';
import {
  durabilityDatabaseUrl,
  setupDurabilityFixture,
  type DurabilityFixture,
} from './fixtures/agent-action-durability-fixture.js';

let f: DurabilityFixture;
const projectName = 'Delta';
const options = { skip: !durabilityDatabaseUrl };

before(async () => {
  if (options.skip) return;
  f = await setupDurabilityFixture('TP');
  await f.client.query('UPDATE projects SET name = $1 WHERE id = $2', [projectName, f.projectId]);
  await f.client.query(
    'INSERT INTO projects (id, org_id, name, prefix, lead_id) VALUES ($1, $2, $3, $4, $5)',
    [randomUUID(), f.orgId, 'Delta Plus', 'PLUS', f.requesterId],
  );
});

after(async () => {
  if (f) await f.teardown();
});

async function setProjectState(state: 'active' | 'archived' | 'deleted') {
  await f.client.query('UPDATE projects SET is_archived = $1, is_deleted = $2 WHERE id = $3',
    [state === 'archived', state === 'deleted', f.projectId]);
}

async function snapshot() {
  return (await f.client.query(
    `SELECT p.id, p.task_counter, count(t.id)::int AS tasks
       FROM projects p LEFT JOIN tasks t ON t.project_id = p.id
      WHERE p.org_id = $1 GROUP BY p.id ORDER BY p.id`, [f.orgId],
  )).rows;
}

async function approve(actionId: string) {
  const response = await f.as(f.requesterId, `/api/agent/actions/${actionId}/approve`, { method: 'POST' });
  assert.equal(response.status, 200);
  return await response.json() as { error?: string; result?: { task_id: string } };
}

for (const target of ['pinned ID', 'name'] as const) {
  for (const state of ['active', 'archived', 'deleted'] as const) {
    test(`task approval by ${target} with a similar project and target state ${state}`, options, async () => {
      await setProjectState('active');
      const params = {
        title: randomUUID(),
        project_name: target === 'name' ? 'DELTA' : 'Delta Plus',
        ...(target === 'pinned ID' ? { resolved_project_id: f.projectId } : {}),
        subtasks: [{ title: 'Follow up' }],
      };
      const actionId = await f.insertAction({ action: 'create_task', params, status: 'pending', executed: false });
      await setProjectState(state);
      const beforeApproval = await snapshot();
      const body = await approve(actionId);
      if (state === 'active') {
        assert.ok(body.result?.task_id);
        const task = await f.client.query('SELECT project_id FROM tasks WHERE id = $1', [body.result.task_id]);
        assert.equal(task.rows[0].project_id, f.projectId);
      } else {
        assert.equal(body.error, 'Project not found');
        assert.deepEqual(await snapshot(), beforeApproval);
      }
    });
  }
}

for (const state of ['archived', 'deleted'] as const) {
  test(`approval recovers a committed bundle after the project is ${state}`, options, async () => {
    await setProjectState('active');
    const params = { title: randomUUID(), project_name: projectName, subtasks: [{ title: 'Follow up' }] };
    const actionId = await f.insertAction({
      action: 'create_task', params, status: 'pending', executed: false,
      result: { lifecycle_state: 'failed', retryable: true }, error: 'post-commit failure',
    });
    const committed = await createTaskBundle({
      ...params, orgId: f.orgId, projectId: f.projectId, projectPrefix: f.prefix, createdBy: f.requesterId, actionId,
    });
    await setProjectState(state);
    const beforeApproval = await snapshot();
    assert.equal((await approve(actionId)).result?.task_id, committed.parent.id);
    assert.deepEqual(await snapshot(), beforeApproval);
  });
}

test('name-only approval accepts a unique partial name and refuses an ambiguous one', options, async () => {
  await setProjectState('active');
  const queue = (name: string) => f.insertAction({
    action: 'create_task', params: { title: randomUUID(), project_name: name }, status: 'pending', executed: false,
  });
  const unique = await queue('Plus');
  assert.ok((await approve(unique)).result?.task_id);
  const ambiguous = await queue('Delt');
  await setProjectState('archived');
  const beforeApproval = await snapshot();
  assert.equal((await approve(ambiguous)).error, 'Project not found');
  assert.deepEqual(await snapshot(), beforeApproval);
});
