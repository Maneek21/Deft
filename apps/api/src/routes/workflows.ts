import { Hono } from 'hono';
import { eq, and, desc, getTableColumns, sql } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../lib/db.js';
import { projects, tasks, workflowRules, workflowRuns } from '@deft/db/schema';
import { taskHiddenFromGuestSql, visibleTaskCondition } from '../lib/task-visibility.js';
import { peopleViewer } from '../lib/people-visibility.js';

// A workspace rule acts on every task (it can assign one to its author, who
// would then read it), so a guest, who sees only the tasks of their projects
// (lib/task-visibility.ts), cannot create, change or delete one. The role is
// read from org_members, not the session.
async function guestRefusal(orgId: string, userId: string): Promise<Response | null> {
  if (!(await peopleViewer(orgId, userId)).guest) return null;
  return Response.json({ error: 'A guest cannot manage workflow rules', code: 'FORBIDDEN' }, { status: 403 });
}

export const workflowRoutes = new Hono();

// Task 5.7 — supported v1 trigger + action kinds. CRUD validates payloads
// against these so the executor never has to defend against unknown shapes.
const SUPPORTED_TRIGGER_TYPES = new Set(['task.status_changed']);
const SUPPORTED_ACTION_KINDS = new Set(['add_comment', 'assign_to', 'add_label', 'notify']);

const runEnvelopeSchema = z.object({
  actions: z.array(z.object({
    kind: z.enum(['add_comment', 'assign_to', 'add_label', 'notify', 'unblock_dependents', 'unknown']).catch('unknown'),
    ok: z.boolean(),
  })),
});

// Checks every shape the executor (workers/handlers/workflow-execute.ts)
// reads: it runs action_config.actions[] whenever that is an array, whatever
// the action_type, and otherwise { kind: action_type, ...action_config }, so a
// `kind` inside the config would win. Deferred kinds (unblock_dependents)
// therefore stay unavailable through each of them.
function validateActionConfig(actionType: string, actionConfig: unknown): string | null {
  const cfg = (actionConfig ?? {}) as Record<string, unknown>;
  const actions = (cfg as any).actions;
  if (actions !== undefined || actionType === 'composite') {
    // Multi-action shape: action_type 'composite' with action_config.actions=[...]
    if (!Array.isArray(actions) || actions.length === 0) {
      return 'action_config.actions[] required for composite workflows';
    }
    for (const a of actions) {
      if (!a || !SUPPORTED_ACTION_KINDS.has(a.kind)) {
        return `unsupported action kind: ${a?.kind}`;
      }
    }
    if (actionType !== 'composite' && !SUPPORTED_ACTION_KINDS.has(actionType)) {
      return `unsupported action_type: ${actionType}`;
    }
    return null;
  }
  if (!SUPPORTED_ACTION_KINDS.has(actionType)) {
    return `unsupported action_type: ${actionType}`;
  }
  if (cfg.kind !== undefined && cfg.kind !== actionType) {
    return `unsupported action kind: ${String(cfg.kind)}`;
  }
  return null;
}

// GET /api/workflows — list all rules for org
workflowRoutes.get('/', async (c) => {
  const user = c.get('user');
  // A guest, who cannot manage rules (guestRefusal), is not shown the
  // workspace's rules either; members, admins and owners are.
  if ((await peopleViewer(user.org_id, user.id)).guest) return c.json([]);

  const rules = await db.select()
    .from(workflowRules)
    .where(eq(workflowRules.org_id, user.org_id))
    .orderBy(desc(workflowRules.created_at));

  return c.json(rules);
});

// POST /api/workflows — create rule
workflowRoutes.post('/', async (c) => {
  const user = c.get('user');
  const refused = await guestRefusal(user.org_id, user.id);
  if (refused) return refused;
  const body = await c.req.json();
  const { name, trigger_type, trigger_config, action_type, action_config, is_active } = body;

  if (!name || !trigger_type || !trigger_config || !action_type || !action_config) {
    return c.json({ error: 'name, trigger_type, trigger_config, action_type, and action_config are required', code: 'VALIDATION_ERROR' }, 400);
  }
  if (!SUPPORTED_TRIGGER_TYPES.has(trigger_type)) {
    return c.json({ error: `unsupported trigger_type: ${trigger_type}`, code: 'VALIDATION_ERROR' }, 400);
  }
  const actionErr = validateActionConfig(action_type, action_config);
  if (actionErr) {
    return c.json({ error: actionErr, code: 'VALIDATION_ERROR' }, 400);
  }

  const [rule] = await db.insert(workflowRules).values({
    org_id: user.org_id,
    name,
    trigger_type,
    trigger_config,
    action_type,
    action_config,
    is_active: is_active === undefined ? true : !!is_active,
    created_by: user.id,
  }).returning();

  return c.json(rule, 201);
});

