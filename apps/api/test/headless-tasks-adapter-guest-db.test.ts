import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import { and, eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import * as schema from '@deft/db/schema';
import { closeDb, db, type DbTransaction } from '../src/lib/db.js';
import { runUnkeyedTaskCreate } from '../src/lib/mcp-tools/human/idempotency.js';
import { prepareHumanTaskBundle } from '../src/lib/task-bundle.js';
import { bulkUpdateHumanTasks } from '../src/lib/task-bulk-update.js';
import { setupDrivesFixture } from './fixtures/drives-fixture.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const url = safeTestDatabaseUrl();
if (process.env.DEFT_API_TEST_SHARD && !url) throw new Error('Guest task tests require a disposable database');
after(closeDb);

test('guest project authority survives only while its chosen witness is protected', {skip: !url}, async t => {
  const fixture = await setupDrivesFixture('guest-task-locks');
  const { orgId, people, client } = fixture;
  const { projects, tasks, taskActivity, taskWatchers, taskAssignees } = schema;
  const other = drizzle(client, {schema});
  const projectId = randomUUID();
  const id = randomUUID();
  const project = and(eq(projects.org_id, orgId), eq(projects.id, projectId));
  const target = and(eq(tasks.org_id, orgId), eq(tasks.id, id));
  t.after(async () => {
    try {
      await db.delete(taskActivity).where(eq(taskActivity.org_id, orgId));
      await db.delete(tasks).where(eq(tasks.org_id, orgId));
      await db.delete(projects).where(project);
    } finally { await fixture.teardown(); }
  });
  await db.insert(projects).values({id: projectId, org_id: orgId, name: 'Garden', prefix: 'GRD'});
  const base = {org_id: orgId, project_id: projectId, created_by: people.member, title: 'Witness'};
  await db.insert(tasks).values({...base, id, number: 100, assignee_id: people.guest});
  const save = await prepareHumanTaskBundle({orgId, createdBy:people.guest, projectId, projectPrefix:'GRD', title:'Plant'});
  const actor = {orgId, userId:people.member};
  const rollback = new Error('Roll back probe');
  const bulk = async (tx: DbTransaction) => {
    const result = await bulkUpdateHumanTasks(tx, {task_ids:[id], updates:{priority:'p1'}}, actor);
    assert.equal(result.summary.updated, 1);
    throw rollback;
  };
  const lockProject = (tx: DbTransaction) => tx.select({id:projects.id}).from(projects).where(project).for('no key update');
  const snapshot = async () => ({
    project: await db.select({counter:projects.task_counter}).from(projects).where(project),
    tasks: await db.select({id:tasks.id, priority:tasks.priority}).from(tasks).where(eq(tasks.org_id, orgId)).orderBy(tasks.id),
    activity: await db.select({id:taskActivity.id}).from(taskActivity).where(eq(taskActivity.org_id, orgId)),
  });
  const before = await snapshot();
  const guest = {org_id:orgId, user_id:people.guest, role:'guest' as const, scopes:['write:tasks']};
  const refused = {failure:{
    isError:true,
    content:[{type:'text',text:'ATTEMPT_NOT_APPLIED: This attempt made no change. Retry with the same input and reuse the key if supplied.'}],
    structuredContent:{code:'ATTEMPT_NOT_APPLIED',retryable:true},
  }};

  // Use the holder itself as observer. Wait for the other backend to block,
  // then always drain it after the holder ends, even on a failed assertion.
  async function contend(
    hold: (tx: DbTransaction) => Promise<unknown>,
    waiter: (tx: DbTransaction) => Promise<unknown>,
    resume: (tx: DbTransaction) => Promise<unknown>,
    expected: RegExp,
    guestOwnsTransaction = false,
  ) {
    let waiterPid: number | undefined;
    let pending: Promise<PromiseSettledResult<unknown>[]> | undefined;
    try {
      const holder = async (tx: DbTransaction) => {
        await hold(tx);
        const waitForHolder = async (waiting: DbTransaction) => {
          const pid = await waiting.execute<{pid:number}>(sql`SELECT pg_backend_pid() AS pid`);
          waiterPid = pid.rows[0]!.pid;
          return waiter(waiting);
        };
        pending = Promise.allSettled([guestOwnsTransaction ? other.transaction(waitForHolder) : db.transaction(waitForHolder)]);
        const deadline = performance.now() + 5000;
        while (performance.now() < deadline) {
          if (waiterPid !== undefined) {
            const blocked = await tx.execute(sql`SELECT 1 WHERE pg_backend_pid() = ANY(pg_blocking_pids(${waiterPid}::int))`);
            if (blocked.rowCount) return resume(tx);
          }
          await new Promise(resolve => setTimeout(resolve, 10));
        }
        assert.fail('Second connection did not reach the lock barrier');
      };
      if (guestOwnsTransaction) assert.deepEqual(await runUnkeyedTaskCreate(guest,holder),refused);
      else await other.transaction(holder);
    } finally {
      if (pending) {
        const [result] = await pending;
        assert.ok(result && result.status === 'rejected');
        assert.match(String(result.reason), expected);
      }
    }
  }

  // Guest has the project, bulk has the sole named task and waits for the
  // project. NOWAIT must release the project without waiting for bulk.
  await contend(lockProject, bulk, save, /Roll back probe/, true);
  assert.deepEqual(await snapshot(), before);

  // Reverse acquisition. Hold the first bulk row lock, reject guest creation,
  // then finish real bulk processing and roll it back.
  await assert.rejects(other.transaction(async tx => {
    await tx.select({id:tasks.id}).from(tasks).where(target).for('update');
    assert.deepEqual(await runUnkeyedTaskCreate(guest,save),refused);
    return bulk(tx);
  }), error => error === rollback);
  assert.deepEqual(await snapshot(), before);

  // A completed guest effect holds the task through the receipt boundary.
  await assert.rejects(contend(save, bulk, async () => { throw rollback; }, /Roll back probe/),
    error => error === rollback);
  assert.deepEqual(await snapshot(), before);

  // Revoke the only direct grant while the initial visibility read waits for
  // the project. The later statement must see the committed deletion.
  await contend(lockProject, save, tx => tx.update(tasks).set({is_deleted:true}).where(target), /project not found/);
  await assert.rejects(db.transaction(save), /project not found/);
  await db.update(tasks).set({is_deleted:false, assignee_id:null}).where(target);
  await db.insert(taskWatchers).values({task_id:id, user_id:people.guest});
  await assert.rejects(db.transaction(save), /project not found/);
  assert.deepEqual(await snapshot(), before);

  const assignment = {task_id:id, user_id:people.guest};
  await db.insert(taskAssignees).values(assignment);
  const remove = (tx: DbTransaction) => tx.delete(taskAssignees).where(and(
    eq(taskAssignees.task_id, id), eq(taskAssignees.user_id, people.guest)));
  await assert.rejects(other.transaction(async tx => {
    await remove(tx);
    assert.deepEqual(await runUnkeyedTaskCreate(guest,save),refused);
    throw rollback;
  }), error => error === rollback);
  await contend(lockProject, save, remove, /project not found/);
  await assert.rejects(db.transaction(save), /project not found/);
  assert.deepEqual(await snapshot(), before);

  // Dense co-assignment only. Discover first and last using the database's
  // collation. The unchosen assignment must still be removable immediately.
  const extra = Array.from({length:1999}, (_, i) => ({...base, id:randomUUID(), number:i + 101}));
  await db.insert(tasks).values(extra);
  await db.insert(taskAssignees).values([assignment, ...extra.map(row => ({task_id:row.id, user_id:people.guest}))]);
  const ordered = await db.select({id:tasks.id}).from(tasks).where(eq(tasks.org_id, orgId)).orderBy(tasks.id);
  assert.equal(ordered.length, 2000);
  const dense = await snapshot();
  await assert.rejects(db.transaction(async tx => {
    await save(tx);
    const chosen = ordered[0]!.id;
    for (const [statement, values] of [
      ['DELETE FROM task_assignees WHERE task_id = $1 AND user_id = $2', [chosen, people.guest]],
      ['UPDATE tasks SET is_deleted = true WHERE id = $1 AND org_id = $2', [chosen, orgId]],
      ['UPDATE projects SET is_archived = true WHERE id = $1 AND org_id = $2', [projectId, orgId]],
    ] as const) {
      await client.query('BEGIN');
      try {
        await client.query("SET LOCAL lock_timeout = '500ms'");
        await assert.rejects(client.query(statement, [...values]), {code:'55P03'});
      } finally { await client.query('ROLLBACK'); }
    }
    await assert.rejects(other.transaction(async probe => {
      await probe.execute(sql`SET LOCAL lock_timeout = '500ms'`);
      const deleted = await probe.delete(taskAssignees).where(and(eq(taskAssignees.task_id, ordered.at(-1)!.id),
        eq(taskAssignees.user_id, people.guest))).returning({id:taskAssignees.id});
      assert.equal(deleted.length, 1);
      throw rollback;
    }), error => error === rollback);
    throw rollback;
  }), error => error === rollback);
  assert.deepEqual(await snapshot(), dense);
});
