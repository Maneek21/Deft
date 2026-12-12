import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';

import { executeActionDirect, preflightPlanActionInput } from '../src/lib/agent-actions.js';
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
  return await response.json() as {
    error?: string;
    result?: {
      task_id: string;
      identifier: string;
      subtasks: { id: string; identifier: string; project_id: string }[];
    };
  };
}

async function propose(params: Record<string, unknown>) {
  const proposal = await executeActionDirect('create_task', params, f.orgId, f.requesterId, null, 'quick', { forceApproval: true });
  assert.equal(proposal.requiresApproval, true);
  return proposal.actionId;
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
      const actionId = await propose(params);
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

test('a proposal pins a unique partial name and refuses an ambiguous one', options, async () => {
  await setProjectState('active');
  const unique = await propose({ title: randomUUID(), project_name: 'Plus' });
  assert.ok((await approve(unique)).result?.task_id);
  const ambiguous = await propose({ title: randomUUID(), project_name: 'Delt' });
  await setProjectState('archived');
  const beforeApproval = await snapshot();
  assert.match((await approve(ambiguous)).error ?? '', /new proposal/i);
  assert.deepEqual(await snapshot(), beforeApproval);
});

async function renameProjects(original: string, other: string) {
  await f.client.query(
    'UPDATE projects SET name = CASE WHEN id = $1 THEN $2 ELSE $3 END WHERE org_id = $4',
    [f.projectId, original, other, f.orgId],
  );
}

test('a plan replay keeps the original step input while its approval stays pinned', options, async () => {
  await setProjectState('active');
  await renameProjects('Plum', 'Plum East');
  const input = { title: randomUUID(), project_name: 'Plum' };
  const step = await preflightPlanActionInput('create_task', { ...input }, f.orgId, f.requesterId);
  const pending = await propose({ ...step });
  await renameProjects('Orchard', 'Plum');
  const replay = await preflightPlanActionInput('create_task', { ...input }, f.orgId, f.requesterId, undefined, { replay: true });
  assert.deepEqual(replay, step);
  assert.ok((await approve(pending)).result?.identifier.startsWith(f.prefix + '-'));
});

for (const partial of [false, true]) {
  test(partial ? 'a new exact match cannot replace a unique partial target' : 'a rename cannot redirect approval to a partial match', options, async () => {
    await setProjectState('active');
    await renameProjects(partial ? 'Plum West' : 'Plum', partial ? 'East' : 'Plum East');
    const params = { title: randomUUID(), project_name: 'Plum' };
    const legacy = await f.insertAction({ action: 'create_task', params, status: 'pending', executed: false });
    const pending = await propose({ ...params });
    await renameProjects(partial ? 'Plum West' : 'Orchard', partial ? 'Plum' : 'Plum East');
    await setProjectState('archived');
    const beforeApproval = await snapshot();
    assert.equal((await approve(pending)).error, 'Project not found');
    assert.match((await approve(legacy)).error ?? '', /new proposal/i);
    assert.deepEqual(await snapshot(), beforeApproval);
    await setProjectState('active');
    const result = (await approve(pending)).result;
    assert.ok(result?.identifier.startsWith(f.prefix + '-'));
  });
}

for (const duplicate of [false, true]) {
  test(duplicate ? 'a duplicate exact name cannot block committed recovery' : 'a renamed committed project keeps its own identifiers', options, async () => {
    await setProjectState('active');
    await renameProjects('Plum', 'Plum East');
    const params = { title: randomUUID(), project_name: 'Plum', subtasks: [{ title: 'Follow up' }] };
    const actionId = await f.insertAction({ action: 'create_task', params, status: 'pending', executed: false });
    const committed = await createTaskBundle({
      ...params, orgId: f.orgId, projectId: f.projectId, projectPrefix: f.prefix, createdBy: f.requesterId, actionId,
    });
    await renameProjects(duplicate ? 'Plum' : 'Orchard', duplicate ? 'Plum' : 'Plum East');
    await setProjectState('archived');
    const beforeApproval = await snapshot();
    const { result } = await approve(actionId);
    assert.equal(result?.task_id, committed.parent.id);
    assert.equal(result?.identifier, committed.parent.identifier);
    assert.deepEqual(result?.subtasks.map(t => [t.id, t.identifier, t.project_id]),
      committed.subtasks.map(t => [t.id, t.identifier, f.projectId]));
    assert.deepEqual(await snapshot(), beforeApproval);
  });
}
