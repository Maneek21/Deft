/**
 * Regression tests for concurrent plan execution, pause, abort and resume.
 *
 * Uses PostgreSQL row locks and triggers for deterministic interleaving, with
 * bounded waits on every lock wait and async completion.
 *
 * Run only against a disposable DB:
 *   pnpm --filter @deft/api exec tsx --test test/agent-plan-stop-pause-race-db.test.ts
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';
import { Hono } from 'hono';
import pg from 'pg';
import { closeDb } from '../src/lib/db.js';
import { executePlan, PLAN_ROOM_LOST_ERROR, type PlanEvent, type PlanStep } from '../src/lib/agent-plans.js';
import { WRITE_CANVAS_RETIRED_ERROR } from '../src/lib/legacy-notes.js';
import { agentPlanRoutes } from '../src/routes/agent-plans.js';
import { safeTestDatabaseUrl } from './fixtures/safe-test-database.js';

const databaseUrl = safeTestDatabaseUrl();
const unavailable = databaseUrl ? '' : 'Set DEFT_TEST_DATABASE_URL to a disposable test database';

const suffix = randomUUID().slice(0, 8);
const orgId = randomUUID();
const otherOrgId = randomUUID();
const creatorId = randomUUID();
const memberId = randomUUID();
const otherOrgUserId = randomUUID();
const projectId = randomUUID();
const projectName = `Plan Race Project ${suffix}`;

const WAIT_LIMIT_MS = 10_000;
const LOCK_POLL_ATTEMPTS = 200;
const LOCK_POLL_INTERVAL_MS = 25;

let client: pg.Client | undefined;
let seeded = false;

function appAs(userId: string, userOrgId = orgId, role = 'member') {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', {
      id: userId,
      org_id: userOrgId,
      email: `${userId}@example.test`,
      role,
    } as any);
    await next();
  });
  app.route('/api/agent-plans', agentPlanRoutes);
  return app;
}

async function postPlan(
  userId: string,
  planId: string,
  verb: 'pause' | 'abort' | 'approve' | 'resume',
  userOrgId = orgId,
  role = 'member',
) {
  const res = await appAs(userId, userOrgId, role).request(`/api/agent-plans/${planId}/${verb}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : null) as Record<string, any> };
}

async function putPlan(
  userId: string,
  planId: string,
  body: Record<string, unknown>,
  userOrgId = orgId,
  role = 'member',
) {
  const res = await appAs(userId, userOrgId, role).request(`/api/agent-plans/${planId}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : null) as Record<string, any> };
}

async function within<T>(work: Promise<T>, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${WAIT_LIMIT_MS} ms`)), WAIT_LIMIT_MS);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Hold an uncommitted row update on `holder`, start `work` so it reads the
 * pre-commit snapshot and blocks on `holder`'s lock, then commit `holder` and
 * return `work`'s result.
 */
async function interleaveOnRowLock<T>(
  holdChange: (holder: pg.Client) => Promise<void>,
  work: () => Promise<T>,
  label: string,
  queryPattern?: string,
): Promise<T> {
  const holder = new pg.Client({ connectionString: databaseUrl, connectionTimeoutMillis: 3000, lock_timeout: 5000, statement_timeout: WAIT_LIMIT_MS });
  await holder.connect();
  let pending: Promise<T> | undefined;
  try {
    await holder.query('BEGIN');
    const { rows } = await holder.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
    const pid = rows[0]!.pid;
    await holdChange(holder);
    pending = work();
    pending.catch(() => undefined);

    let blocked = false;
    for (let attempt = 0; attempt < LOCK_POLL_ATTEMPTS && !blocked; attempt += 1) {
      const { rows: [row] } = await client!.query<{ n: number }>(
        queryPattern
          ? 'SELECT count(*)::int AS n FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid)) AND query ILIKE $2'
          : 'SELECT count(*)::int AS n FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))',
        queryPattern ? [pid, queryPattern] : [pid],
      );
      blocked = (row?.n ?? 0) > 0;
      if (!blocked) await new Promise((resolve) => setTimeout(resolve, LOCK_POLL_INTERVAL_MS));
    }
    assert.ok(blocked, `${label}: concurrent operation did not block on held row lock`);
    await holder.query('COMMIT');
    return await within(pending, label);
  } catch (err) {
    await holder.query('ROLLBACK').catch(() => undefined);
    if (pending) await within(pending.catch(() => undefined), `${label} cleanup`).catch(() => undefined);
    throw err;
  } finally {
    await holder.end().catch(() => undefined);
  }
}

async function insertPlan(
  steps: PlanStep[],
  options: {
    status?: 'draft' | 'approved' | 'executing' | 'paused' | 'completed' | 'failed';
    currentStep?: number;
    context?: Record<string, unknown>;
    error?: string | null;
    conversationId?: string | null;
  } = {},
): Promise<string> {
  const planId = randomUUID();
  await client!.query(
    `INSERT INTO agent_plans (id, org_id, user_id, conversation_id, title, steps, status, current_step, context, error)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9::jsonb, $10)`,
    [
      planId,
      orgId,
      creatorId,
      options.conversationId ?? null,
      `Race plan ${planId.slice(0, 8)}`,
      JSON.stringify(steps),
      options.status ?? 'approved',
      options.currentStep ?? 0,
      JSON.stringify({ created_via: 'api', ...(options.context ?? {}) }),
      options.error ?? null,
    ],
  );
  return planId;
}

async function planRow(planId: string) {
  const { rows: [row] } = await client!.query<{
    status: string;
    error: string | null;
    current_step: number;
    steps: PlanStep[];
    context: Record<string, any>;
  }>('SELECT status, error, current_step, steps, context FROM agent_plans WHERE id = $1 AND org_id = $2', [planId, orgId]);
  assert.ok(row, `plan ${planId} missing`);
  return row;
}

async function taskCountByTitle(title: string): Promise<number> {
  const { rows: [row] } = await client!.query<{ n: number }>(
    'SELECT count(*)::int AS n FROM tasks WHERE org_id = $1 AND title = $2 AND is_deleted = false',
    [orgId, title],
  );
  return row?.n ?? 0;
}

function taskStep(id: string, title: string, status: PlanStep['status'] = 'pending'): PlanStep {
  return {
    id,
    description: `Create ${title}`,
    tool: 'create_task',
    params: { title, project_name: projectName },
    status,
  };
}

