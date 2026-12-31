import { isDeepStrictEqual } from 'node:util';
import { Hono } from 'hono';
import { eq, and, desc, inArray, notInArray, or, sql, type SQL } from 'drizzle-orm';
import { db } from '../lib/db.js';
import { agentPlans, tasks } from '@deft/db/schema';
import { readableSpaceSql } from '../lib/space-visibility.js';
import { visibleTaskSql } from '../lib/task-visibility.js';
import { enqueue, QUEUE_NAMES } from '../lib/queues.js';
import {
  assertPlanEmployeeBindable,
  assertPlanMayRun,
  assertPlanStepsAllowedFor,
  createPlanRow,
  PLAN_DRAFT_STEP_EMPLOYEE_ERROR,
  PLAN_EMPLOYEE_UNAVAILABLE_ERROR,
  PLAN_STEP_ID_ERROR,
  planCreatorKeepsRoomsSql,
  PlanAccessError,
  planStepsForStorage,
  planWithDocumentReferences,
  retiredPlanToolRefusal,
  startedPlanSteps,
  type PlanStep,
} from '../lib/agent-plans.js';
import { getActiveOrgMembership } from '../lib/org-membership.js';
import { lockPlanRoomAccess } from '../lib/room-access-lock.js';
import { isDestructiveAction } from '../lib/agent-approval.js';
import { getMCPToolsForAgent } from '../lib/mcp-tools.js';

export const agentPlanRoutes = new Hono();

/**
 * A plan is approved, started, resumed or cancelled by its creator or by an
 * owner/admin of its workspace. A run always executes for the creator.
 */
async function planManagerScope(orgId: string, userId: string): Promise<SQL> {
  const membership = await getActiveOrgMembership(orgId, userId);
  return membership?.role === 'owner' || membership?.role === 'admin'
    ? eq(agentPlans.org_id, orgId)
    : and(eq(agentPlans.org_id, orgId), eq(agentPlans.user_id, userId))!;
}

/**
 * Stamp step metadata without occupying a caller-controlled step-result key
 * in context. Approval replaces any approver supplied with the draft steps.
 */
function withPlanApprover(steps: PlanStep[], userId: string): PlanStep[] {
  return steps.map((step) => ({ ...step, approved_by_user_id: userId }));
}

/** What an owner or admin who decided on somebody's plan is answered with. */
const planReference = (plan: typeof agentPlans.$inferSelect) => ({ id: plan.id, status: plan.status });

/**
 * Pause and abort stay open whoever lost what (stopping is always safe), but
 * a plan whose creator lost one of its rooms is answered with its id and
 * status only (check 13: nothing of the room is shown).
 */
async function stopReply(plan: typeof agentPlans.$inferSelect | undefined, viewerId: string) {
  if (!plan) return plan;
  if (plan.user_id !== viewerId) return planReference(plan);
  const [kept] = await db.select({ id: agentPlans.id }).from(agentPlans)
    .where(and(eq(agentPlans.id, plan.id), eq(agentPlans.org_id, plan.org_id), planCreatorKeepsRoomsSql()))
    .limit(1);
  return kept ? withDestructiveMarks(plan, viewerId) : planReference(plan);
}

/**
 * M7 fix rounds 2 and 3: whether `viewerId` sees the literal document text
 * written for a plan's steps (kept like a pending draft until the step
 * completes): only its creator, who asked for it. Nothing shows where that
 * text came from (Defty may have copied it from a document only the creator
 * can open), so anyone else, and everyone once the plan has ended, sees each
 * text as its size. An owner or admin who decides on the plan is answered
 * without it (planReference).
 */
function readsPlanLiterals(plan: { user_id?: string }, viewerId: string): boolean {
  return plan.user_id === viewerId;
}

function planAccessRefusal(err: unknown) {
  if (!(err instanceof PlanAccessError)) return null;
  // CONN-A final review (O-F2): a retired tool (write_canvas) is a bad request, not an access refusal.
  const retired = retiredPlanToolRefusal(err);
  if (retired) return { body: retired, status: 400 as const };
  if (err.message === PLAN_EMPLOYEE_UNAVAILABLE_ERROR) {
    return { body: { error: err.message, code: 'INVALID_AGENT_EMPLOYEE' }, status: 400 as const };
  }
  // Consult confirm C5: a step id that isn't id-shaped.
  if (err.message === PLAN_STEP_ID_ERROR) return { body: { error: err.message, code: 'VALIDATION_ERROR' }, status: 400 as const };
  // M7 fix round 5: a draft step is never handed to an agent employee.
  return { body: { error: err.message, code: err.message === PLAN_DRAFT_STEP_EMPLOYEE_ERROR ? 'DRAFT_STEP_NOT_FOR_EMPLOYEE' : 'FORBIDDEN' }, status: 403 as const };
}

