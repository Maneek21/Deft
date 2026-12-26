/**
 * Phase 9 — employee-trigger worker tests.
 *
 * Run: pnpm --filter @deft/api test -- employee-trigger
 *
 * Phase 9 collapsed every employee to BYOA. The trigger handler no
 * longer pushes a turn at the runtime; it queues an `agent_actions`
 * row with `action='trigger_dispatch'` so the BYOA client picks up
 * the work via `poll_pending_work`.
 *
 * Covers:
 *   1. Trigger dispatch queues an `agent_actions` row tagged with
 *      `source='trigger'` and `action='trigger_dispatch'`.
 *   2. `trigger_kind`, goal, context, and target_space_id are persisted
 *      verbatim into the params payload.
 *   3. Employees over the daily action budget are skipped; a webhook's call
 *      waits in the queue instead (tests 5 to 7).
 *   4. Inactive / missing employees are no-ops.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';

const DATABASE_URL =
  process.env.DATABASE_URL || 'postgres://postgres:postgres@localhost:5432/deft';
const ORG_ID = '1d7d869a-5e68-48d5-832e-11d8f3bb1dd6';
const TEST_USER_ID = 'test-phase9-trigger-user';
const EMP_ID = 'test-phase9-trigger-emp';
const EMP_SLUG = 'phase9-trigger-emp';
const BUDGET_EMP_ID = 'test-phase9-trigger-budget-emp';
const BUDGET_EMP_SLUG = 'phase9-trigger-budget-emp';

let TEST_SPACE_ID: string | null = null;

async function withClient<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = new pg.Client({ connectionString: DATABASE_URL });
  await c.connect();
  try {
    return await fn(c);
  } finally {
    await c.end();
  }
}

async function seedFixtures() {
  await withClient(async (c) => {
    await c.query(
      `INSERT INTO users (id, email, name, is_agent)
       VALUES ($1, $2, $3, true)
       ON CONFLICT (id) DO NOTHING`,
      [TEST_USER_ID, 'phase9-trigger@test.local', 'Phase9 Trigger Test User'],
    );

    const sp = await c.query(
      `SELECT id FROM spaces WHERE org_id = $1 AND is_archived = false
       ORDER BY created_at ASC LIMIT 1`,
      [ORG_ID],
    );
    if (sp.rows.length > 0) {
      TEST_SPACE_ID = sp.rows[0].id;
    } else {
      const r = await c.query(
        `INSERT INTO spaces (id, org_id, name, type, created_by)
         VALUES (gen_random_uuid()::text, $1, 'phase9-trigger-test-space', 'public', $2)
         RETURNING id`,
        [ORG_ID, TEST_USER_ID],
      );
      TEST_SPACE_ID = r.rows[0].id;
    }

    await c.query(
      `INSERT INTO agent_employees
        (id, org_id, user_id, name, slug, role, system_prompt, trust_level,
         is_byoa, is_active, max_daily_actions, daily_action_count, created_by)
       VALUES ($1, $2, $3, $4, $5, 'project_manager', 'test', 'standard',
         true, true, 50, 0, $3)
       ON CONFLICT (id) DO UPDATE SET
         is_active = true,
         daily_action_count = 0,
         max_daily_actions = 50`,
      [EMP_ID, ORG_ID, TEST_USER_ID, 'Phase9 Trigger Employee', EMP_SLUG],
    );

    await c.query(
      `INSERT INTO agent_employees
        (id, org_id, user_id, name, slug, role, system_prompt, trust_level,
         is_byoa, is_active, max_daily_actions, daily_action_count, created_by)
       VALUES ($1, $2, $3, $4, $5, 'project_manager', 'test', 'standard',
         true, true, 5, 5, $3)
       ON CONFLICT (id) DO UPDATE SET
         is_active = true,
         daily_action_count = 5,
         max_daily_actions = 5`,
      [BUDGET_EMP_ID, ORG_ID, TEST_USER_ID, 'Phase9 Trigger Budget Employee', BUDGET_EMP_SLUG],
    );
  });
}

async function teardownFixtures() {
  await withClient(async (c) => {
    const empIds = [EMP_ID, BUDGET_EMP_ID];
    await c.query(
      `DELETE FROM action_receipts
       WHERE employee_id = ANY($1::text[])
          OR action_id IN (SELECT id FROM agent_actions WHERE user_id = $2)`,
      [empIds, TEST_USER_ID],
    );
    await c.query(`DELETE FROM job_queue WHERE data->>'employee_id' = ANY($1::text[])`, [empIds]);
    await c.query(
      `DELETE FROM agent_actions WHERE user_id = $1`,
      [TEST_USER_ID],
    );
    await c.query(`DELETE FROM messages WHERE user_id = $1`, [TEST_USER_ID]);
    await c.query(
      `DELETE FROM agent_employees WHERE id = ANY($1::text[])`,
      [empIds],
    );
    // FK cluster fix: a space may have been created with
    // created_by = TEST_USER_ID in seedFixtures() when the org had no
    // existing unarchived space. Null out spaces.created_by so the user
    // delete below succeeds. spaces.created_by is nullable.
    await c.query(
      `UPDATE spaces SET created_by = NULL WHERE created_by = $1`,
      [TEST_USER_ID],
    );
    await c.query(`DELETE FROM users WHERE id = $1`, [TEST_USER_ID]);
  });
}

before(async () => {
  await seedFixtures();
});

after(async () => {
  await teardownFixtures();
  // Force-exit: db pool keeps the test runner alive after all assertions.
  setTimeout(() => process.exit(0), 100).unref();
});

// ─────────────────────────────────────────────────────────────────────────────

test('1. trigger queues agent_actions row tagged source=trigger action=trigger_dispatch', async () => {
  const { handleEmployeeTrigger } = await import(
    '../src/workers/handlers/employee-trigger.js'
  );

  await handleEmployeeTrigger({
    id: 'test-job-1',
    name: 'employee-trigger',
    data: {
      employee_id: EMP_ID,
      org_id: ORG_ID,
      trigger_kind: 'cron:standup',
      context: { when: 'test' },
      goal: 'generate a test standup reply',
      target_space_id: TEST_SPACE_ID!,
    },
  } as any);

  await withClient(async (c) => {
    const r = await c.query(
      `SELECT source, action, approval_tier, approval_status, params
         FROM agent_actions
        WHERE agent_employee_id = $1 AND action = 'trigger_dispatch'
        ORDER BY created_at DESC LIMIT 1`,
      [EMP_ID],
    );
    assert.ok(r.rows.length >= 1, 'trigger_dispatch action row must exist');
    assert.equal(r.rows[0].source, 'trigger');
    assert.equal(r.rows[0].action, 'trigger_dispatch');
    assert.equal(r.rows[0].approval_tier, 'auto');
    assert.equal(r.rows[0].approval_status, 'pending');
    assert.equal(r.rows[0].params.trigger_kind, 'cron:standup');
    assert.equal(r.rows[0].params.goal, 'generate a test standup reply');
    assert.equal(r.rows[0].params.target_space_id, TEST_SPACE_ID);
    assert.deepEqual(r.rows[0].params.trigger_payload, { when: 'test' });
  });
});

test('2. distinct trigger_kind values are persisted verbatim per invocation', async () => {
  const { handleEmployeeTrigger } = await import(
    '../src/workers/handlers/employee-trigger.js'
  );
  await handleEmployeeTrigger({
    id: 'test-job-2',
    name: 'employee-trigger',
    data: {
      employee_id: EMP_ID,
      org_id: ORG_ID,
      trigger_kind: 'webhook:pr-merged',
      context: { pr_url: 'https://example.com/pr/42' },
      goal: 'acknowledge the merged PR',
      target_space_id: TEST_SPACE_ID!,
    },
  } as any);

  await withClient(async (c) => {
    const r = await c.query(
      `SELECT params FROM agent_actions
        WHERE agent_employee_id = $1 AND params->>'trigger_kind' = 'webhook:pr-merged'
        ORDER BY created_at DESC LIMIT 1`,
      [EMP_ID],
    );
    assert.ok(r.rows.length >= 1, 'webhook trigger row must exist');
    assert.equal(r.rows[0].params.trigger_kind, 'webhook:pr-merged');
    assert.equal(r.rows[0].params.trigger_payload.pr_url, 'https://example.com/pr/42');
  });
});

test('3. employees at the daily action cap are skipped (no row queued)', async () => {
  const { handleEmployeeTrigger } = await import(
    '../src/workers/handlers/employee-trigger.js'
  );

  // Snapshot row count before.
  const before = await withClient(async (c) => {
    const r = await c.query(
      `SELECT count(*)::int AS n FROM agent_actions WHERE agent_employee_id = $1`,
      [BUDGET_EMP_ID],
    );
    return r.rows[0].n as number;
  });

  await handleEmployeeTrigger({
    id: 'test-job-3',
    name: 'employee-trigger',
    data: {
      employee_id: BUDGET_EMP_ID,
      org_id: ORG_ID,
      trigger_kind: 'cron:standup',
      context: {},
      goal: 'should be skipped',
      target_space_id: TEST_SPACE_ID!,
    },
  } as any);

  const after = await withClient(async (c) => {
    const r = await c.query(
      `SELECT count(*)::int AS n FROM agent_actions WHERE agent_employee_id = $1`,
      [BUDGET_EMP_ID],
    );
    return r.rows[0].n as number;
  });
  assert.equal(after, before, 'budget-exhausted employee must not get a new row');
});

test('4. unknown employee id is a clean no-op', async () => {
  const { handleEmployeeTrigger } = await import(
    '../src/workers/handlers/employee-trigger.js'
  );
  // No throw — handler logs and returns.
  await handleEmployeeTrigger({
    id: 'test-job-4',
    name: 'employee-trigger',
    data: {
      employee_id: 'employee-that-does-not-exist-zzz',
      org_id: ORG_ID,
      trigger_kind: 'cron:standup',
      context: {},
      goal: 'noop',
    },
  } as any);
  // Nothing else to assert — absence of throw is the contract.
  assert.ok(true);
});

const HOUR_MS = 60 * 60_000;
const addHook = (slug: string, employeeId: string, enabled = true) => withClient((c) => c.query(
  `INSERT INTO agent_webhooks (id, org_id, agent_employee_id, slug, secret_hash, enabled)
   VALUES (gen_random_uuid()::text, $1, $2, $3, 'test', $4)
   ON CONFLICT (slug) DO UPDATE SET enabled = EXCLUDED.enabled`, [ORG_ID, employeeId, slug, enabled]));
const usedToday = (count: number) => withClient((c) => c.query(
  `UPDATE agent_employees SET daily_action_count = $2, daily_action_reset_at = now() AT TIME ZONE 'UTC' WHERE id = $1`,
  [BUDGET_EMP_ID, count]));
const webhookRows = (employeeId: string) => withClient(async (c) => (await c.query(
  `SELECT approval_status, params FROM agent_actions WHERE agent_employee_id = $1 AND params->>'trigger_kind' = 'webhook'`,
  [employeeId])).rows);
const queueRow = (id: string) => withClient(async (c) => (await c.query(
  `SELECT status, attempts, extract(epoch FROM run_at - now()::timestamp) * 1000 AS in_ms FROM job_queue WHERE id = $1`, [id])).rows[0]);

/** One webhook call, run as the worker runs it: claimed from the queue, put back when the handler asks for later. */
async function runCall(id: string, employeeId: string, slug: string, age = '0 days'): Promise<'done' | 'waits'> {
  const { handleEmployeeTrigger } = await import('../src/workers/handlers/employee-trigger.js');
  const { RetryLaterJobError, deferJob } = await import('../src/lib/queues.js');
  const data = {
    employee_id: employeeId,
    org_id: ORG_ID,
    trigger_kind: 'webhook',
    context: { webhook_slug: slug, webhook_label: 'Orders', payload: { order: 41 } },
    goal: 'process the order',
  };
  await withClient((c) => c.query(
    `INSERT INTO job_queue (id, org_id, queue, name, data, status, attempts, lock_token, locked_by, lock_expires_at, created_at)
     VALUES ($1, $2, 'agent-jobs', 'employee-trigger', $3, 'running', 1, $1, 'test', now() + interval '1 minute', now() - $4::interval)
     ON CONFLICT (id) DO UPDATE SET status = 'running', attempts = job_queue.attempts + 1, lock_token = $1, locked_by = 'test',
       lock_expires_at = now() + interval '1 minute'`,
    [id, ORG_ID, JSON.stringify(data), age]));
  try {
    await handleEmployeeTrigger({ id, name: 'employee-trigger', orgId: ORG_ID, lockToken: id, attempts: 1, data } as any);
    return 'done';
  } catch (err) {
    if (!(err instanceof RetryLaterJobError)) throw err;
    assert.equal(await deferJob(id, id, err.message, err.delayMs), true);
    return 'waits';
  }
}