before(async () => {
  if (unavailable) return;
  client = new pg.Client({ connectionString: databaseUrl, connectionTimeoutMillis: 3000, lock_timeout: 5000, statement_timeout: WAIT_LIMIT_MS });
  await client.connect();

  await client.query(
    `INSERT INTO orgs (id, name, slug)
     VALUES ($1, 'Plan Race Org', $2), ($3, 'Other Race Org', $4)`,
    [orgId, `plan-race-${suffix}`, otherOrgId, `plan-race-other-${suffix}`],
  );
  seeded = true;

  for (const [id, name] of [
    [creatorId, 'Nora Creator'],
    [memberId, 'Owen Member'],
    [otherOrgUserId, 'Priya Foreign'],
  ] as const) {
    await client.query(
      "INSERT INTO users (id, email, name, kind, is_agent) VALUES ($1, $2, $3, 'human', false)",
      [id, `${id}@example.test`, name],
    );
  }

  await client.query(
    `INSERT INTO org_members (id, org_id, user_id, role, is_active)
     VALUES
       ($1, $2, $3, 'member', true),
       ($4, $2, $5, 'member', true),
       ($6, $7, $8, 'owner', true)`,
    [
      randomUUID(), orgId, creatorId,
      randomUUID(), memberId,
      randomUUID(), otherOrgId, otherOrgUserId,
    ],
  );

  await client.query(
    'INSERT INTO projects (id, org_id, name, prefix, lead_id) VALUES ($1, $2, $3, $4, $5)',
    [projectId, orgId, projectName, `PR${suffix.slice(0, 4)}`.toUpperCase(), creatorId],
  );
});

after(async () => {
  try {
    if (seeded && client) {
      await client.query("DELETE FROM job_queue WHERE org_id = $1 OR data->>'orgId' = $1", [orgId]).catch(() => {});
      await client.query('DELETE FROM space_members WHERE space_id IN (SELECT id FROM spaces WHERE org_id = $1)', [orgId]).catch(() => {});
      for (const table of [
        'notifications',
        'attention_items',
        'action_receipts',
        'agent_action_approvers',
        'agent_actions',
        'audit_log',
        'task_activity',
        'task_comments',
        'tasks',
        'agent_plans',
        'spaces',
        'projects',
      ]) {
        await client.query(`DELETE FROM ${table} WHERE org_id = $1`, [orgId]).catch(() => {});
      }
      await client.query('DELETE FROM org_members WHERE org_id = ANY($1::text[])', [[orgId, otherOrgId]]);
      await client.query('DELETE FROM orgs WHERE id = ANY($1::text[])', [[orgId, otherOrgId]]);
      await client.query('DELETE FROM users WHERE id = ANY($1::text[])', [[creatorId, memberId, otherOrgUserId]]);
    }
  } finally {
    await client?.end().catch(() => undefined);
    await closeDb();
  }
});

test('aborting before the executor claims a plan stops execution without misleading events', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const title = `Lost stop task ${randomUUID().slice(0, 8)}`;
  const planId = await insertPlan([taskStep('step-1', title)], { status: 'approved' });
  const events: PlanEvent[] = [];

  await interleaveOnRowLock(
    async (holder) => {
      await holder.query(
        "UPDATE agent_plans SET status = 'failed', error = 'Aborted by user', updated_at = now() WHERE id = $1",
        [planId],
      );
    },
    () => executePlan(planId, orgId, creatorId, (event) => events.push(event)),
    'abort before initial claim',
    '%update "agent_plans"%',
  );

  const row = await planRow(planId);
  assert.equal(row.status, 'failed');
  assert.equal(row.error, 'Aborted by user');
  assert.equal(row.current_step, 0);
  assert.equal(await taskCountByTitle(title), 0, 'failed claim must execute no steps');
  assert.deepEqual(events, [], 'failed claim must emit no misleading events');
});

test('pausing an executing plan cannot reopen a completed or aborted plan and enforces org and creator scope', async (t) => {
  if (unavailable) return t.skip(unavailable);

  // Scoped refusal for non-creator and foreign org.
  const scopedPlan = await insertPlan([taskStep('step-1', `Scoped ${suffix}`)], { status: 'executing' });
  assert.equal((await postPlan(memberId, scopedPlan, 'pause')).status, 404);
  assert.equal((await postPlan(otherOrgUserId, scopedPlan, 'pause', otherOrgId, 'owner')).status, 404);
  assert.equal((await planRow(scopedPlan)).status, 'executing');

  // Race against completion: pause reads executing, completion commits first.
  const completingPlan = await insertPlan([taskStep('step-1', `Done ${suffix}`, 'completed')], {
    status: 'executing',
    currentStep: 1,
  });
  const pauseVsComplete = await interleaveOnRowLock(
    async (holder) => {
      await holder.query(
        "UPDATE agent_plans SET status = 'completed', error = NULL, updated_at = now() WHERE id = $1",
        [completingPlan],
      );
    },
    () => postPlan(creatorId, completingPlan, 'pause'),
    'pause racing completion',
    '%update "agent_plans"%',
  );
  assert.equal(pauseVsComplete.status, 400);
  assert.equal(pauseVsComplete.body.code, 'INVALID_STATE');
  assert.equal((await planRow(completingPlan)).status, 'completed');

  // Race against abort: pause reads executing, abort commits first.
  const abortingPlan = await insertPlan([taskStep('step-1', `Aborted ${suffix}`)], { status: 'executing' });
  const pauseVsAbort = await interleaveOnRowLock(
    async (holder) => {
      await holder.query(
        "UPDATE agent_plans SET status = 'failed', error = 'Aborted by user', updated_at = now() WHERE id = $1",
        [abortingPlan],
      );
    },
    () => postPlan(creatorId, abortingPlan, 'pause'),
    'pause racing abort',
    '%update "agent_plans"%',
  );
  assert.equal(pauseVsAbort.status, 400);
  assert.equal(pauseVsAbort.body.code, 'INVALID_STATE');
  const afterAbort = await planRow(abortingPlan);
  assert.equal(afterAbort.status, 'failed');
  assert.equal(afterAbort.error, 'Aborted by user');
});