/**
 * Every plan payload a reviewer sees marks each step `destructive`, computed
 * with the classifier execution uses (lib/agent-plans.ts executePlan): tool
 * name, params, and, for a connected tool, its current annotations
 * (destructiveHint). When the live connected tool cannot be resolved, the
 * mark falls back to name and params. Any stored or client-sent value is
 * replaced. A destructive step waits for its own approval when the plan runs.
 */
async function withDestructiveMarks<T extends {
  steps: unknown; org_id?: string; user_id?: string; status?: string; agent_employee_id?: string | null;
} | undefined>(stored: T, viewerId: string): Promise<T> {
  if (!stored || !Array.isArray(stored.steps)) return stored;
  // M7 (rule C4, fix rounds 2 and 3): every document step and its context
  // entry is shown as references, whenever it was stored; a literal written
  // for a step not yet run only to the plan's creator
  // (lib/agent-plans.ts planWithDocumentReferences).
  const plan = planWithDocumentReferences(stored as NonNullable<T> & { steps: unknown[] },
    // Consult S-F2: a document-touching plan's free text, like its literals, for its creator only.
    { literals: readsPlanLiterals(stored, viewerId), freeText: readsPlanLiterals(stored, viewerId) });
  const hasMcpStep = plan.steps.some((step: any) => String(step?.tool ?? '').startsWith('mcp__'));
  const liveTools = hasMcpStep && plan.org_id
    ? await getMCPToolsForAgent(plan.org_id, plan.agent_employee_id ?? undefined).catch(() => [])
    : [];
  return {
    ...plan,
    steps: plan.steps.map((step: any) => {
      const tool = String(step?.tool ?? '');
      const annotations = liveTools.find((candidate) => candidate.name === tool)?.annotations;
      return { ...step, destructive: isDestructiveAction(tool, step?.params, annotations) };
    }),
  };
}

type PlanStatus = typeof agentPlans.$inferSelect['status'];
const isPlanStatus = (value: string): value is PlanStatus => (agentPlans.status.enumValues as readonly string[]).includes(value);

// GET / — list plans (filter by status, employee)
agentPlanRoutes.get('/', async (c) => {
  try {
    const user = c.get('user');
    const status = c.req.query('status');
    const employeeId = c.req.query('employee_id');

    // Check 13: plans from a room the creator lost leave their list and views.
    const conditions = [eq(agentPlans.org_id, user.org_id), eq(agentPlans.user_id, user.id), planCreatorKeepsRoomsSql()];
    if (status) {
      if (!isPlanStatus(status)) return c.json({ error: 'There is no such status of a plan', code: 'VALIDATION_ERROR' }, 400);
      conditions.push(eq(agentPlans.status, status));
    }
    if (employeeId) {
      conditions.push(eq(agentPlans.agent_employee_id, employeeId));
    }

    const plans = await db
      .select()
      .from(agentPlans)
      .where(and(...conditions))
      .orderBy(desc(agentPlans.created_at))
      .limit(50);

    return c.json(await Promise.all(plans.map((plan) => withDestructiveMarks(plan, user.id))));
  } catch (err) {
    console.error('Failed to list plans:');
    return c.json({ error: 'Failed to list plans', code: 'INTERNAL_ERROR' }, 500);
  }
});

// GET /:id — get plan detail
agentPlanRoutes.get('/:id', async (c) => {
  try {
    const user = c.get('user');
    const planId = c.req.param('id');

    const [plan] = await db
      .select()
      .from(agentPlans)
      .where(and(eq(agentPlans.id, planId), eq(agentPlans.org_id, user.org_id), eq(agentPlans.user_id, user.id), planCreatorKeepsRoomsSql()))
      .limit(1);

    if (!plan) {
      return c.json({ error: 'Plan not found', code: 'NOT_FOUND' }, 404);
    }

    return c.json(await withDestructiveMarks(plan, user.id));
  } catch (err) {
    console.error('Failed to get plan:');
    return c.json({ error: 'Failed to get plan', code: 'INTERNAL_ERROR' }, 500);
  }
});

