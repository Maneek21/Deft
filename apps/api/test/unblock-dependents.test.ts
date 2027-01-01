/**
 * Block 2.5 — unblock_dependents workflow action test.
 *
 * Run: pnpm --filter @deft/api exec tsx --env-file=../../.env --test test/unblock-dependents.test.ts
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { eq, inArray } from 'drizzle-orm';
import {
  db, tasks, projects, taskRelationships, workflowRules, workflowRuns,
  notifications, orgs, users, orgMembers,
} from '@deft/db';
import { handleWorkflowExecute } from '../src/workers/handlers/workflow-execute.js';

const DATABASE_URL = process.env.DEFT_TEST_DATABASE_URL || process.env.DATABASE_URL;

let testOrgId: string;
let testUserId: string;
let assigneeId: string;
let projectId: string;
let deletedProjectId: string;
let blockerId: string;
let dependentId: string;
let doneDepId: string;
let unassignedDepId: string;
let extraTaskIds: string[] = [];
let ruleId: string;

before(async () => {
  const existingOrg = await db.query.orgs.findFirst();
  testOrgId = existingOrg?.id ?? crypto.randomUUID();
  if (!existingOrg) await db.insert(orgs).values({ id: testOrgId, name: 'b25', slug: 'b25' });

  const existingUser = await db.query.users.findFirst();
  testUserId = existingUser?.id ?? crypto.randomUUID();
  if (!existingUser) await db.insert(users).values({ id: testUserId, email: `b25-${Date.now()}@t.local`, name: 'b25' });

  const member = await db.query.orgMembers.findFirst({
    where: (m, { and, eq }) => and(eq(m.user_id, testUserId), eq(m.org_id, testOrgId)),
  });
  if (!member) {
    await db.insert(orgMembers).values({ id: crypto.randomUUID(), org_id: testOrgId, user_id: testUserId, role: 'admin' });
  }

  // Distinct assignee user so we can verify notifications delivered to them.
  assigneeId = crypto.randomUUID();
  await db.insert(users).values({ id: assigneeId, email: `b25-assignee-${Date.now()}@t.local`, name: 'b25 assignee' });
  await db.insert(orgMembers).values({ id: crypto.randomUUID(), org_id: testOrgId, user_id: assigneeId, role: 'member' });

  projectId = crypto.randomUUID();
  await db.insert(projects).values({
    id: projectId, org_id: testOrgId, name: 'b25-project', prefix: `B25${Date.now()}`.slice(0, 10),
    created_by: testUserId,
  });

  deletedProjectId = crypto.randomUUID();
  await db.insert(projects).values({
    id: deletedProjectId, org_id: testOrgId, name: 'b25-deleted-project', prefix: `D25${Date.now()}`.slice(0, 10),
    is_deleted: true, deleted_at: new Date(),
    created_by: testUserId,
  });

  // Blocker task (finished — transitioned to done)
  blockerId = crypto.randomUUID();
  await db.insert(tasks).values({
    id: blockerId, org_id: testOrgId, project_id: projectId, number: 1,
    title: 'Blocker task', status: 'done' as any,
    created_by: testUserId,
  });

  // Dependent — todo + has an assignee → should receive notification
  dependentId = crypto.randomUUID();
  await db.insert(tasks).values({
    id: dependentId, org_id: testOrgId, project_id: projectId, number: 2,
    title: 'Waiting task', status: 'todo' as any,
    assignee_id: assigneeId,
    created_by: testUserId,
  });

  // Dependent that is already done — should be SKIPPED
  doneDepId = crypto.randomUUID();
  await db.insert(tasks).values({
    id: doneDepId, org_id: testOrgId, project_id: projectId, number: 3,
    title: 'Already done dependent', status: 'done' as any,
    assignee_id: assigneeId,
    created_by: testUserId,
  });

  // Dependent with no assignee — should be SKIPPED
  unassignedDepId = crypto.randomUUID();
  await db.insert(tasks).values({
    id: unassignedDepId, org_id: testOrgId, project_id: projectId, number: 4,
    title: 'Unassigned dependent', status: 'todo' as any,
    created_by: testUserId,
  });

  // Edges: blocker → depends (all three)
  await db.insert(taskRelationships).values([
    { source_task_id: blockerId, target_task_id: dependentId, type: 'blocks' as any },
    { source_task_id: blockerId, target_task_id: doneDepId, type: 'blocks' as any },
    { source_task_id: blockerId, target_task_id: unassignedDepId, type: 'blocks' as any },
  ]);

  // Workflow rule that wraps unblock_dependents.
  ruleId = crypto.randomUUID();
  await db.insert(workflowRules).values({
    id: ruleId, org_id: testOrgId, name: 'b25-rule',
    trigger_type: 'task.status_changed',
    trigger_config: { to_status: 'done' } as any,
    action_type: 'unblock_dependents',
    action_config: { actions: [{ kind: 'unblock_dependents' }] } as any,
    is_active: true,
    created_by: testUserId,
  });
});

after(async () => {
  const allTasks = [blockerId, dependentId, doneDepId, unassignedDepId, ...extraTaskIds];
  await db.delete(notifications).where(eq(notifications.user_id, assigneeId));
  await db.delete(workflowRuns).where(eq(workflowRuns.rule_id, ruleId));
  await db.delete(workflowRules).where(eq(workflowRules.id, ruleId));
  await db.delete(taskRelationships).where(inArray(taskRelationships.source_task_id, allTasks));
  await db.delete(taskRelationships).where(inArray(taskRelationships.target_task_id, allTasks));
  await db.delete(tasks).where(inArray(tasks.id, allTasks));
  await db.delete(projects).where(inArray(projects.id, [projectId, deletedProjectId]));
  await db.delete(orgMembers).where(eq(orgMembers.user_id, assigneeId));
  await db.delete(users).where(eq(users.id, assigneeId));
});

async function clearUnblockNotifs() {
  await db.delete(notifications).where(eq(notifications.user_id, assigneeId));
}

async function getUnblockNotifs() {
  const notifs = await db.select().from(notifications).where(eq(notifications.user_id, assigneeId));
  return notifs.filter((n) => (n.metadata as any)?.subtype === 'unblocked');
}

async function runUnblock() {
  await handleWorkflowExecute({
    id: `test-job-${crypto.randomUUID()}`,
    name: 'workflow-execute',
    data: {
      workflow_id: ruleId,
      task_id: blockerId,
      actor_user_id: testUserId,
      org_id: testOrgId,
    },
  } as any);
}

test('unblock_dependents notifies only open, assigned dependents', async () => {
  await clearUnblockNotifs();
  await db.update(tasks).set({ status: 'done' as any }).where(eq(tasks.id, blockerId));
  await runUnblock();

  const unblockNotifs = await getUnblockNotifs();

  // Should be exactly 1: the open+assigned dependent.
  // NOT the done one, NOT the unassigned one.
  assert.equal(unblockNotifs.length, 1, `expected 1, got ${unblockNotifs.length}`);
  assert.equal((unblockNotifs[0]!.metadata as any).task_id, dependentId);
  assert.equal((unblockNotifs[0]!.metadata as any).unblocker_task_id, blockerId);
});

test('workflow run recorded with success', async () => {
  const runs = await db.select().from(workflowRuns).where(eq(workflowRuns.rule_id, ruleId));
  assert.ok(runs.length >= 1);
  const last = runs[runs.length - 1]!;
  assert.equal(last.status, 'success');
  const actions = (last.result as any).actions as any[];
  assert.ok(actions.some((a) => a.kind === 'unblock_dependents' && a.ok === true));
});

test('unblock_dependents skips when source task was reopened before execution or while locked', async () => {
  await clearUnblockNotifs();
  // 1. Source task already reopened before handler starts.
  await db.update(tasks).set({ status: 'in_progress' as any }).where(eq(tasks.id, blockerId));
  try {
    await runUnblock();
    assert.equal((await getUnblockNotifs()).length, 0, 'reopened source must not notify dependents');

    // 2. Source task starts done, then is reopened while another tx holds its row lock.
    await db.update(tasks).set({ status: 'done' as any }).where(eq(tasks.id, blockerId));
    assert.ok(DATABASE_URL, 'DATABASE_URL required for lock test');
    const holder = new pg.Client({ connectionString: DATABASE_URL });
    const observer = new pg.Client({ connectionString: DATABASE_URL });
    await holder.connect();
    await observer.connect();
    let runPromise: Promise<void> | undefined;
    try {
      await holder.query('BEGIN');
      const { rows: [{ pid }] } = await holder.query('SELECT pg_backend_pid() AS pid');
      await holder.query('SELECT id FROM tasks WHERE id = $1 FOR UPDATE', [blockerId]);

      runPromise = runUnblock();
      const deadline = Date.now() + 5000;
      let waiting = false;
      while (Date.now() < deadline) {
        const { rows } = await observer.query(
          `SELECT pid FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))`,
          [pid],
        );
        if (rows.length > 0) { waiting = true; break; }
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.equal(waiting, true, 'workflow-execute should wait on the source task row lock');

      await holder.query(`UPDATE tasks SET status = 'todo' WHERE id = $1`, [blockerId]);
      await holder.query('COMMIT');
      await runPromise;
      runPromise = undefined;

      assert.equal((await getUnblockNotifs()).length, 0, 'source reopened while waiting on lock must not notify');
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      await runPromise?.catch(() => undefined);
      await holder.end();
      await observer.end();
    }
  } finally {
    await db.update(tasks).set({ status: 'done' as any }).where(eq(tasks.id, blockerId));
  }
});

test('unblock_dependents suppresses notice when another live unfinished blocker remains (including invisible blockers)', async () => {
  const secondBlockerId = crypto.randomUUID();
  const hiddenBlockerId = crypto.randomUUID();
  const deadProjectBlockerId = crypto.randomUUID();
  extraTaskIds.push(secondBlockerId, hiddenBlockerId, deadProjectBlockerId);

  await db.insert(tasks).values([
    {
      id: secondBlockerId, org_id: testOrgId, project_id: projectId, number: 5,
      title: 'Second open blocker', status: 'todo' as any,
      created_by: testUserId,
    },
    {
      id: hiddenBlockerId, org_id: testOrgId, project_id: projectId, number: 6,
      title: 'Secret restricted blocker', status: 'in_progress' as any,
      metadata: { visibility: 'restricted' } as any,
      created_by: testUserId,
    },
    {
      id: deadProjectBlockerId, org_id: testOrgId, project_id: deletedProjectId, number: 7,
      title: 'Deleted project blocker', status: 'todo' as any,
      created_by: testUserId,
    },
  ]);

  await db.update(tasks).set({ status: 'done' as any }).where(eq(tasks.id, blockerId));

  try {
    // 1. Visible second unfinished blocker suppresses notification.
    await db.insert(taskRelationships).values({
      source_task_id: secondBlockerId, target_task_id: dependentId, type: 'blocks' as any,
    });
    await clearUnblockNotifs();
    await runUnblock();
    assert.equal((await getUnblockNotifs()).length, 0, 'open second blocker must suppress unblocked notice');

    // 2. Once second blocker is cancelled, dependent IS unblocked.
    await db.update(tasks).set({ status: 'cancelled' as any }).where(eq(tasks.id, secondBlockerId));
    await clearUnblockNotifs();
    await runUnblock();
    assert.equal((await getUnblockNotifs()).length, 1, 'cancelled second blocker must not keep dependent blocked');

    // 3. Soft-deleted open blocker does not block; deleted-project open blocker does not block.
    await db.update(tasks).set({ status: 'todo' as any, is_deleted: true }).where(eq(tasks.id, secondBlockerId));
    await db.insert(taskRelationships).values({
      source_task_id: deadProjectBlockerId, target_task_id: dependentId, type: 'blocks' as any,
    });
    await clearUnblockNotifs();
    await runUnblock();
    assert.equal((await getUnblockNotifs()).length, 1, 'deleted task and deleted-project blockers must not suppress notice');

    // 4. Invisible (restricted) live unfinished blocker STILL suppresses notification without leaking its name.
    await db.insert(taskRelationships).values({
      source_task_id: hiddenBlockerId, target_task_id: dependentId, type: 'blocks' as any,
    });
    await clearUnblockNotifs();
    await runUnblock();
    const afterHidden = await getUnblockNotifs();
    assert.equal(afterHidden.length, 0, 'restricted unfinished blocker must still suppress unblocked notice');

    // 5. Once the restricted blocker is marked done, dependent receives the unblocked notice.
    await db.update(tasks).set({ status: 'done' as any }).where(eq(tasks.id, hiddenBlockerId));
    await clearUnblockNotifs();
    await runUnblock();
    const afterAllDone = await getUnblockNotifs();
    assert.equal(afterAllDone.length, 1, 'completing last restricted blocker unblocks dependent');
    assert.equal(JSON.stringify(afterAllDone).includes('Secret restricted blocker'), false, 'hidden blocker title never leaks');
  } finally {
    await db.delete(taskRelationships).where(inArray(taskRelationships.source_task_id, [secondBlockerId, hiddenBlockerId, deadProjectBlockerId]));
  }
});