test('winning pause during step execution preserves applied progress without replaying on resume', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const title1 = `First step ${randomUUID().slice(0, 8)}`;
  const title2 = `Second step ${randomUUID().slice(0, 8)}`;
  const planId = await insertPlan([taskStep('step-1', title1), taskStep('step-2', title2)], { status: 'approved' });
  const triggerFn = `pause_on_task_${randomUUID().replaceAll('-', '').slice(0, 16)}`;

  await client!.query(
    `CREATE FUNCTION ${triggerFn}() RETURNS trigger LANGUAGE plpgsql AS $$
     BEGIN
       UPDATE agent_plans SET status = 'paused', updated_at = now()
       WHERE id = '${planId}' AND org_id = '${orgId}' AND status = 'executing';
       RETURN NEW;
     END $$`,
  );
  await client!.query(
    `CREATE TRIGGER ${triggerFn} AFTER INSERT ON tasks FOR EACH ROW
     WHEN (NEW.org_id = '${orgId}' AND NEW.title = '${title1}')
     EXECUTE FUNCTION ${triggerFn}()`,
  );

  const firstEvents: PlanEvent[] = [];
  try {
    await within(
      executePlan(planId, orgId, creatorId, (event) => firstEvents.push(event)),
      'execute plan paused during step 1',
    );
  } finally {
    await client!.query(`DROP FUNCTION ${triggerFn}() CASCADE`).catch(() => undefined);
  }

  const paused = await planRow(planId);
  assert.equal(paused.status, 'paused', 'winning pause must stay paused');
  assert.equal(paused.current_step, 1, 'applied step progress must advance current_step');
  assert.equal(paused.steps[0]?.status, 'completed');
  assert.ok(paused.steps[0]?.result?.task_id, 'applied step result must be preserved');
  assert.equal(paused.steps[1]?.status, 'pending');
  assert.equal(await taskCountByTitle(title1), 1);
  assert.equal(await taskCountByTitle(title2), 0, 'step after pause must not execute');
  assert.deepEqual(
    firstEvents.map((e) => e.type),
    ['step:start', 'step:complete', 'plan:pause'],
  );

  // Resume and complete: step 1 must not replay, step 2 runs once.
  const resumed = await postPlan(creatorId, planId, 'resume');
  assert.equal(resumed.status, 200, JSON.stringify(resumed.body));
  const secondEvents: PlanEvent[] = [];
  await within(
    executePlan(planId, orgId, creatorId, (event) => secondEvents.push(event)),
    'execute resumed plan',
  );

  const done = await planRow(planId);
  assert.equal(done.status, 'completed');
  assert.equal(done.current_step, 2);
  assert.equal(await taskCountByTitle(title1), 1, 'already-applied step must not replay');
  assert.equal(await taskCountByTitle(title2), 1);
  assert.deepEqual(
    secondEvents.map((e) => e.type),
    ['step:start', 'step:complete', 'plan:complete'],
  );
});

test('winning pause right before completion is not overwritten by plan completion', async (t) => {
  if (unavailable) return t.skip(unavailable);
  const title = `Final step ${randomUUID().slice(0, 8)}`;
  const planId = await insertPlan([taskStep('step-1', title)], { status: 'approved' });
  const triggerFn = `pause_before_done_${randomUUID().replaceAll('-', '').slice(0, 16)}`;

  await client!.query(
    `CREATE FUNCTION ${triggerFn}() RETURNS trigger LANGUAGE plpgsql AS $$
     BEGIN
       UPDATE agent_plans SET status = 'paused', updated_at = now()
       WHERE id = NEW.id AND org_id = NEW.org_id AND status = 'executing';
       RETURN NEW;
     END $$`,
  );
  await client!.query(
    `CREATE TRIGGER ${triggerFn} AFTER UPDATE ON agent_plans FOR EACH ROW
     WHEN (NEW.id = '${planId}' AND NEW.status = 'executing' AND NEW.current_step = 1)
     EXECUTE FUNCTION ${triggerFn}()`,
  );

  const events: PlanEvent[] = [];
  try {
    await within(
      executePlan(planId, orgId, creatorId, (event) => events.push(event)),
      'execute 1-step plan paused before final completion write',
    );
  } finally {
    await client!.query(`DROP FUNCTION ${triggerFn}() CASCADE`).catch(() => undefined);
  }

  const row = await planRow(planId);
  assert.equal(row.status, 'paused', 'completion must not overwrite a winning pause');
  assert.equal(row.current_step, 1);
  assert.equal(row.steps[0]?.status, 'completed');
  assert.equal(await taskCountByTitle(title), 1);
  assert.deepEqual(events.map((e) => e.type), ['step:start', 'step:complete', 'plan:pause']);
});