// POST / — create plan
agentPlanRoutes.post('/', async (c) => {
  try {
    const user = c.get('user');
    const body = await c.req.json();

    if (!body.title || !body.steps || !Array.isArray(body.steps)) {
      return c.json({ error: 'title and steps are required', code: 'VALIDATION_ERROR' }, 400);
    }

    if (body.agent_employee_id != null) {
      if (typeof body.agent_employee_id !== 'string') throw new PlanAccessError(PLAN_EMPLOYEE_UNAVAILABLE_ERROR);
    }

    // A plan is bound only to a room its creator can read (DFX3): the read
    // and run gates would refuse it anyway.
    if (body.conversation_id != null) {
      if (typeof body.conversation_id !== 'string') {
        return c.json({ error: 'conversation_id must be a string', code: 'VALIDATION_ERROR' }, 400);
      }
      // readableSpaceSql reads the room itself (id and workspace given as values).
      const readable = await db.execute(sql`SELECT ${readableSpaceSql(user.id, sql`${body.conversation_id}`, sql`${user.org_id}`)} AS ok`);
      if ((readable.rows[0] as { ok?: boolean } | undefined)?.ok !== true) {
        return c.json({ error: 'Space not found', code: 'NOT_FOUND' }, 404);
      }
    }

    // A plan is bound only to a task its creator can open. Any other id gets the answer of an unknown one.
    if (body.task_id != null) {
      const [task] = typeof body.task_id !== 'string' ? [] : await db.select({ id: tasks.id }).from(tasks)
        .where(and(eq(tasks.id, body.task_id), eq(tasks.org_id, user.org_id), eq(tasks.is_deleted, false), visibleTaskSql(user.id)))
        .limit(1);
      if (!task) return c.json({ error: 'Task not found', code: 'NOT_FOUND' }, 404);
    }

    const { plan_id } = await createPlanRow({
      org_id: user.org_id,
      user_id: user.id,
      agent_employee_id: body.agent_employee_id ?? null,
      conversation_id: body.conversation_id ?? null,
      title: body.title,
      description: body.description ?? null,
      steps: body.steps,
      // Task 3.9 — plan fail-fast + rollback-on-fail modes
      fail_fast: body.fail_fast === true,
      rollback_on_fail: body.rollback_on_fail === true,
      // Task 3.10 — bind the plan to a task so progress events can stream
      task_id: body.task_id ?? null,
      created_via: 'api',
    });

    // Return the full plan row so the external API contract stays identical.
    const [plan] = await db
      .select()
      .from(agentPlans)
      .where(eq(agentPlans.id, plan_id))
      .limit(1);

    return c.json(await withDestructiveMarks(plan, user.id), 201);
  } catch (err) {
    const refusal = planAccessRefusal(err);
    if (refusal) return c.json(refusal.body, refusal.status);
    console.error('Failed to create plan:');
    return c.json({ error: 'Failed to create plan', code: 'INTERNAL_ERROR' }, 500);
  }
});

