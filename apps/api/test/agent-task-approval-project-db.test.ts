import assert from 'node:assert/strict';
import pg from 'pg';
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

// Observe blocking between the fixture's connections. Each approval and archive runs once.
async function blockedWriter(observer: pg.Client, blocker: number, waiter?: number): Promise<number> {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const { rows } = waiter === undefined
      ? await observer.query('SELECT pid FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))', [blocker])
      : await observer.query('SELECT $1::int AS pid WHERE $2 = ANY(pg_blocking_pids($1::int))', [waiter, blocker]);
    if (rows.length) return Number(rows[0].pid);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error('Expected the overlapping project write to wait');
}

for (const archiveFirst of [true, false]) {
  test('task approval overlaps archive with ' + (archiveFirst ? 'archive' : 'creation') + ' first', options, async () => {
    await setProjectState('active');
    const title = randomUUID();
    const id = await propose({ title, project_name: projectName, subtasks: [{ title: 'Follow up' }] });
    const before = await snapshot();
    const holder = new pg.Client({ connectionString: durabilityDatabaseUrl! });
    await holder.connect();
    const started: Promise<unknown>[] = [];
    let committed = false;
    try {
      const lockPid = Number((await holder.query('SELECT pg_backend_pid() AS pid')).rows[0].pid);
      const archivePid = Number((await f.client.query('SELECT pg_backend_pid() AS pid')).rows[0].pid);
      await holder.query('BEGIN');
      if (archiveFirst) {
        // Pause creation inside the bundle transaction after the initial active read.
        await holder.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', ['task-bundle:' + f.orgId + ':' + id]);
      } else {
        await holder.query('SELECT id FROM projects WHERE id = $1 FOR NO KEY UPDATE', [f.projectId]);
      }
      const pending = approve(id);
      started.push(pending);
      void pending.catch(() => {});
      const writer = await blockedWriter(f.client, lockPid);
      if (archiveFirst) {
        await holder.query('UPDATE projects SET is_archived = true WHERE id = $1', [f.projectId]);
      } else {
        const archive = setProjectState('archived');
        started.push(archive);
        void archive.catch(() => {});
        await blockedWriter(holder, writer, archivePid);
      }
      await holder.query('COMMIT');
      committed = true;
      await Promise.all(started);
      const body = await pending;
      assert.equal((await f.client.query('SELECT is_archived FROM projects WHERE id=$1', [f.projectId])).rows[0].is_archived, true);
      if (archiveFirst) {
        assert.equal(body.error, 'Project not found');
        assert.deepEqual(await snapshot(), before);
      } else {
        assert.ok(body.result?.task_id);
        assert.equal(body.result.subtasks.length, 1);
        const created = await f.client.query('SELECT id, parent_task_id, title FROM tasks WHERE project_id=$1 AND id=ANY($2::text[]) ORDER BY number',
          [f.projectId, [body.result.task_id, body.result.subtasks[0]!.id]]);
        assert.deepEqual(created.rows, [
          { id: body.result.task_id, parent_task_id: null, title },
          { id: body.result.subtasks[0]!.id, parent_task_id: body.result.task_id, title: 'Follow up' },
        ]);
        assert.deepEqual(await snapshot(), before.map(p => p.id === f.projectId
          ? { ...p, task_counter: p.task_counter + 2, tasks: p.tasks + 2 } : p));
      }
    } finally {
      try {
        if (!committed) await holder.query('ROLLBACK');
      } finally {
        await holder.end();
        await Promise.allSettled(started);
      }
    }
  });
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

test('a part of a name is not taken for the project, however many projects have it', options, async () => {
  await setProjectState('active');
  for (const project_name of ['Plus', 'Delt']) {
    const proposal = await propose({ title: randomUUID(), project_name });
    await setProjectState('archived');
    const beforeApproval = await snapshot();
    assert.match((await approve(proposal)).error ?? '', /new proposal/i, project_name);
    assert.deepEqual(await snapshot(), beforeApproval);
    await setProjectState('active');
  }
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

test('a rename cannot redirect approval to a partial match', options, async () => {
  await setProjectState('active');
  await renameProjects('Plum', 'Plum East');
  const params = { title: randomUUID(), project_name: 'Plum' };
  const legacy = await f.insertAction({ action: 'create_task', params, status: 'pending', executed: false });
  const pending = await propose({ ...params });
  await renameProjects('Orchard', 'Plum East');
  await setProjectState('archived');
  const beforeApproval = await snapshot();
  assert.equal((await approve(pending)).error, 'Project not found');
  assert.match((await approve(legacy)).error ?? '', /new proposal/i);
  assert.deepEqual(await snapshot(), beforeApproval);
  await setProjectState('active');
  const result = (await approve(pending)).result;
  assert.ok(result?.identifier.startsWith(f.prefix + '-'));
});

test('a proposal that named no project exactly goes nowhere when one of that name comes later', options, async () => {
  await setProjectState('active');
  await renameProjects('Plum West', 'East');
  const pending = await propose({ title: randomUUID(), project_name: 'Plum' });
  await renameProjects('Plum West', 'Plum');
  const beforeApproval = await snapshot();
  assert.match((await approve(pending)).error ?? '', /new proposal/i);
  assert.deepEqual(await snapshot(), beforeApproval);
});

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