test('abort during approval-gated step or step execution keeps failed status, scrubs literals, and preserves applied progress', async (t) => {
  if (unavailable) return t.skip(unavailable);

  // 1. Abort while approval-gated step inserts its pending action must not be overwritten to paused.
  await client!.query("UPDATE orgs SET trust_level = 'conservative' WHERE id = $1", [orgId]);
  const approvalTriggerFn = `abort_on_action_${randomUUID().replaceAll('-', '').slice(0, 16)}`;
  const approvalPlanId = await insertPlan([
    taskStep('step-1', `Reviewed ${randomUUID().slice(0, 8)}`),
    {
      id: 'step-2',
      description: 'Inspect task',
      tool: 'get_task_detail',
      params: { task_identifier: '$step.step-1.result.task_id' },
      depends_on: ['step-1'],
      status: 'pending',
    },
  ], { status: 'approved' });
  await client!.query(
    `CREATE FUNCTION ${approvalTriggerFn}() RETURNS trigger LANGUAGE plpgsql AS $$
     BEGIN
       UPDATE agent_plans SET status = 'failed', error = 'Aborted by user', updated_at = now()
       WHERE id = NEW.plan_id AND org_id = NEW.org_id AND status = 'executing';
       RETURN NEW;
     END $$`,
  );
  await client!.query(
    `CREATE TRIGGER ${approvalTriggerFn} AFTER INSERT ON agent_actions FOR EACH ROW
     WHEN (NEW.org_id = '${orgId}' AND NEW.plan_id = '${approvalPlanId}')
     EXECUTE FUNCTION ${approvalTriggerFn}()`,
  );
  const approvalEvents: PlanEvent[] = [];
  try {
    await within(
      executePlan(approvalPlanId, orgId, creatorId, (event) => approvalEvents.push(event)),
      'abort during waiting_approval write',
    );
  } finally {
    await client!.query(`DROP FUNCTION ${approvalTriggerFn}() CASCADE`).catch(() => undefined);
    await client!.query("UPDATE orgs SET trust_level = 'standard' WHERE id = $1", [orgId]);
  }
  const abortedApproval = await planRow(approvalPlanId);
  assert.equal(abortedApproval.status, 'failed');
  assert.equal(abortedApproval.error, 'Aborted by user');
  assert.ok(!approvalEvents.some((e) => e.type === 'plan:pause'), 'aborted plan must not emit plan:pause');
  assert.ok(approvalEvents.some((e) => e.type === 'plan:fail'));

  // 2. Abort route racing with step progress preserves committed step progress and scrubs document literals.
  const secretBody = `private-draft-${randomUUID().slice(0, 8)}`;
  const abortRacePlanId = await insertPlan([
    taskStep('step-1', `Concurrent progress ${suffix}`, 'running'),
    {
      id: 'step-2',
      description: 'Write note',
      tool: 'create_note',
      params: { title: 'Draft note', content: secretBody, visibility: 'private' },
      status: 'pending',
    },
  ], { status: 'executing', currentStep: 0 });

  const abortRes = await interleaveOnRowLock(
    async (holder) => {
      const updatedSteps: PlanStep[] = [
        { ...taskStep('step-1', `Concurrent progress ${suffix}`, 'completed'), result: { task_id: 'task-applied-1' } },
        {
          id: 'step-2',
          description: 'Write note',
          tool: 'create_note',
          params: { title: 'Draft note', content: secretBody, visibility: 'private' },
          status: 'pending',
        },
      ];
      await holder.query(
        `UPDATE agent_plans
            SET steps = $2::jsonb,
                context = context || $3::jsonb,
                current_step = 1,
                updated_at = now()
          WHERE id = $1`,
        [abortRacePlanId, JSON.stringify(updatedSteps), JSON.stringify({ 'step-1': { result: { task_id: 'task-applied-1' } } })],
      );
    },
    () => postPlan(creatorId, abortRacePlanId, 'abort'),
    'abort racing concurrent step progress',
    '%update "agent_plans"%',
  );
  assert.equal(abortRes.status, 200, JSON.stringify(abortRes.body));
  const afterAbortRace = await planRow(abortRacePlanId);
  assert.equal(afterAbortRace.status, 'failed');
  assert.equal(afterAbortRace.error, 'Aborted by user');
  assert.equal(afterAbortRace.current_step, 1);
  assert.equal(afterAbortRace.steps[0]?.status, 'completed', 'abort must preserve committed step progress');
  assert.equal(afterAbortRace.steps[0]?.result?.task_id, 'task-applied-1');
  assert.equal(afterAbortRace.context['step-1']?.result?.task_id, 'task-applied-1');
  assert.ok(!JSON.stringify(afterAbortRace.steps).includes(secretBody), 'aborted plan must keep literal document text scrubbed');

  // 3. Abort committed while step 1 is executing preserves step 1's applied progress,
  // keeps failed status, scrubs unexecuted document literals, and stops before step 2.
  const abortMidTitle = `Abort mid-step ${randomUUID().slice(0, 8)}`;
  const abortMidSecret = `mid-draft-${randomUUID().slice(0, 8)}`;
  const abortMidPlanId = await insertPlan([
    taskStep('step-1', abortMidTitle),
    {
      id: 'step-2',
      description: 'Write follow-up note',
      tool: 'create_note',
      params: { title: 'Follow-up', content: abortMidSecret, visibility: 'private' },
      status: 'pending',
    },
  ], { status: 'approved' });
  const abortMidTriggerFn = `abort_on_task_${randomUUID().replaceAll('-', '').slice(0, 16)}`;
  await client!.query(
    `CREATE FUNCTION ${abortMidTriggerFn}() RETURNS trigger LANGUAGE plpgsql AS $$
     BEGIN
       UPDATE agent_plans SET status = 'failed', error = 'Aborted by user', updated_at = now()
       WHERE id = '${abortMidPlanId}' AND org_id = '${orgId}' AND status = 'executing';
       RETURN NEW;
     END $$`,
  );
  await client!.query(
    `CREATE TRIGGER ${abortMidTriggerFn} AFTER INSERT ON tasks FOR EACH ROW
     WHEN (NEW.org_id = '${orgId}' AND NEW.title = '${abortMidTitle}')
     EXECUTE FUNCTION ${abortMidTriggerFn}()`,
  );
  const abortMidEvents: PlanEvent[] = [];
  try {
    await within(
      executePlan(abortMidPlanId, orgId, creatorId, (event) => abortMidEvents.push(event)),
      'execute plan aborted during step 1',
    );
  } finally {
    await client!.query(`DROP FUNCTION ${abortMidTriggerFn}() CASCADE`).catch(() => undefined);
  }
  const afterAbortMid = await planRow(abortMidPlanId);
  assert.equal(afterAbortMid.status, 'failed');
  assert.equal(afterAbortMid.error, 'Aborted by user');
  assert.equal(afterAbortMid.current_step, 1);
  assert.equal(afterAbortMid.steps[0]?.status, 'completed');
  assert.ok(afterAbortMid.steps[0]?.result?.task_id);
  assert.equal(afterAbortMid.steps[1]?.status, 'pending');
  assert.equal(await taskCountByTitle(abortMidTitle), 1);
  assert.ok(!JSON.stringify(afterAbortMid.steps).includes(abortMidSecret), 'aborted plan must scrub unexecuted document literals');
  assert.deepEqual(abortMidEvents.map((e) => e.type), ['step:start', 'step:complete', 'plan:fail']);
});