// PUT /:id — edit plan (only draft or paused)
agentPlanRoutes.put('/:id', async (c) => {
  try {
    const user = c.get('user');
    const planId = c.req.param('id');
    const body = await c.req.json();

    const [existing] = await db
      .select()
      .from(agentPlans)
      .where(and(eq(agentPlans.id, planId), eq(agentPlans.org_id, user.org_id), eq(agentPlans.user_id, user.id), planCreatorKeepsRoomsSql()))
      .limit(1);

    if (!existing) {
      return c.json({ error: 'Plan not found', code: 'NOT_FOUND' }, 404);
    }

    await assertPlanEmployeeBindable(existing.org_id, existing.agent_employee_id, user.id, existing.user_id);
    if (existing.status !== 'draft' && existing.status !== 'paused') {
      return c.json(
        { error: 'Can only edit plans in draft or paused status', code: 'INVALID_STATE' },
        400,
      );
    }

    const updates: Record<string, any> = { updated_at: new Date() };
    if (body.title) updates.title = body.title;
    if (body.description !== undefined) updates.description = body.description;
    /** The steps as they are stored, from the plan as it is then. */
    let editedSteps: ((stored: PlanStep[]) => PlanStep[]) | undefined;
    if (body.steps) {
      await assertPlanStepsAllowedFor(user.org_id, user.id, body.steps, existing.agent_employee_id);
      // M7 fix round 1 (I2): an edited plan stores no document text either.
      // Consult confirm C5: the caller sets none of the fields the executor
      // writes; each step keeps the stored step's, matched by id.
      editedSteps = (stored) => planStepsForStorage(body.steps as any[]).map((step: any) => {
        const prior = stored.find((one) => one.id === step.id);
        return {
          ...step,
          approved_by_user_id: prior?.approved_by_user_id,
          status: prior?.status ?? 'pending',
          ...(typeof prior?.error === 'string' ? { error: prior.error } : {}),
          ...(prior && prior.result !== undefined ? { result: prior.result } : {}),
          ...(prior?.content_omitted === true ? { content_omitted: true } : {}),
        };
      });
    }

    // The room rule and the state are part of the update itself, read under
    // the creator's room-access lock and the plan's room-row locks (check 13).
    const editable = and(eq(agentPlans.id, planId), eq(agentPlans.org_id, user.org_id), eq(agentPlans.user_id, user.id),
      inArray(agentPlans.status, ['draft', 'paused']), planCreatorKeepsRoomsSql());
    let started = false;
    const [updated] = await db.transaction(async (tx) => {
      await lockPlanRoomAccess(tx, existing.org_id, existing.user_id, planId);
      if (editedSteps) {
        const [held] = await tx.select({ steps: agentPlans.steps }).from(agentPlans)
          .where(editable).for('update');
        // Nothing is said of a plan that is not this person's to edit any more.
        if (!held) return [];
        const stored = (held.steps ?? []) as PlanStep[];
        const nextSteps = editedSteps(stored);
        updates.steps = nextSteps;
        const firstRunnableIndex = nextSteps.findIndex(
          (step) => step.status === 'pending' || step.status === 'waiting_approval',
        );
        updates.current_step = firstRunnableIndex === -1 ? nextSteps.length : firstRunnableIndex;
        const begun = await startedPlanSteps(tx, existing.org_id, existing.user_id, planId);
        const input = ({ tool, params }: PlanStep) => JSON.parse(JSON.stringify({ tool, params: params ?? {} })) as unknown;
        started = nextSteps.some((step) => {
          if (!begun.has(step.id) || step.status === 'completed' || step.status === 'skipped') return false;
          const prior = planStepsForStorage(stored).find((one) => one.id === step.id);
          return !prior || !isDeepStrictEqual(input(prior), input(step));
        });
        if (started) return [];
      }
      return tx
        .update(agentPlans)
        .set(updates)
        .where(editable)
        .returning();
    });
    if (started) return c.json({ error: 'This step was already started. Ask for a new plan for the rest.', code: 'STEP_STARTED' }, 409);
    if (!updated) return c.json({ error: 'Plan not found', code: 'NOT_FOUND' }, 404);

    return c.json(await withDestructiveMarks(updated, user.id));
  } catch (err) {
    const refusal = planAccessRefusal(err);
    if (refusal) return c.json(refusal.body, refusal.status);
    console.error('Failed to update plan:');
    return c.json({ error: 'Failed to update plan', code: 'INTERNAL_ERROR' }, 500);
  }
});

// POST /:id/approve — set status to 'approved'
agentPlanRoutes.post('/:id/approve', async (c) => {
  try {
    const user = c.get('user');
    const planId = c.req.param('id');

    const [plan] = await db
      .select()
      .from(agentPlans)
      .where(and(eq(agentPlans.id, planId), await planManagerScope(user.org_id, user.id), planCreatorKeepsRoomsSql()))
      .limit(1);

    if (!plan) {
      return c.json({ error: 'Plan not found', code: 'NOT_FOUND' }, 404);
    }

    await assertPlanEmployeeBindable(plan.org_id, plan.agent_employee_id, user.id, plan.user_id);
    if (plan.status !== 'draft' && plan.status !== 'paused') {
      return c.json(
        { error: 'Can only approve plans in draft or paused status', code: 'INVALID_STATE' },
        400,
      );
    }

    await assertPlanStepsAllowedFor(plan.org_id, plan.user_id, plan.steps, plan.agent_employee_id);

    const [updated] = await db.transaction(async (tx) => {
      await lockPlanRoomAccess(tx, plan.org_id, plan.user_id, planId);
      const approvable = and(
        eq(agentPlans.id, planId),
        eq(agentPlans.org_id, plan.org_id),
        inArray(agentPlans.status, ['draft', 'paused']),
        planCreatorKeepsRoomsSql(),
      );
      const [held] = await tx
        .select({ steps: agentPlans.steps, agent_employee_id: agentPlans.agent_employee_id })
        .from(agentPlans)
        .where(approvable)
        .limit(1)
        .for('update');
      if (!held) return [];
      await assertPlanStepsAllowedFor(plan.org_id, plan.user_id, held.steps, held.agent_employee_id);
      return tx
        .update(agentPlans)
        .set({ status: 'approved', steps: withPlanApprover((held.steps ?? []) as PlanStep[], user.id), updated_at: new Date() })
        .where(approvable)
        .returning();
    });
    if (!updated) return c.json({ error: 'Plan not found', code: 'NOT_FOUND' }, 404);

    return c.json(updated.user_id === user.id ? await withDestructiveMarks(updated, user.id) : planReference(updated));
  } catch (err) {
    const refusal = planAccessRefusal(err);
    if (refusal) return c.json(refusal.body, refusal.status);
    console.error('Failed to approve plan:');
    return c.json({ error: 'Failed to approve plan', code: 'INTERNAL_ERROR' }, 500);
  }
});

