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
import { executePlan, type PlanEvent, type PlanStep } from '../src/lib/agent-plans.js';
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
  } = {},
): Promise<string> {
  const planId = randomUUID();
  await client!.query(
    `INSERT INTO agent_plans (id, org_id, user_id, title, steps, status, current_step, context, error)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8::jsonb, $9)`,
    [
      planId,
      orgId,
      creatorId,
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