test('resume and approve preserve concurrent step completion and refuse unseen edits', async (t) => {
  if (unavailable) return t.skip(unavailable);

  // 1. Resume preserves a concurrent completion of step 1 instead of writing stale running state.
  const resumeProgressPlan = await insertPlan(
    [taskStep('step-1', `Step A ${suffix}`, 'running'), taskStep('step-2', `Step B ${suffix}`, 'pending')],
    { status: 'paused', currentStep: 0 },
  );
  const resumeProgressRes = await interleaveOnRowLock(
    async (holder) => {
      const completedSteps: PlanStep[] = [
        { ...taskStep('step-1', `Step A ${suffix}`, 'completed'), result: { task_id: 'task-done-9' } },
        taskStep('step-2', `Step B ${suffix}`, 'pending'),
      ];
      await holder.query(
        'UPDATE agent_plans SET steps = $2::jsonb, current_step = 1, updated_at = now() WHERE id = $1',
        [resumeProgressPlan, JSON.stringify(completedSteps)],
      );
    },
    () => postPlan(creatorId, resumeProgressPlan, 'resume'),
    'resume racing concurrent step completion',
  );
  assert.equal(resumeProgressRes.status, 200, JSON.stringify(resumeProgressRes.body));
  const afterResumeProgress = await planRow(resumeProgressPlan);
  assert.equal(afterResumeProgress.status, 'approved');
  assert.equal(afterResumeProgress.current_step, 1);
  assert.equal(afterResumeProgress.steps[0]?.status, 'completed');
  assert.equal(afterResumeProgress.steps[0]?.result?.task_id, 'task-done-9');

  // 2. Resume refuses an unseen step edit rather than overwriting or authorizing it.
  const resumeEditPlan = await insertPlan([taskStep('step-1', `Original ${suffix}`, 'waiting_approval')], { status: 'paused' });
  // Keep description unchanged so a params-only edit is sufficient.
  const unseenStep = {
    ...taskStep('step-1', `Unseen Edit ${suffix}`, 'waiting_approval'),
    description: `Create Original ${suffix}`,
  };
  const resumeEditRes = await interleaveOnRowLock(
    async (holder) => {
      await holder.query(
        'UPDATE agent_plans SET steps = $2::jsonb, updated_at = now() WHERE id = $1',
        [resumeEditPlan, JSON.stringify([unseenStep])],
      );
    },
    () => postPlan(creatorId, resumeEditPlan, 'resume'),
    'resume racing unseen step edit',
  );
  assert.equal(resumeEditRes.status, 409);
  assert.equal(resumeEditRes.body.code, 'PLAN_CHANGED');
  const afterResumeEdit = await planRow(resumeEditPlan);
  assert.equal(afterResumeEdit.status, 'paused');
  assert.equal(afterResumeEdit.steps[0]?.params.title, `Unseen Edit ${suffix}`);
  assert.equal(afterResumeEdit.steps[0]?.approved_by_user_id, undefined, 'unseen edit must never be authorized');

  const jobs = async () => (await client!.query(
    "SELECT id FROM job_queue WHERE org_id = $1 AND name = 'plan-executor' AND data->>'planId' = $2",
    [orgId, resumeEditPlan],
  )).rows.length;
  assert.equal(await jobs(), 0);
  assert.equal(afterResumeEdit.steps[0]?.status, 'waiting_approval');
  assert.equal((await postPlan(creatorId, resumeEditPlan, 'resume')).status, 200);
  const retried = await planRow(resumeEditPlan);
  assert.equal(retried.steps[0]?.status, 'pending');
  assert.equal(retried.steps[0]?.approved_by_user_id, creatorId);
  assert.equal(await jobs(), 1);

  // 3. Approve refuses an unseen step edit rather than overwriting or authorizing it.
  const approveEditPlan = await insertPlan([taskStep('step-1', `Draft Original ${suffix}`, 'pending')], { status: 'draft' });
  const unseenDraftStep = taskStep('step-1', `Draft Unseen ${suffix}`, 'pending');
  const approveEditRes = await interleaveOnRowLock(
    async (holder) => {
      await holder.query(
        'UPDATE agent_plans SET steps = $2::jsonb, updated_at = now() WHERE id = $1',
        [approveEditPlan, JSON.stringify([unseenDraftStep])],
      );
    },
    () => postPlan(creatorId, approveEditPlan, 'approve'),
    'approve racing unseen step edit',
  );
  assert.equal(approveEditRes.status, 409);
  assert.equal(approveEditRes.body.code, 'PLAN_CHANGED');
  const afterApproveEdit = await planRow(approveEditPlan);
  assert.equal(afterApproveEdit.status, 'draft');
  assert.equal(afterApproveEdit.steps[0]?.params.title, `Draft Unseen ${suffix}`);
  assert.equal(afterApproveEdit.steps[0]?.approved_by_user_id, undefined, 'unseen edit must never be authorized');
  assert.equal((await postPlan(creatorId, approveEditPlan, 'approve')).status, 200);
  const approved = await planRow(approveEditPlan);
  assert.equal(approved.steps[0]?.params.title, `Draft Unseen ${suffix}`);
  assert.equal(approved.steps[0]?.approved_by_user_id, creatorId);
});