// POST /:id/execute — enqueue plan-executor job
agentPlanRoutes.post('/:id/execute', async (c) => {
  try {
    const user = c.get('user');
    const planId = c.req.param('id');

    const [plan] = await db
      .select()
      .from(agentPlans)
      .where(and(eq(agentPlans.id, planId), await planManagerScope(user.org_id, user.id), planCreatorKeepsRoomsSql()))
      .limit(1);

    if (!plan) {
      return c.json({ error: 'Plan not found', code: 'NOT_FOUND' }, 404);
    }

    await assertPlanEmployeeBindable(plan.org_id, plan.agent_employee_id, user.id, plan.user_id);
    if (plan.agent_employee_id) await assertPlanMayRun(plan.org_id, planId);
    if (plan.status !== 'approved') {
      return c.json(
        { error: 'Plan must be approved before execution', code: 'INVALID_STATE' },
        400,
      );
    }

    await enqueue(QUEUE_NAMES.AGENT_JOBS, 'plan-executor', {
      planId,
      orgId: plan.org_id,
      userId: plan.user_id,
    });

    return c.json({ message: 'Plan execution enqueued', planId });
  } catch (err) {
    const refusal = planAccessRefusal(err);
    if (refusal) return c.json(refusal.body, refusal.status);
    console.error('Failed to enqueue plan execution:');
    return c.json({ error: 'Failed to enqueue plan execution', code: 'INTERNAL_ERROR' }, 500);
  }
});

// POST /:id/pause — set status to 'paused'
agentPlanRoutes.post('/:id/pause', async (c) => {
  try {
    const user = c.get('user');
    const planId = c.req.param('id');

    const [plan] = await db
      .select()
      .from(agentPlans)
      .where(and(eq(agentPlans.id, planId), eq(agentPlans.org_id, user.org_id), eq(agentPlans.user_id, user.id)))
      .limit(1);

    if (!plan) {
      return c.json({ error: 'Plan not found', code: 'NOT_FOUND' }, 404);
    }

    if (plan.status !== 'executing') {
      return c.json(
        { error: 'Can only pause executing plans', code: 'INVALID_STATE' },
        400,
      );
    }

    const [updated] = await db
      .update(agentPlans)
      .set({ status: 'paused', updated_at: new Date() })
      .where(and(
        eq(agentPlans.id, planId),
        eq(agentPlans.org_id, user.org_id),
        eq(agentPlans.user_id, user.id),
        eq(agentPlans.status, 'executing'),
      ))
      .returning();

    if (!updated) {
      return c.json(
        { error: 'Can only pause executing plans', code: 'INVALID_STATE' },
        400,
      );
    }

    return c.json(await stopReply(updated, user.id));
  } catch (err) {
    console.error('Failed to pause plan:');
    return c.json({ error: 'Failed to pause plan', code: 'INTERNAL_ERROR' }, 500);
  }
});