test('5. a webhook call for an employee at the daily action cap waits in the queue, and is stored once', async () => {
  await addHook('phase9-hook', BUDGET_EMP_ID);
  await usedToday(5);
  assert.equal(await runCall('test-job-5', BUDGET_EMP_ID, 'phase9-hook'), 'waits');
  assert.equal((await webhookRows(BUDGET_EMP_ID)).length, 0, 'nothing is handed out while the employee is at its cap');
  const waiting = await queueRow('test-job-5');
  assert.equal(waiting.status, 'pending');
  assert.equal(waiting.attempts, 0, 'waiting uses up no try');
  assert.ok(Number(waiting.in_ms) <= HOUR_MS + 60_000, `looked at again after an hour at most, got ${waiting.in_ms}`);

  await usedToday(0);
  assert.equal(await runCall('test-job-5', BUDGET_EMP_ID, 'phase9-hook'), 'done');
  assert.equal(await runCall('test-job-5', BUDGET_EMP_ID, 'phase9-hook'), 'done'); // once more, as after a lost answer of the database
  const rows = await webhookRows(BUDGET_EMP_ID);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].approval_status, 'pending');
  assert.deepEqual(rows[0].params.trigger_payload.payload, { order: 41 });
});

test('6. a waiting call is not delivered after its webhook was removed or switched off', async () => {
  await addHook('phase9-hook', BUDGET_EMP_ID);
  await addHook('phase9-hook-off', EMP_ID, false);
  assert.equal(await runCall('test-job-6a', EMP_ID, 'phase9-hook-off'), 'done');
  assert.equal(await runCall('test-job-6b', EMP_ID, 'phase9-hook-gone'), 'done');
  assert.equal(await runCall('test-job-6c', EMP_ID, 'phase9-hook'), 'done'); // another employee's webhook
  assert.equal((await webhookRows(EMP_ID)).length, 0);
  await usedToday(5);
  await addHook('phase9-hook-budget-off', BUDGET_EMP_ID, false);
  assert.equal(await runCall('test-job-6d', BUDGET_EMP_ID, 'phase9-hook-budget-off'), 'done', 'it does not go on waiting either');
});