test('editing a paused plan recomputes current_step for deletion and insertion before settled work without replaying completed effects', async (t) => {
  if (unavailable) return t.skip(unavailable);

  // 1. Removing the finished first step from a paused two-step plan resets current_step to 0
  // so the remaining step runs once on resume.
  const delTitle1 = `Delete done ${randomUUID().slice(0, 8)}`;
  const delTitle2 = `Delete remain ${randomUUID().slice(0, 8)}`;
  const deletePlanId = await insertPlan(
    [
      { ...taskStep('step-1', delTitle1, 'completed'), result: { task_id: 'done-task-1' } },
      taskStep('step-2', delTitle2, 'pending'),
    ],
    { status: 'paused', currentStep: 1 },
  );
  const deleteEdit = await putPlan(creatorId, deletePlanId, {
    steps: [taskStep('step-2', delTitle2)],
  });
  assert.equal(deleteEdit.status, 200, JSON.stringify(deleteEdit.body));
  assert.equal((await planRow(deletePlanId)).current_step, 0);

  assert.equal((await postPlan(creatorId, deletePlanId, 'resume')).status, 200);
  await within(executePlan(deletePlanId, orgId, creatorId), 'execute after deleting completed first step');
  const afterDelete = await planRow(deletePlanId);
  assert.equal(afterDelete.status, 'completed');
  assert.equal(afterDelete.current_step, 1);
  assert.equal(afterDelete.steps[0]?.status, 'completed');
  assert.equal(await taskCountByTitle(delTitle1), 0);
  assert.equal(await taskCountByTitle(delTitle2), 1);

  // 2. Inserting a new step before a completed step and a skipped step runs the new step and
  // remaining work once while skipping the already completed and skipped steps.
  const insTitle0 = `Insert before ${randomUUID().slice(0, 8)}`;
  const insTitle1 = `Already done ${randomUUID().slice(0, 8)}`;
  const insTitleSkip = `Already skipped ${randomUUID().slice(0, 8)}`;
  const insTitle2 = `After settled ${randomUUID().slice(0, 8)}`;
  const insertPlanId = await insertPlan(
    [
      taskStep('step-1', insTitle1, 'pending'),
      { ...taskStep('step-skip', insTitleSkip, 'skipped') },
      taskStep('step-2', insTitle2, 'pending'),
    ],
    { status: 'approved', currentStep: 0 },
  );

  // Pause right after step-1 commits its real task so step-1 has a live completed effect.
  const pauseFn = `pause_after_step1_${randomUUID().replaceAll('-', '').slice(0, 16)}`;
  await client!.query(
    `CREATE FUNCTION ${pauseFn}() RETURNS trigger LANGUAGE plpgsql AS $$
     BEGIN
       UPDATE agent_plans SET status = 'paused', updated_at = now()
       WHERE id = '${insertPlanId}' AND org_id = '${orgId}' AND status = 'executing';
       RETURN NEW;
     END $$`,
  );
  await client!.query(
    `CREATE TRIGGER ${pauseFn} AFTER INSERT ON tasks FOR EACH ROW
     WHEN (NEW.org_id = '${orgId}' AND NEW.title = '${insTitle1}')
     EXECUTE FUNCTION ${pauseFn}()`,
  );
  try {
    await within(executePlan(insertPlanId, orgId, creatorId), 'run step-1 before pause');
  } finally {
    await client!.query(`DROP FUNCTION ${pauseFn}() CASCADE`).catch(() => undefined);
  }
  assert.equal(await taskCountByTitle(insTitle1), 1);

  const insertEdit = await putPlan(creatorId, insertPlanId, {
    steps: [
      taskStep('step-0', insTitle0),
      taskStep('step-1', insTitle1),
      taskStep('step-skip', insTitleSkip),
      taskStep('step-2', insTitle2),
    ],
  });
  assert.equal(insertEdit.status, 200, JSON.stringify(insertEdit.body));
  const afterInsertEdit = await planRow(insertPlanId);
  assert.equal(afterInsertEdit.current_step, 0);
  assert.deepEqual(afterInsertEdit.steps.map((s) => s.status), ['pending', 'completed', 'skipped', 'pending']);

  assert.equal((await postPlan(creatorId, insertPlanId, 'resume')).status, 200);
  const insertEvents: PlanEvent[] = [];
  await within(
    executePlan(insertPlanId, orgId, creatorId, (event) => insertEvents.push(event)),
    'execute after inserting before completed and skipped steps',
  );
  const afterInsertRun = await planRow(insertPlanId);
  assert.equal(afterInsertRun.status, 'completed');
  assert.equal(afterInsertRun.current_step, 4);
  assert.deepEqual(afterInsertRun.steps.map((s) => s.status), ['completed', 'completed', 'skipped', 'completed']);
  assert.equal(await taskCountByTitle(insTitle0), 1);
  assert.equal(await taskCountByTitle(insTitle1), 1, 'completed effect must not replay');
  assert.equal(await taskCountByTitle(insTitleSkip), 0, 'skipped step must not run');
  assert.equal(await taskCountByTitle(insTitle2), 1);
  assert.deepEqual(
    insertEvents.filter((e) => e.type === 'step:start').map((e) => e.stepId),
    ['step-0', 'step-2'],
  );
});