// POST /:id/resume — set status to 'executing', enqueue executor
agentPlanRoutes.post('/:id/resume', async (c) => {
  try {
    const user = c.get('user');
    const planId = c.req.param('id');

    const [plan] = await db
      .select()
      .from(agentPlans)
      .where(and(eq(agentPlans.id, planId), await planManagerScope(user.org_id, user.id), planCreatorKeepsRoomsSql()))
      .limit(1);

    if (!plan) {
      return c.json({ error: 'Plan not found', code: 'NOT_FOUND' }, 404);
    }

    await assertPlanEmployeeBindable(plan.org_id, plan.agent_employee_id, user.id, plan.user_id);
    if (plan.status !== 'paused') {
      return c.json(
        { error: 'Can only resume paused plans', code: 'INVALID_STATE' },
        400,
      );
    }

    await assertPlanStepsAllowedFor(plan.org_id, plan.user_id, plan.steps, plan.agent_employee_id);
    if (plan.agent_employee_id) await assertPlanMayRun(plan.org_id, planId);

    const resumed = await db.transaction(async (tx) => {
      await lockPlanRoomAccess(tx, plan.org_id, plan.user_id, planId);
      const resumable = and(
        eq(agentPlans.id, planId),
        eq(agentPlans.org_id, plan.org_id),
        eq(agentPlans.status, 'paused'),
        planCreatorKeepsRoomsSql(),
      );
      const [held] = await tx
        .select({ steps: agentPlans.steps, agent_employee_id: agentPlans.agent_employee_id })
        .from(agentPlans)
        .where(resumable)
        .limit(1)
        .for('update');
      if (!held) return undefined;
      await assertPlanStepsAllowedFor(plan.org_id, plan.user_id, held.steps, held.agent_employee_id);
      if (held.agent_employee_id) await assertPlanMayRun(plan.org_id, planId, tx);
      // Mark any waiting_approval steps as pending so they can re-execute
      const steps = ((held.steps ?? []) as PlanStep[]).map((step) =>
        step.status === 'waiting_approval' ? { ...step, status: 'pending' as const } : step,
      );
      const [row] = await tx
        .update(agentPlans)
        .set({ status: 'approved', steps: withPlanApprover(steps, user.id), updated_at: new Date() })
        .where(resumable)
        .returning({ id: agentPlans.id });
      // Its job in the same step: an older job that fails meanwhile pauses a plan without one (pauseGivenUpPlan).
      if (row) await enqueue(QUEUE_NAMES.AGENT_JOBS, 'plan-executor', { planId, orgId: plan.org_id, userId: plan.user_id }, { executor: tx });
      return row;
    });
    if (!resumed) return c.json({ error: 'Plan not found', code: 'NOT_FOUND' }, 404);

    return c.json({ message: 'Plan resumed and execution enqueued', planId });
  } catch (err) {
    const refusal = planAccessRefusal(err);
    if (refusal) return c.json(refusal.body, refusal.status);
    console.error('Failed to resume plan:');
    return c.json({ error: 'Failed to resume plan', code: 'INTERNAL_ERROR' }, 500);
  }
});

// POST /:id/abort — set status to 'failed'
agentPlanRoutes.post('/:id/abort', async (c) => {
  try {
    const user = c.get('user');
    const planId = c.req.param('id');

    const [plan] = await db
      .select()
      .from(agentPlans)
      .where(and(eq(agentPlans.id, planId), await planManagerScope(user.org_id, user.id)))
      .limit(1);

    if (!plan) {
      return c.json({ error: 'Plan not found', code: 'NOT_FOUND' }, 404);
    }

    const alreadyEnded = () => c.json({ error: 'Plan is already in a terminal state', code: 'INVALID_STATE' }, 400);
    if (plan.status === 'completed' || plan.status === 'failed') return alreadyEnded();

    // M7 fix round 2: an ended plan keeps no literal document text in its steps.
    const settled = planWithDocumentReferences({ steps: plan.steps, context: plan.context }, { freeText: true });
    const [updated] = await db
      .update(agentPlans)
      .set({ status: 'failed', error: 'Aborted by user', steps: settled.steps, context: settled.context, updated_at: new Date() })
      .where(and(eq(agentPlans.id, planId), eq(agentPlans.org_id, plan.org_id), notInArray(agentPlans.status, ['completed', 'failed'])))
      .returning();
    // It ended meanwhile, and keeps what it holds now.
    if (!updated) return alreadyEnded();

    return c.json(await stopReply(updated, user.id));
  } catch (err) {
    console.error('Failed to abort plan:');
    return c.json({ error: 'Failed to abort plan', code: 'INTERNAL_ERROR' }, 500);
  }
});