test('7. no more webhook calls wait than the employee may do in a day, and none longer than three days', async () => {
  await addHook('phase9-hook', BUDGET_EMP_ID);
  await usedToday(5);
  const before = (await webhookRows(BUDGET_EMP_ID)).length;
  for (let i = 1; i <= 5; i++) assert.equal(await runCall(`test-job-7-${i}`, BUDGET_EMP_ID, 'phase9-hook'), 'waits');
  assert.equal(await runCall('test-job-7-6', BUDGET_EMP_ID, 'phase9-hook'), 'done', 'the sixth is not kept');
  assert.equal(await runCall('test-job-7-1', BUDGET_EMP_ID, 'phase9-hook'), 'waits', 'one of the five keeps its place');
  await withClient((c) => c.query(`DELETE FROM job_queue WHERE id = 'test-job-7-5'`));
  assert.equal(await runCall('test-job-7-old', BUDGET_EMP_ID, 'phase9-hook', '73 hours'), 'done');
  assert.equal(await runCall('test-job-7-new', BUDGET_EMP_ID, 'phase9-hook', '71 hours'), 'waits');
  assert.equal((await webhookRows(BUDGET_EMP_ID)).length, before, 'none of them was handed out');
});

test('9. a webhook call for a paused employee waits in the queue; other triggers and a removed employee do not', async () => {
  const { handleEmployeeTrigger } = await import('../src/workers/handlers/employee-trigger.js');
  const set = (change: string) => withClient((c) => c.query(`UPDATE agent_employees SET ${change} WHERE id = $1`, [BUDGET_EMP_ID]));
  await addHook('phase9-hook', BUDGET_EMP_ID);
  await withClient((c) => c.query(`DELETE FROM job_queue WHERE id LIKE 'test-job-%'`));
  const before = (await webhookRows(BUDGET_EMP_ID)).length;
  await usedToday(5);
  for (let i = 1; i <= 4; i++) assert.equal(await runCall(`test-job-9-${i}`, BUDGET_EMP_ID, 'phase9-hook'), 'waits');
  await usedToday(0);
  await set('is_active = false');
  try {
    assert.equal(await runCall('test-job-9', BUDGET_EMP_ID, 'phase9-hook'), 'waits');
    assert.equal(await runCall('test-job-9-6', BUDGET_EMP_ID, 'phase9-hook'), 'done', 'calls that wait for the daily limit count too');
    assert.equal(await runCall('test-job-9-1', BUDGET_EMP_ID, 'phase9-hook'), 'waits', 'and keep their place now that it is paused');
    await handleEmployeeTrigger({
      id: 'test-job-9-standup', name: 'employee-trigger',
      data: { employee_id: BUDGET_EMP_ID, org_id: ORG_ID, trigger_kind: 'cron:standup', context: {}, goal: 'standup' },
    } as any);
    assert.equal((await webhookRows(BUDGET_EMP_ID)).length, before);
    await set('is_active = true');
    assert.equal(await runCall('test-job-9', BUDGET_EMP_ID, 'phase9-hook'), 'done');
    assert.equal((await webhookRows(BUDGET_EMP_ID)).length, before + 1);
    await set('is_active = false, is_deleted = true');
    assert.equal(await runCall('test-job-9-removed', BUDGET_EMP_ID, 'phase9-hook'), 'done');
    assert.equal((await webhookRows(BUDGET_EMP_ID)).length, before + 1);
  } finally {
    await set('is_active = true, is_deleted = false');
  }
});

test('8. a call that could not be stored fails its job, so the queue tries again', async () => {
  const { handleEmployeeTrigger } = await import('../src/workers/handlers/employee-trigger.js');
  // PostgreSQL stores no NUL character, so this write is refused.
  await assert.rejects(handleEmployeeTrigger({
    id: 'test-job-8',
    name: 'employee-trigger',
    data: { employee_id: EMP_ID, org_id: ORG_ID, trigger_kind: 'cron:standup', context: {}, goal: 'a\u0000b' },
  } as any));
});