test('executor bounds stale high cursors and preserves running, failed-at-cursor, and failed-before-cursor semantics across edits and reorders', async (t) => {
  if (unavailable) return t.skip(unavailable);

  // 1. Stale high cursor without PUT still executes pending work and skips completed work.
  const staleDone = `Stale done ${randomUUID().slice(0, 8)}`;
  const stalePending = `Stale pending ${randomUUID().slice(0, 8)}`;
  const stalePlanId = await insertPlan(
    [
      { ...taskStep('step-1', staleDone, 'completed'), result: { task_id: 'stale-done-1' } },
      taskStep('step-2', stalePending, 'pending'),
    ],
    { status: 'approved', currentStep: 5 },
  );
  await within(executePlan(stalePlanId, orgId, creatorId), 'execute plan with stale high cursor');
  const afterStale = await planRow(stalePlanId);
  assert.equal(afterStale.status, 'completed');
  assert.equal(afterStale.current_step, 2);
  assert.equal(await taskCountByTitle(staleDone), 0);
  assert.equal(await taskCountByTitle(stalePending), 1);

  // 2. Running step survives a pause/edit (deletion before it) and stale high cursor without PUT.
  const runDone = `Run done ${randomUUID().slice(0, 8)}`;
  const runMid = `Run mid ${randomUUID().slice(0, 8)}`;
  const runTail = `Run tail ${randomUUID().slice(0, 8)}`;
  const runningEditPlanId = await insertPlan(
    [
      { ...taskStep('step-1', runDone, 'completed'), result: { task_id: 'run-done-1' } },
      taskStep('step-2', runMid, 'running'),
      taskStep('step-3', runTail, 'pending'),
    ],
    { status: 'paused', currentStep: 1 },
  );
  const runningEdit = await putPlan(creatorId, runningEditPlanId, {
    steps: [taskStep('step-2', runMid), taskStep('step-3', runTail)],
  });
  assert.equal(runningEdit.status, 200, JSON.stringify(runningEdit.body));
  assert.equal((await planRow(runningEditPlanId)).current_step, 0, 'running step must remain the cursor');
  assert.equal((await postPlan(creatorId, runningEditPlanId, 'resume')).status, 200);
  await within(executePlan(runningEditPlanId, orgId, creatorId), 'execute paused running step after edit');
  assert.equal((await planRow(runningEditPlanId)).status, 'completed');
  assert.equal(await taskCountByTitle(runMid), 1);
  assert.equal(await taskCountByTitle(runTail), 1);

  const staleRunTitle = `Stale running ${randomUUID().slice(0, 8)}`;
  const staleRunningPlanId = await insertPlan(
    [
      { ...taskStep('step-1', `Stale run done ${suffix}`, 'completed'), result: { task_id: 'run-done-2' } },
      taskStep('step-2', staleRunTitle, 'running'),
    ],
    { status: 'approved', currentStep: 4 },
  );
  await within(executePlan(staleRunningPlanId, orgId, creatorId), 'execute running step with stale high cursor');
  assert.equal((await planRow(staleRunningPlanId)).status, 'completed');
  assert.equal(await taskCountByTitle(staleRunTitle), 1);

  // 3. Failed-at-cursor (paused retry) retries without PUT and after deletion/reordering via PUT.
  const retryDirectTitle = `Retry direct ${randomUUID().slice(0, 8)}`;
  const retryDirectAfter = `Retry direct after ${randomUUID().slice(0, 8)}`;
  const retryDirectPlanId = await insertPlan(
    [
      { ...taskStep('step-1', `Retry done ${suffix}`, 'completed'), result: { task_id: 'retry-done-1' } },
      { ...taskStep('step-2', retryDirectTitle, 'failed'), error: 'Transient failure' },
      taskStep('step-3', retryDirectAfter, 'pending'),
    ],
    { status: 'paused', currentStep: 1 },
  );
  assert.equal((await postPlan(creatorId, retryDirectPlanId, 'resume')).status, 200);
  await within(executePlan(retryDirectPlanId, orgId, creatorId), 'execute failed-at-cursor without PUT');
  const afterRetryDirect = await planRow(retryDirectPlanId);
  assert.equal(afterRetryDirect.status, 'completed');
  assert.equal(afterRetryDirect.current_step, 3);
  assert.equal(await taskCountByTitle(retryDirectTitle), 1);
  assert.equal(await taskCountByTitle(retryDirectAfter), 1);

  // 4. Failed-before-cursor without PUT does not replay the passed failure while running later work once.
  const passedDirectTitle = `Passed direct ${randomUUID().slice(0, 8)}`;
  const passedDirectAfter = `Passed direct after ${randomUUID().slice(0, 8)}`;
  const passedDirectPlanId = await insertPlan(
    [
      { ...taskStep('step-1', passedDirectTitle, 'failed'), error: 'Recovered earlier' },
      taskStep('step-2', passedDirectAfter, 'pending'),
    ],
    { status: 'paused', currentStep: 1 },
  );
  assert.equal((await postPlan(creatorId, passedDirectPlanId, 'resume')).status, 200);
  await within(executePlan(passedDirectPlanId, orgId, creatorId), 'execute failed-before-cursor without PUT');
  const afterPassedDirect = await planRow(passedDirectPlanId);
  assert.equal(afterPassedDirect.status, 'failed');
  assert.match(afterPassedDirect.error ?? '', /1 plan step failed/);
  assert.equal(await taskCountByTitle(passedDirectTitle), 0, 'failed-before-cursor must not replay');
  assert.equal(await taskCountByTitle(passedDirectAfter), 1);

  // 5. Reordering and inserting before both a passed failure (idx 0 < cursor 1) and a paused
  // retry (idx 1 >= cursor 1) preserves each step's identity.
  const mixInsertTitle = `Mix insert ${randomUUID().slice(0, 8)}`;
  const mixPassedTitle = `Mix passed ${randomUUID().slice(0, 8)}`;
  const mixRetryTitle = `Mix retry ${randomUUID().slice(0, 8)}`;
  const mixPendingTitle = `Mix pending ${randomUUID().slice(0, 8)}`;
  const mixedPlanId = await insertPlan(
    [
      { ...taskStep('step-passed', mixPassedTitle, 'failed'), error: 'Moved past earlier' },
      { ...taskStep('step-retry', mixRetryTitle, 'failed'), error: 'Paused here for retry' },
      taskStep('step-pending', mixPendingTitle, 'pending'),
    ],
    { status: 'paused', currentStep: 1 },
  );
  const mixedEdit = await putPlan(creatorId, mixedPlanId, {
    steps: [
      taskStep('step-new', mixInsertTitle),
      taskStep('step-pending', mixPendingTitle),
      taskStep('step-passed', mixPassedTitle),
      { ...taskStep('step-retry', mixRetryTitle), failure_passed: true },
    ],
  });
  assert.equal(mixedEdit.status, 200, JSON.stringify(mixedEdit.body));
  const afterMixedEdit = await planRow(mixedPlanId);
  assert.equal(afterMixedEdit.current_step, 0);
  assert.equal(afterMixedEdit.steps[2]?.failure_passed, true);
  assert.equal(afterMixedEdit.steps[3]?.failure_passed, undefined);

  assert.equal((await postPlan(creatorId, mixedPlanId, 'resume')).status, 200);
  await within(executePlan(mixedPlanId, orgId, creatorId), 'execute reordered mixed failure plan');
  const afterMixedRun = await planRow(mixedPlanId);
  assert.equal(afterMixedRun.status, 'failed');
  assert.match(afterMixedRun.error ?? '', /1 plan step failed/);
  assert.equal(afterMixedRun.steps[0]?.status, 'completed');
  assert.equal(afterMixedRun.steps[1]?.status, 'completed');
  assert.equal(afterMixedRun.steps[2]?.status, 'failed');
  assert.equal(afterMixedRun.steps[3]?.status, 'completed');
  assert.equal(await taskCountByTitle(mixInsertTitle), 1);
  assert.equal(await taskCountByTitle(mixPendingTitle), 1);
  assert.equal(await taskCountByTitle(mixPassedTitle), 0, 'passed failure must stay skipped after reorder');
  assert.equal(await taskCountByTitle(mixRetryTitle), 1, 'paused retry must run once after reorder');
});

