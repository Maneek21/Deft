import { Hono, type Context } from 'hono';
import { eq, and, desc, getTableColumns, sql } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../lib/db.js';
import { projects, tasks, workflowRules, workflowRuns } from '@deft/db/schema';
import { workflowRuleSettings } from '@deft/db/task-rules';
import { logAuditEvent } from '../lib/audit.js';
import { TASK_RULE_STARTS } from '../lib/task-rules.js';
import { taskStatusSchema } from '../lib/task-priority.js';
import { taskHiddenFromGuestSql, visibleTaskCondition } from '../lib/task-visibility.js';
import { peopleViewer } from '../lib/people-visibility.js';
import { requireOrgAdmin } from '../lib/org-admin-guard.js';

// A workspace rule acts on every task in the workspace: it can comment as
// whoever changes a task, assign a task to anyone and notify anyone. So only
// an owner or admin creates, changes or deletes one (requireOrgAdmin, first
// in each write below; the role is the live one the session check reads from
// org_members). Members still read the rules and their runs.

export const workflowRoutes = new Hono();

// Task 5.7 — supported trigger + action kinds. CRUD validates payloads
// against these so the executor never has to defend against unknown shapes.
const SUPPORTED_TRIGGER_TYPES = new Set<string>(TASK_RULE_STARTS);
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

const ruleFields = z.object({
  name: z.string().trim().min(1).max(200),
  trigger_type: z.string().min(1).max(100),
  trigger_config: z.record(z.string(), z.unknown()),
  action_type: z.string().min(1).max(100),
  action_config: z.record(z.string(), z.unknown()),
  is_active: z.boolean(),
  // null: every project. A page from before projects leaves it out, which keeps it.
  project_id: z.string().min(1).max(200).nullable(),
});
const createSchema = ruleFields.partial({ is_active: true, project_id: true });
const updateSchema = ruleFields.partial();

/** Why a rule can't start this way, or null. */
function startRefusal(rule: { trigger_type: string; trigger_config: unknown }): string | null {
  if (!SUPPORTED_TRIGGER_TYPES.has(rule.trigger_type)) return `unsupported trigger_type: ${rule.trigger_type}`;
  const toStatus = (rule.trigger_config as { to_status?: unknown } | null)?.to_status;
  if (rule.trigger_type === 'task.status_changed' && toStatus && !taskStatusSchema.safeParse(toStatus).success) {
    return `unsupported to_status: ${String(toStatus)}`;
  }
  return null;
}

type RuleTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

class RuleRefusal extends Error {
  constructor(message: string, readonly code: string, readonly status: 400 | 404 | 409) { super(message); }
}

/** The project a rule is for: a live one of the workspace. */
async function checkProject(tx: RuleTransaction, orgId: string, projectId: string): Promise<void> {
  const [project] = await tx.select({ id: projects.id }).from(projects)
    .where(and(eq(projects.id, projectId), eq(projects.org_id, orgId), eq(projects.is_deleted, false))).limit(1);
  if (!project) throw new RuleRefusal('Project not found', 'PROJECT_NOT_FOUND', 404);
}

/** The rules of a workspace with their project, as the page shows them. */
function rulesOf(orgId: string, executor: Pick<typeof db, 'select'> = db) {
  return executor.select({
    ...getTableColumns(workflowRules), project_id: workflowRuleSettings.project_id, project_name: projects.name,
  })
    .from(workflowRules)
    .leftJoin(workflowRuleSettings, and(eq(workflowRuleSettings.rule_id, workflowRules.id), eq(workflowRuleSettings.org_id, workflowRules.org_id)))
    .leftJoin(projects, and(eq(projects.id, workflowRuleSettings.project_id), eq(projects.org_id, workflowRules.org_id)))
    .where(eq(workflowRules.org_id, orgId))
    .orderBy(desc(workflowRules.created_at))
    .$dynamic();
}

async function ruleById(orgId: string, id: string, executor: Pick<typeof db, 'select'>) {
  const [rule] = await rulesOf(orgId, executor).where(and(eq(workflowRules.org_id, orgId), eq(workflowRules.id, id))).limit(1);
  return rule!;
}

const audit = (tx: RuleTransaction, user: { id: string; org_id: string }, action: string, ruleId: string, afterState: Record<string, unknown>) =>
  logAuditEvent({ orgId: user.org_id, actorType: 'user', actorId: user.id, action, entityType: 'task_rule', entityId: ruleId, afterState }, tx);

function answerRefusal(c: Context, error: unknown): Response {
  if (error instanceof RuleRefusal) return c.json({ error: error.message, code: error.code }, error.status);
  throw error;
}

// GET /api/workflows — list all rules for org
workflowRoutes.get('/', async (c) => {
  const user = c.get('user');
  // A guest is not shown the workspace's rules; members, admins and owners
  // are. Only an owner or admin changes them (requireOrgAdmin, below).
  if ((await peopleViewer(user.org_id, user.id)).guest) return c.json([]);

  return c.json(await rulesOf(user.org_id));
});