// PATCH /api/workflows/:id — update rule
workflowRoutes.patch('/:id', async (c) => {
  const user = c.get('user');
  const refused = await guestRefusal(user.org_id, user.id);
  if (refused) return refused;
  const id = c.req.param('id');
  const body = await c.req.json();
  const { name, trigger_type, trigger_config, action_type, action_config, is_active } = body;

  if (trigger_type !== undefined && !SUPPORTED_TRIGGER_TYPES.has(trigger_type)) {
    return c.json({ error: `unsupported trigger_type: ${trigger_type}`, code: 'VALIDATION_ERROR' }, 400);
  }
  if (action_type !== undefined || action_config !== undefined) {
    // Validate the rule as it will be stored, not just the fields sent.
    const [current] = await db.select({ action_type: workflowRules.action_type, action_config: workflowRules.action_config })
      .from(workflowRules)
      .where(and(eq(workflowRules.id, id), eq(workflowRules.org_id, user.org_id)))
      .limit(1);
    if (!current) {
      return c.json({ error: 'Workflow rule not found', code: 'NOT_FOUND' }, 404);
    }
    const actionErr = validateActionConfig(action_type ?? current.action_type, action_config ?? current.action_config);
    if (actionErr) {
      return c.json({ error: actionErr, code: 'VALIDATION_ERROR' }, 400);
    }
  }

  const updates: Record<string, unknown> = { updated_at: new Date() };
  if (name !== undefined) updates.name = name;
  if (trigger_type !== undefined) updates.trigger_type = trigger_type;
  if (trigger_config !== undefined) updates.trigger_config = trigger_config;
  if (action_type !== undefined) updates.action_type = action_type;
  if (action_config !== undefined) updates.action_config = action_config;
  if (is_active !== undefined) updates.is_active = is_active;

  const [updated] = await db.update(workflowRules)
    .set(updates)
    .where(and(eq(workflowRules.id, id), eq(workflowRules.org_id, user.org_id)))
    .returning();

  if (!updated) {
    return c.json({ error: 'Workflow rule not found', code: 'NOT_FOUND' }, 404);
  }

  return c.json(updated);
});

// DELETE /api/workflows/:id — delete rule
workflowRoutes.delete('/:id', async (c) => {
  const user = c.get('user');
  const refused = await guestRefusal(user.org_id, user.id);
  if (refused) return refused;
  const id = c.req.param('id');

  // Verify ownership FIRST
  const [rule] = await db.select({ id: workflowRules.id })
    .from(workflowRules)
    .where(and(eq(workflowRules.id, id), eq(workflowRules.org_id, user.org_id)))
    .limit(1);

  if (!rule) {
    return c.json({ error: 'Workflow rule not found', code: 'NOT_FOUND' }, 404);
  }

  await db.delete(workflowRuns).where(eq(workflowRuns.rule_id, id));
  await db.delete(workflowRules).where(eq(workflowRules.id, id));

  return c.json({ success: true });
});

// GET /api/workflows/:id/runs — list recent runs
workflowRoutes.get('/:id/runs', async (c) => {
  const user = c.get('user');
  const id = c.req.param('id');

  // Ensure the rule belongs to the caller's org before exposing runs.
  const [rule] = await db.select({ id: workflowRules.id })
    .from(workflowRules)
    .where(and(eq(workflowRules.id, id), eq(workflowRules.org_id, user.org_id)))
    .limit(1);
  if (!rule) {
    return c.json({ error: 'Workflow rule not found', code: 'NOT_FOUND' }, 404);
  }

  // Run details follow the source task's audience for every role, owners and
  // admins included (lib/task-visibility.ts): a restricted task's run, or one
  // whose task cannot be resolved, shows its envelope only.
  const canReadDetail = sql<boolean>`exists (${db.select({ id: tasks.id }).from(tasks)
      .innerJoin(projects, and(eq(projects.id, tasks.project_id), eq(projects.org_id, tasks.org_id)))
      .where(and(
        eq(tasks.id, sql`${workflowRuns.result}->>'task_id'`),
        eq(tasks.org_id, user.org_id),
        eq(tasks.is_deleted, false),
        eq(projects.is_deleted, false),
        visibleTaskCondition(user.id),
      ))})`;
  // A guest is not shown the runs on tasks hidden from them (lib/task-visibility.ts).
  const guest = (await peopleViewer(user.org_id, user.id)).guest;
  const runs = await db.select({ ...getTableColumns(workflowRuns), can_read_detail: canReadDetail })
    .from(workflowRuns)
    .where(guest
      ? and(eq(workflowRuns.rule_id, id),
        sql`NOT ${taskHiddenFromGuestSql(user.id, sql`${workflowRuns.result}->>'task_id'`, sql`${user.org_id}`)}`)
      : eq(workflowRuns.rule_id, id))
    .orderBy(desc(workflowRuns.executed_at))
    .limit(50);

  return c.json(runs.map(({ can_read_detail, ...run }) => {
    if (can_read_detail) return run;
    const envelope = runEnvelopeSchema.safeParse(run.result);
    return { ...run, result: envelope.success ? envelope.data : { actions: [] } };
  }));
});