test('skipping settled steps preserves step policy and room-claim checks', async (t) => {
  if (unavailable) return t.skip(unavailable);

  // 1. Policy refusal on a later pending step still triggers after skipping a completed step.
  const policyBefore = `Policy before ${randomUUID().slice(0, 8)}`;
  const policyDone = `Policy done ${randomUUID().slice(0, 8)}`;
  const passedTitle = `Already passed ${suffix}`;
  const policyPlanId = await insertPlan(
    [
      taskStep('step-0', policyBefore, 'pending'),
      { ...taskStep('step-1', policyDone, 'completed'), result: { task_id: 'policy-done-1' } },
      {
        id: 'step-2',
        description: 'Retired canvas write',
        tool: 'write_canvas',
        params: { space_name: 'general', content: 'draft' },
        status: 'pending',
      },
      taskStep('step-3', passedTitle, 'failed'),
    ],
    { status: 'approved', currentStep: 4 },
  );
  await within(executePlan(policyPlanId, orgId, creatorId), 'execute plan with settled step before retired tool');
  const afterPolicy = await planRow(policyPlanId);
  assert.equal(afterPolicy.status, 'paused');
  assert.equal(afterPolicy.error, WRITE_CANVAS_RETIRED_ERROR);
  assert.equal(afterPolicy.current_step, 2);
  assert.equal(afterPolicy.steps[0]?.status, 'completed');
  assert.equal(afterPolicy.steps[1]?.status, 'completed');
  assert.equal(afterPolicy.steps[2]?.status, 'failed');
  assert.equal(await taskCountByTitle(policyBefore), 1);
  assert.equal(await taskCountByTitle(policyDone), 0);

  // An old cursor was ahead of new work. The next pause moved it back,
  // but the failure already passed must stay passed on the following resume.
  assert.equal(afterPolicy.steps[3]?.failure_passed, true);
  const next = taskStep('step-4', `New task ${suffix}`);
  const edit = await putPlan(creatorId, policyPlanId, {
    steps: [taskStep('step-3', passedTitle), next],
  });
  assert.equal(edit.status, 200);
  assert.equal((await planRow(policyPlanId)).current_step, 1);
  assert.equal((await postPlan(creatorId, policyPlanId, 'resume')).status, 200);
  await within(executePlan(policyPlanId, orgId, creatorId), 'resume after correcting a stale cursor');
  assert.equal(await taskCountByTitle(passedTitle), 0);
  assert.equal(await taskCountByTitle(`New task ${suffix}`), 1);

  // 2. Room-access claim check still stops execution after skipping a completed step.
  const roomId = randomUUID();
  const claimBefore = `Claim before ${randomUUID().slice(0, 8)}`;
  const claimDone = `Claim done ${randomUUID().slice(0, 8)}`;
  const claimAfter = `Claim after ${randomUUID().slice(0, 8)}`;
  const loseRoomFn = `lose_room_on_task_${randomUUID().replaceAll('-', '').slice(0, 16)}`;

  await client!.query(
    "INSERT INTO spaces (id, org_id, name, type, created_by) VALUES ($1, $2, $3, 'private', $4)",
    [roomId, orgId, `plan-claim-room-${suffix}`, creatorId],
  );
  await client!.query(
    'INSERT INTO space_members (id, space_id, user_id) VALUES ($1, $2, $3)',
    [randomUUID(), roomId, creatorId],
  );

  const claimPlanId = await insertPlan(
    [
      taskStep('step-0', claimBefore, 'pending'),
      { ...taskStep('step-1', claimDone, 'completed'), result: { task_id: 'claim-done-1' } },
      taskStep('step-2', claimAfter, 'pending'),
    ],
    { status: 'approved', currentStep: 0, conversationId: roomId },
  );

  await client!.query(
    `CREATE FUNCTION ${loseRoomFn}() RETURNS trigger LANGUAGE plpgsql AS $$
     BEGIN
       DELETE FROM space_members WHERE space_id = '${roomId}' AND user_id = '${creatorId}';
       RETURN NEW;
     END $$`,
  );
  await client!.query(
    `CREATE TRIGGER ${loseRoomFn} AFTER INSERT ON tasks FOR EACH ROW
     WHEN (NEW.org_id = '${orgId}' AND NEW.title = '${claimBefore}')
     EXECUTE FUNCTION ${loseRoomFn}()`,
  );
  try {
    await within(executePlan(claimPlanId, orgId, creatorId), 'execute plan losing room before step after settled work');
  } finally {
    await client!.query(`DROP FUNCTION ${loseRoomFn}() CASCADE`).catch(() => undefined);
    await client!.query('DELETE FROM space_members WHERE space_id = $1', [roomId]).catch(() => undefined);
    await client!.query('DELETE FROM spaces WHERE org_id = $1 AND id = $2', [orgId, roomId]).catch(() => undefined);
  }

  const afterClaim = await planRow(claimPlanId);
  assert.equal(afterClaim.status, 'paused');
  assert.equal(afterClaim.error, PLAN_ROOM_LOST_ERROR);
  assert.equal(await taskCountByTitle(claimBefore), 1);
  assert.equal(await taskCountByTitle(claimDone), 0);
  assert.equal(await taskCountByTitle(claimAfter), 0, 'step after lost room must not run');
});

test('late completion merge does not jump current_step past new pending work inserted before the running step', async (t) => {
  if (unavailable) return t.skip(unavailable);

  const title0 = `Late inserted ${randomUUID().slice(0, 8)}`;
  const title1 = `Late running ${randomUUID().slice(0, 8)}`;
  const title2 = `Late trailing ${randomUUID().slice(0, 8)}`;
  const planId = await insertPlan(
    [taskStep('step-1', title1, 'pending'), taskStep('step-2', title2, 'pending')],
    { status: 'approved', currentStep: 0 },
  );

  const editedWhileRunning = JSON.stringify([
    taskStep('step-0', title0, 'pending'),
    taskStep('step-1', title1, 'running'),
    taskStep('step-2', title2, 'pending'),
  ]);
  const triggerFn = `insert_before_running_${randomUUID().replaceAll('-', '').slice(0, 16)}`;
  await client!.query(
    `CREATE FUNCTION ${triggerFn}() RETURNS trigger LANGUAGE plpgsql AS $$
     BEGIN
       UPDATE agent_plans
          SET status = 'paused',
              current_step = 0,
              steps = $steps$${editedWhileRunning}$steps$::jsonb,
              updated_at = now()
        WHERE id = '${planId}' AND org_id = '${orgId}' AND status = 'executing';
       RETURN NEW;
     END $$`,
  );
  await client!.query(
    `CREATE TRIGGER ${triggerFn} AFTER INSERT ON tasks FOR EACH ROW
     WHEN (NEW.org_id = '${orgId}' AND NEW.title = '${title1}')
     EXECUTE FUNCTION ${triggerFn}()`,
  );

  try {
    await within(executePlan(planId, orgId, creatorId), 'execute step-1 while pending step-0 is inserted before it');
  } finally {
    await client!.query(`DROP FUNCTION ${triggerFn}() CASCADE`).catch(() => undefined);
  }

  const paused = await planRow(planId);
  assert.equal(paused.status, 'paused');
  assert.equal(paused.current_step, 0, 'late merge must keep cursor at newly inserted pending work');
  assert.deepEqual(paused.steps.map((s) => s.status), ['pending', 'completed', 'pending']);
  assert.ok(paused.steps[1]?.result?.task_id, 'late completion result must be preserved');
  assert.equal(await taskCountByTitle(title0), 0);
  assert.equal(await taskCountByTitle(title1), 1);
  assert.equal(await taskCountByTitle(title2), 0);

  assert.equal((await postPlan(creatorId, planId, 'resume')).status, 200);
  await within(executePlan(planId, orgId, creatorId), 'resume after late merge with earlier pending step');
  const done = await planRow(planId);
  assert.equal(done.status, 'completed');
  assert.equal(done.current_step, 3);
  assert.equal(await taskCountByTitle(title0), 1);
  assert.equal(await taskCountByTitle(title1), 1, 'completed step must not replay');
  assert.equal(await taskCountByTitle(title2), 1);
});