// POST /api/workflows — create rule
workflowRoutes.post('/', async (c) => {
  const refused = requireOrgAdmin(c);
  if (refused) return refused;
  const user = c.get('user');
  const parsed = createSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return c.json({ error: 'name, trigger_type, trigger_config, action_type, and action_config are required', code: 'VALIDATION_ERROR' }, 400);
  }
  const { project_id, is_active, ...fields } = parsed.data;
  const refusal = startRefusal(fields) ?? validateActionConfig(fields.action_type, fields.action_config);
  if (refusal) return c.json({ error: refusal, code: 'VALIDATION_ERROR' }, 400);

  try {
    const rule = await db.transaction(async (tx) => {
      if (project_id) await checkProject(tx, user.org_id, project_id);
      const [made] = await tx.insert(workflowRules).values({
        org_id: user.org_id, ...fields, is_active: is_active ?? true, created_by: user.id,
      }).returning({ id: workflowRules.id });
      await tx.insert(workflowRuleSettings).values({
        rule_id: made!.id, org_id: user.org_id, project_id: project_id ?? null, saved_by: user.id,
      });
      await audit(tx, user, 'task_rule.created', made!.id, { name: fields.name });
      return ruleById(user.org_id, made!.id, tx);
    });
    return c.json(rule, 201);
  } catch (error) {
    return answerRefusal(c, error);
  }
});

// PATCH /api/workflows/:id — update rule
workflowRoutes.patch('/:id', async (c) => {
  const refused = requireOrgAdmin(c);
  if (refused) return refused;
  const user = c.get('user');
  const id = c.req.param('id');
  const parsed = updateSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: 'Invalid input', code: 'VALIDATION_ERROR' }, 400);
  const { project_id, ...fields } = parsed.data;

  try {
    const rule = await db.transaction(async (tx) => {
      // Held, so two edits at once are checked and stored one after the other.
      const [current] = await tx.select().from(workflowRules)
        .where(and(eq(workflowRules.id, id), eq(workflowRules.org_id, user.org_id))).limit(1).for('update');
      if (!current) throw new RuleRefusal('Workflow rule not found', 'NOT_FOUND', 404);
      // Validate the rule as it will be stored, not just the fields sent.
      const changesSteps = fields.action_type !== undefined || fields.action_config !== undefined;
      const changesStart = fields.trigger_type !== undefined || fields.trigger_config !== undefined;
      const next = { ...current, ...fields };
      const refusal = (changesStart ? startRefusal(next) : null)
        ?? (changesSteps ? validateActionConfig(next.action_type, next.action_config) : null);
      if (refusal) throw new RuleRefusal(refusal, 'VALIDATION_ERROR', 400);
      if (project_id) await checkProject(tx, user.org_id, project_id);
      await tx.update(workflowRules).set({ ...fields, updated_at: new Date() })
        .where(and(eq(workflowRules.id, id), eq(workflowRules.org_id, user.org_id)));
      // What was not sent stays, a rule from before the settings included.
      await tx.insert(workflowRuleSettings)
        .values({ rule_id: id, org_id: user.org_id, project_id: project_id ?? null, saved_by: user.id })
        .onConflictDoUpdate({
          target: workflowRuleSettings.rule_id,
          set: { saved_by: user.id, updated_at: new Date(), ...(project_id === undefined ? {} : { project_id }) },
        });
      await audit(tx, user, 'task_rule.changed', id, { name: fields.name ?? current.name, fields: Object.keys(parsed.data) });
      return ruleById(user.org_id, id, tx);
    });
    return c.json(rule);
  } catch (error) {
    return answerRefusal(c, error);
  }
});

// DELETE /api/workflows/:id — delete rule
workflowRoutes.delete('/:id', async (c) => {
  const refused = requireOrgAdmin(c);
  if (refused) return refused;
  const user = c.get('user');
  const id = c.req.param('id');

  const removed = await db.transaction(async (tx) => {
    // Verify ownership FIRST
    const [rule] = await tx.select({ id: workflowRules.id, name: workflowRules.name })
      .from(workflowRules)
      .where(and(eq(workflowRules.id, id), eq(workflowRules.org_id, user.org_id)))
      .limit(1).for('update');
    if (!rule) return false;
    await tx.delete(workflowRuns).where(eq(workflowRuns.rule_id, id));
    await tx.delete(workflowRules).where(and(eq(workflowRules.id, id), eq(workflowRules.org_id, user.org_id)));
    await audit(tx, user, 'task_rule.deleted', id, { name: rule.name });
    return true;
  });
  if (!removed) {
    return c.json({ error: 'Workflow rule not found', code: 'NOT_FOUND' }, 404);
  }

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
