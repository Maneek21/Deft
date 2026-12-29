/**
 * Task 3.11 — nudge-check proactive agent comment integration test.
 *
 * Run: pnpm --filter @deft/api test -- nudge-proactive-comment
 *
 * Covers:
 *   1. Seed a stalled in-progress task (updated > 48h ago) + an active
 *      agent employee subscribed to `event:task-stalled`. Run the nudge
 *      handler. Assert a task_comment row was created on the stalled task
 *      with user_id == the employee's shadow user_id and the expected
 *      "In Progress for 48h" body.
 *   2. 7d dedup: running the handler a second time within the window must
 *      NOT create a second proactive comment on the same task.
 *
 * Uses the real local Postgres. Seeds a throwaway org + user + employee +
 * project + task and tears everything down in a finally block so the
 * fixture is idempotent.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';

const DATABASE_URL =
  process.env.DATABASE_URL || 'postgres://postgres:postgres@localhost:5432/deft';

function uniqueId(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

async function withClient<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = new pg.Client({ connectionString: DATABASE_URL });
  await c.connect();
  try {
    return await fn(c);
  } finally {
    await c.end();
  }
}

interface Fixture {
  orgId: string;
  humanUserId: string;
  agentUserId: string;
  employeeId: string;
  projectId: string;
  taskId: string;
}

async function seedFixture(c: pg.Client): Promise<Fixture> {
  const orgId = uniqueId('org-nudge-pc');
  const humanUserId = uniqueId('user-nudge-pc');
  const agentUserId = uniqueId('agent-user-nudge-pc');
  const employeeId = uniqueId('emp-nudge-pc');
  const projectId = uniqueId('proj-nudge-pc');
  const taskId = uniqueId('task-nudge-pc');

  // Org
  await c.query(
    `INSERT INTO orgs (id, name, slug) VALUES ($1, $2, $3)`,
    [orgId, `Nudge PC Test ${orgId}`, orgId],
  );

  // Human assignee
  await c.query(
    `INSERT INTO users (id, email, name, is_agent)
     VALUES ($1, $2, $3, false)`,
    [humanUserId, `${humanUserId}@test.local`, humanUserId],
  );

  // Agent shadow user (is_agent=true) — this is the proactive comment author
  await c.query(
    `INSERT INTO users (id, email, name, is_agent)
     VALUES ($1, $2, $3, true)`,
    [agentUserId, `${agentUserId}@test.local`, 'Test Agent PM'],
  );

  await c.query(
    `INSERT INTO org_members (id, org_id, user_id, role, is_active)
     VALUES ($1, $2, $3, 'member', true)`,
    [uniqueId('om'), orgId, humanUserId],
  );

  // Agent employee subscribed to the stalled trigger
  await c.query(
    `INSERT INTO agent_employees
      (id, org_id, user_id, name, slug, role, system_prompt, trust_level,
       is_byoa, is_active, trigger_subscriptions, created_by)
     VALUES ($1, $2, $3, $4, $5, 'project_manager', 'nudge pc test prompt',
       'standard', true, true,
       ARRAY['event:task-stalled', 'event:task-overdue']::text[], $3)`,
    [employeeId, orgId, agentUserId, 'Test Agent PM', uniqueId('agent-pm-slug')],
  );

  // Project
  await c.query(
    `INSERT INTO projects (id, org_id, name, prefix)
     VALUES ($1, $2, $3, $4)`,
    [projectId, orgId, `Nudge PC Project`, 'NP'],
  );

  // Stalled task: in_progress + updated_at set to 72h ago so it trips the
  // "stalled > 48h" window. We stamp both created_at and updated_at to the
  // same old timestamp to keep the row internally consistent.
  const seventyTwoHoursAgo = new Date(Date.now() - 72 * 60 * 60 * 1000).toISOString();
  await c.query(
    `INSERT INTO tasks
      (id, org_id, project_id, number, title, status, assignee_id,
       created_by, is_deleted, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, 'in_progress', $6, $7, false, $8, $8)`,
    [taskId, orgId, projectId, 1, 'Stalled task', humanUserId, humanUserId, seventyTwoHoursAgo],
  );

  return { orgId, humanUserId, agentUserId, employeeId, projectId, taskId };
}

async function teardownFixture(c: pg.Client, f: Fixture): Promise<void> {
  // Child rows first to avoid FK violations.
  await c.query(`DELETE FROM task_comments WHERE org_id = $1`, [f.orgId]);
  await c.query(`DELETE FROM agent_nudges WHERE org_id = $1`, [f.orgId]);
  await c.query(`DELETE FROM notifications WHERE org_id = $1`, [f.orgId]);
  await c.query(`DELETE FROM job_queue WHERE data->>'employee_id' = $1`, [f.employeeId]);
  await c.query(
    `DELETE FROM action_receipts
     WHERE action_id IN (SELECT id FROM agent_actions WHERE org_id = $1)`,
    [f.orgId],
  );
  await c.query(`DELETE FROM agent_actions WHERE org_id = $1`, [f.orgId]);
  await c.query(`DELETE FROM tasks WHERE org_id = $1`, [f.orgId]);
  await c.query(`DELETE FROM projects WHERE org_id = $1`, [f.orgId]);
  await c.query(`DELETE FROM agent_employees WHERE org_id = $1`, [f.orgId]);
  // The nudge path records its agent action asynchronously after posting the
  // comment. Sweep once more after deleting the employee so teardown cannot
  // race that final audit write.
  await c.query(`DELETE FROM agent_actions WHERE org_id = $1 OR user_id = $2`, [f.orgId, f.agentUserId]);
  await c.query(`DELETE FROM org_members WHERE org_id = $1`, [f.orgId]);
  await c.query(`DELETE FROM users WHERE id = $1`, [f.humanUserId]);
  await c.query(`DELETE FROM users WHERE id = $1`, [f.agentUserId]);
  await c.query(`DELETE FROM orgs WHERE id = $1`, [f.orgId]);
}

async function countProactiveComments(
  c: pg.Client,
  taskId: string,
  agentUserId: string,
): Promise<{ count: number; firstContent: string | null }> {
  const r = await c.query(
    `SELECT content FROM task_comments
      WHERE task_id = $1 AND user_id = $2 AND is_deleted = false
      ORDER BY created_at ASC`,
    [taskId, agentUserId],
  );
  return {
    count: r.rows.length,
    firstContent: r.rows[0]?.content ?? null,
  };
}

test('nudge-check: stalled task with subscribed employee gets a proactive agent comment', async () => {
  const { handleNudgeCheck } = await import('../src/workers/handlers/nudge-check.js');

  await withClient(async (c) => {
    const f = await seedFixture(c);
    try {
      await handleNudgeCheck({ data: {} } as any);

      const { count, firstContent } = await countProactiveComments(
        c,
        f.taskId,
        f.agentUserId,
      );
      assert.equal(count, 1, 'expected exactly one proactive agent comment');
      assert.ok(
        firstContent && firstContent.includes('NP-1'),
        `comment should reference task identifier NP-1, got: ${firstContent}`,
      );
      assert.ok(
        firstContent && firstContent.includes('In Progress for 48h'),
        `comment should mention the 48h stall window, got: ${firstContent}`,
      );
    } finally {
      await teardownFixture(c, f);
    }
  });
});

test('nudge-check: running twice within 7d dedup window creates no duplicate proactive comment', async () => {
  const { handleNudgeCheck } = await import('../src/workers/handlers/nudge-check.js');

  await withClient(async (c) => {
    const f = await seedFixture(c);
    try {
      await handleNudgeCheck({ data: {} } as any);
      await handleNudgeCheck({ data: {} } as any);

      const { count } = await countProactiveComments(c, f.taskId, f.agentUserId);
      assert.equal(
        count,
        1,
        'second handler run within 7d must not insert a second proactive comment',
      );
    } finally {
      await teardownFixture(c, f);
    }
  });
});

test('nudge-check: a subscribed employee is asked about the same task once in 24 hours', async () => {
  const { handleNudgeCheck } = await import('../src/workers/handlers/nudge-check.js');

  await withClient(async (c) => {
    const f = await seedFixture(c);
    const asked = async () => Object.fromEntries((await c.query(
      `SELECT data->>'trigger_kind' AS kind, count(*)::int AS n FROM job_queue
        WHERE name = 'employee-trigger' AND data->>'employee_id' = $1 GROUP BY 1`, [f.employeeId],
    )).rows.map((row) => [row.kind, row.n]));
    try {
      // Stalled, and its due day has passed as well.
      await c.query(`UPDATE tasks SET due_date = now() - interval '5 days' WHERE id = $1`, [f.taskId]);
      await handleNudgeCheck({ data: {} } as any);
      await handleNudgeCheck({ data: {} } as any);
      assert.deepEqual(await asked(), { 'event:task-overdue': 1, 'event:task-stalled': 1 });

      await c.query(`UPDATE agent_nudges SET created_at = now() - interval '25 hours' WHERE org_id = $1`, [f.orgId]);
      await handleNudgeCheck({ data: {} } as any);
      assert.deepEqual(await asked(), { 'event:task-overdue': 2, 'event:task-stalled': 2 });
    } finally {
      await teardownFixture(c, f);
    }
  });
});

test('nudge-check: the person is told as well once the agent left the last one for a day', async () => {
  const { handleNudgeCheck } = await import('../src/workers/handlers/nudge-check.js');

  await withClient(async (c) => {
    const f = await seedFixture(c);
    const told = async () => (await c.query(`SELECT count(*)::int AS n FROM notifications WHERE org_id = $1 AND user_id = $2`, [f.orgId, f.humanUserId])).rows[0].n;
    const nextDay = () => c.query(`UPDATE agent_nudges SET created_at = created_at - interval '25 hours' WHERE org_id = $1`, [f.orgId]);
    const last = (mark: string | null) => c.query(`UPDATE agent_actions SET approval_status = 'expired', created_at = now() - interval '25 hours', runtime_request_key = $2 WHERE org_id = $1`, [f.orgId, mark]);
    try {
      await c.query(`UPDATE users SET kind = 'agent' WHERE id = $1`, [f.agentUserId]);
      await handleNudgeCheck({ data: {} } as any);
      await c.query(`INSERT INTO agent_actions (id, org_id, user_id, agent_employee_id, source, action, params, approval_tier, approval_status)
        VALUES ($1, $2, $3, $4, 'trigger', 'trigger_dispatch', $5, 'auto', 'pending')`,
      [uniqueId('act'), f.orgId, f.agentUserId, f.employeeId, JSON.stringify({ trigger_kind: 'event:task-stalled', trigger_payload: { task_id: f.taskId } })]);
      assert.equal(await told(), 0, 'the agent was asked just now');
      await last('trigger-in-hand');
      await nextDay();
      await handleNudgeCheck({ data: {} } as any);
      assert.equal(await told(), 0, 'it took up the last one');
      await last(null);
      await nextDay();
      await handleNudgeCheck({ data: {} } as any);
      assert.equal(await told(), 1);
    } finally {
      await teardownFixture(c, f);
    }
  });
});

test('nudge-check: an employee kept to some projects is not asked about a task of another one', async () => {
  const { handleNudgeCheck } = await import('../src/workers/handlers/nudge-check.js');

  await withClient(async (c) => {
    const f = await seedFixture(c);
    const nudged = async () => (await c.query('SELECT nudge_type, user_id FROM agent_nudges WHERE org_id = $1 ORDER BY 1', [f.orgId])).rows.map((row) => [row.nudge_type, row.user_id]);
    try {
      await c.query(`UPDATE users SET kind = 'agent' WHERE id = $1`, [f.agentUserId]);
      await c.query(`UPDATE tasks SET due_date = now() - interval '5 days' WHERE id = $1`, [f.taskId]);
      await c.query('UPDATE agent_employees SET project_ids = $2 WHERE id = $1', [f.employeeId, [uniqueId('proj-nudge-pc')]]);
      await handleNudgeCheck({ data: {} } as any);
      assert.deepEqual(await nudged(), [['overdue', f.humanUserId], ['stalled', f.humanUserId]], 'a person hears it');
      assert.equal((await countProactiveComments(c, f.taskId, f.agentUserId)).count, 0);
      assert.equal((await c.query("SELECT count(*)::int AS n FROM job_queue WHERE name = 'employee-trigger' AND data->>'employee_id' = $1", [f.employeeId])).rows[0].n, 0);

      await c.query('DELETE FROM agent_nudges WHERE org_id = $1', [f.orgId]);
      await c.query('UPDATE agent_employees SET project_ids = $2 WHERE id = $1', [f.employeeId, [f.projectId]]);
      await handleNudgeCheck({ data: {} } as any);
      assert.deepEqual(await nudged(), [['overdue', f.agentUserId], ['stalled', f.agentUserId]], 'its own project');
    } finally {
      await teardownFixture(c, f);
    }
  });
});

test('nudge-check: a reminder that waited is not given to an employee kept to other projects since', async () => {
  const { handleNudgeCheck } = await import('../src/workers/handlers/nudge-check.js');
  const { handleEmployeeTrigger } = await import('../src/workers/handlers/employee-trigger.js');

  await withClient(async (c) => {
    const f = await seedFixture(c);
    const keptTo = (projectIds: string[]) => c.query('UPDATE agent_employees SET project_ids = $2 WHERE id = $1', [f.employeeId, projectIds]);
    const given = async () => (await c.query("SELECT count(*)::int AS n FROM agent_actions WHERE org_id = $1 AND action = 'trigger_dispatch'", [f.orgId])).rows[0].n;
    try {
      await c.query(`UPDATE users SET kind = 'agent' WHERE id = $1`, [f.agentUserId]);
      await handleNudgeCheck({ data: {} } as any);
      const waiting = (await c.query("SELECT id, data FROM job_queue WHERE name = 'employee-trigger' AND data->>'employee_id' = $1", [f.employeeId])).rows;
      assert.equal(waiting.length, 1);
      await keptTo([uniqueId('proj-nudge-pc')]);
      await handleEmployeeTrigger(waiting[0] as any);
      assert.equal(await given(), 0);
      await keptTo([f.projectId]);
      await handleEmployeeTrigger(waiting[0] as any);
      assert.equal(await given(), 1, 'its own project');
    } finally {
      await teardownFixture(c, f);
    }
  });
});

test('nudge-check: of two subscribed employees, the one that may see the task is asked', async () => {
  const { handleNudgeCheck } = await import('../src/workers/handlers/nudge-check.js');

  await withClient(async (c) => {
    const f = await seedFixture(c);
    const secondUserId = uniqueId('agent-user-nudge-pc');
    const nudged = async () => (await c.query('SELECT nudge_type, user_id FROM agent_nudges WHERE org_id = $1 ORDER BY 1', [f.orgId])).rows.map((row) => [row.nudge_type, row.user_id]);
    const keptTo = (userId: string, projectIds: string[]) => c.query('UPDATE agent_employees SET project_ids = $2 WHERE user_id = $1', [userId, projectIds]);
    try {
      await c.query(`INSERT INTO users (id, email, name, is_agent) VALUES ($1, $1 || '@test.local', 'Second Agent PM', true)`, [secondUserId]);
      await c.query(`UPDATE users SET kind = 'agent' WHERE id = ANY($1)`, [[f.agentUserId, secondUserId]]);
      await c.query(`INSERT INTO agent_employees
          (id, org_id, user_id, name, slug, role, system_prompt, trust_level, is_byoa, is_active, trigger_subscriptions, created_by, created_at)
        SELECT $2, org_id, $3, 'Second Agent PM', $2, role, system_prompt, trust_level, is_byoa, is_active, trigger_subscriptions, $3, created_at + interval '1 minute'
        FROM agent_employees WHERE id = $1`, [f.employeeId, uniqueId('emp-nudge-pc'), secondUserId]);
      await c.query(`UPDATE tasks SET due_date = now() - interval '5 days' WHERE id = $1`, [f.taskId]);
      const elsewhere = [uniqueId('proj-nudge-pc')];
      for (const [first, second, asked] of [
        [elsewhere, [f.projectId], secondUserId],
        [[f.projectId], elsewhere, f.agentUserId],
        [[], [], f.agentUserId], // both may: the one that was there first, on every pass
        [elsewhere, elsewhere, f.humanUserId],
      ] as const) {
        await keptTo(f.agentUserId, [...first]);
        await keptTo(secondUserId, [...second]);
        await c.query('DELETE FROM agent_nudges WHERE org_id = $1', [f.orgId]);
        for (let pass = 0; pass < 2; pass += 1) await handleNudgeCheck({ data: {} } as any);
        assert.deepEqual(await nudged(), [['overdue', asked], ['stalled', asked]]);
      }
    } finally {
      await c.query(`DELETE FROM job_queue WHERE data->>'org_id' = $1`, [f.orgId]);
      await teardownFixture(c, f);
      await c.query('DELETE FROM users WHERE id = $1', [secondUserId]);
    }
  });
});

test('nudge-check: what an agent was asked does not keep the reminder of a person back', async () => {
  const { handleNudgeCheck } = await import('../src/workers/handlers/nudge-check.js');

  await withClient(async (c) => {
    const f = await seedFixture(c);
    const reminded = async (userId: string) => (await c.query(
      `SELECT count(*)::int AS n FROM agent_nudges WHERE org_id = $1 AND user_id = $2 AND nudge_type = 'stalled'`, [f.orgId, userId],
    )).rows[0].n;
    try {
      await c.query(`UPDATE users SET kind = 'agent' WHERE id = $1`, [f.agentUserId]);
      await handleNudgeCheck({ data: {} } as any);
      assert.deepEqual([await reminded(f.agentUserId), await reminded(f.humanUserId)], [1, 0]);

      // An hour later nobody is subscribed any more.
      await c.query(`UPDATE agent_employees SET trigger_subscriptions = '{}'::text[] WHERE id = $1`, [f.employeeId]);
      await handleNudgeCheck({ data: {} } as any);
      await handleNudgeCheck({ data: {} } as any);
      assert.deepEqual([await reminded(f.agentUserId), await reminded(f.humanUserId)], [1, 1]);
    } finally {
      await teardownFixture(c, f);
    }
  });
});

test('nudge-check: a task that waits with an agent, or with somebody who has left, is told to a person', async () => {
  const { handleNudgeCheck } = await import('../src/workers/handlers/nudge-check.js');

  await withClient(async (c) => {
    const f = await seedFixture(c);
    const leader = uniqueId('lead-nudge-pc');
    const run = async (task: { assignee: string; creator: string; due: string }) => {
      await c.query('DELETE FROM agent_nudges WHERE org_id = $1', [f.orgId]);
      await c.query(`UPDATE tasks SET assignee_id = $2, created_by = $3, due_date = now() + $4::interval WHERE id = $1`, [f.taskId, task.assignee, task.creator, task.due]);
      await handleNudgeCheck({ data: {} } as any);
      return (await c.query('SELECT nudge_type, user_id FROM agent_nudges WHERE org_id = $1 ORDER BY 1', [f.orgId])).rows.map((row) => [row.nudge_type, row.user_id]);
    };
    try {
      await c.query(`UPDATE users SET kind = 'agent' WHERE id = $1`, [f.agentUserId]);
      await c.query(`UPDATE agent_employees SET trigger_subscriptions = '{}'::text[] WHERE id = $1`, [f.employeeId]);
      await c.query(`INSERT INTO users (id, email, name) VALUES ($1, $1 || '@test.local', $1)`, [leader]);
      await c.query(`INSERT INTO org_members (id, org_id, user_id, role, is_active) VALUES ($1, $2, $3, 'member', true)`, [uniqueId('om'), f.orgId, leader]);
      await c.query('UPDATE projects SET lead_id = $2 WHERE id = $1', [f.projectId, leader]);

      const past = '-5 days';
      assert.deepEqual(await run({ assignee: f.agentUserId, creator: f.humanUserId, due: past }), [['overdue', f.humanUserId], ['stalled', f.humanUserId]], 'whoever made it');
      assert.deepEqual(await run({ assignee: f.agentUserId, creator: f.agentUserId, due: past }), [['overdue', leader], ['stalled', leader]], 'the lead, when an agent made it');
      assert.deepEqual(await run({ assignee: leader, creator: f.humanUserId, due: past }), [['overdue', leader], ['stalled', leader]], 'whoever has it');
      // Whoever made it leaves while the pass runs, after its first reminder: the second one waits for the next pass, and the lead.
      await c.query(`CREATE FUNCTION leaves_${leader.replace(/\W/g, '_')}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
        UPDATE org_members SET is_active = false WHERE user_id = '${f.humanUserId}' AND org_id = NEW.org_id; RETURN NEW; END $$`);
      await c.query(`CREATE TRIGGER leaves_meanwhile AFTER INSERT ON agent_nudges FOR EACH ROW WHEN (NEW.org_id = '${f.orgId}') EXECUTE FUNCTION leaves_${leader.replace(/\W/g, '_')}()`);
      try {
        assert.deepEqual(await run({ assignee: f.agentUserId, creator: f.humanUserId, due: past }), [['stalled', f.humanUserId]], 'gone before the second');
      } finally {
        await c.query('DROP TRIGGER leaves_meanwhile ON agent_nudges');
        await c.query(`DROP FUNCTION leaves_${leader.replace(/\W/g, '_')}()`);
      }
      await handleNudgeCheck({ data: {} } as any);
      assert.deepEqual((await c.query("SELECT user_id FROM agent_nudges WHERE org_id = $1 AND nudge_type = 'overdue'", [f.orgId])).rows, [{ user_id: leader }], 'the lead hears it next');
      await c.query('UPDATE org_members SET is_active = true WHERE user_id = $1', [f.humanUserId]);

      await c.query('UPDATE org_members SET is_active = false WHERE user_id = $1', [leader]);
      assert.deepEqual(await run({ assignee: leader, creator: f.humanUserId, due: past }), [['overdue', f.humanUserId], ['stalled', f.humanUserId]], 'somebody who has left hears nothing');
      assert.deepEqual(await run({ assignee: f.agentUserId, creator: f.humanUserId, due: '1 day' }), [['stalled', f.humanUserId]], 'that it is due tomorrow is for whoever does it');
      // Two are due tomorrow; with the first reminder the other goes to an agent.
      const other = uniqueId('task-nudge-pc');
      await c.query(`INSERT INTO tasks (id, org_id, project_id, number, title, status, created_by, assignee_id, due_date)
        SELECT $2, org_id, project_id, number + 1, title, status, created_by, created_by, now() + interval '1 day' FROM tasks WHERE id = $1`, [f.taskId, other]);
      await c.query('UPDATE tasks SET updated_at = now() WHERE org_id = $1', [f.orgId]);
      const passes = `passes_on_${leader.replace(/\W/g, '_')}`;
      await c.query(`CREATE FUNCTION ${passes}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
        UPDATE tasks SET assignee_id = '${f.agentUserId}' WHERE org_id = NEW.org_id AND id <> NEW.task_id; RETURN NEW; END $$`);
      await c.query(`CREATE TRIGGER passes_on_meanwhile AFTER INSERT ON agent_nudges FOR EACH ROW WHEN (NEW.org_id = '${f.orgId}' AND NEW.nudge_type = 'upcoming_due') EXECUTE FUNCTION ${passes}()`);
      try {
        const upcoming = (await run({ assignee: f.humanUserId, creator: f.humanUserId, due: '1 day' })).filter(([kind]) => kind === 'upcoming_due');
        assert.deepEqual(upcoming, [['upcoming_due', f.humanUserId]], 'the other is no longer theirs to do');
      } finally {
        await c.query('DROP TRIGGER passes_on_meanwhile ON agent_nudges');
        await c.query(`DROP FUNCTION ${passes}()`);
      }
    } finally {
      await c.query('UPDATE projects SET lead_id = NULL WHERE id = $1', [f.projectId]);
      await teardownFixture(c, f);
      await c.query('DELETE FROM users WHERE id = $1', [leader]);
    }
  });
});
