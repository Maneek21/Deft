/**
 * Task templates: list, read and apply. Making and changing a workspace's
 * own templates is in task-template-library.ts.
 *
 * POST /api/projects/:id/apply-template
 * Body: { template_id: string, start_date?: 'YYYY-MM-DD' }
 *
 * Creates every task of the template in one transaction: due dates count
 * from the start date (today where the person is, when none is given),
 * labels are found by name, and subtasks go under their task. The project's
 * task_counter is incremented inside the transaction so concurrent applies
 * never collide on (project_id, number). A repeated Idempotency-Key answers
 * with the tasks of the first request.
 */

import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { z } from 'zod';
import { and, asc, eq, gte, inArray, lt, sql } from 'drizzle-orm';
import type { CoreDatabaseTransaction } from '../lib/database-transaction.js';
import { db } from '../lib/db.js';
import { labels, projects, taskLabels, tasks, taskActivity, taskTemplates } from '@deft/db/schema';
import { emitOrgTaskEvent } from '../socket.js';
import { ProjectDeletedError } from '../lib/deleted-project.js';
import { nativeCreate, nativeCreateKey, NativeCreateError } from '../lib/native-create.js';
import { getActiveOrgMembership } from '../lib/org-membership.js';
import { labelNamedSql } from '../lib/guest-names.js';
import { peopleViewer, type PeopleViewer } from '../lib/people-visibility.js';
import { reserveTaskNumberRange } from '../lib/task-numbering.js';
import { newTaskPlaces } from '../lib/task-place.js';
import { visibleProjectSql } from '../lib/project-visibility.js';
import { taskAddRefusal } from '../lib/resolve-project-target.js';
import { calendarDayInZone, resolveViewerTimezone } from '../lib/task-dates.js';
import {
  calendarDateSchema, canManageTemplate, countTemplateTasks, dueFromStart, MAX_TEMPLATE_TASKS, readTemplateTasks, visibleTemplateSql,
  type TemplateSubtask,
} from '../lib/task-templates.js';

export const taskTemplateRoutes = new Hono();

const applyTemplateSchema = z.object({
  template_id: z.string().min(1),
  start_date: calendarDateSchema.optional(),
});

/** Adds whether the caller may change each template. */
async function presentFor(user: { id: string; org_id: string }) {
  const membership = await getActiveOrgMembership(user.org_id, user.id);
  const editor = membership && membership.role !== 'guest' ? { id: user.id, orgId: user.org_id, role: membership.role } : null;
  return (row: typeof taskTemplates.$inferSelect) => ({ ...row, can_manage: canManageTemplate(editor, row) });
}

// GET /api/task-templates — the built-in templates and, except for a guest, the workspace's own.
taskTemplateRoutes.get('/', async (c) => {
  try {
    const user = c.get('user') as { id: string; org_id: string };
    const rows = await db.select().from(taskTemplates).where(visibleTemplateSql(user.id, user.org_id))
      .orderBy(sql`${taskTemplates.org_id} IS NULL`, sql`lower(${taskTemplates.name})`, taskTemplates.id);
    return c.json({ templates: rows.map(await presentFor(user)) });
  } catch (err) {
    console.error('Failed to list task templates:');
    return c.json({ error: 'Failed to list templates', code: 'INTERNAL_ERROR' }, 500);
  }
});

// GET /api/task-templates/:id — fetch one the caller may see.
taskTemplateRoutes.get('/:id', async (c) => {
  try {
    const user = c.get('user') as { id: string; org_id: string };
    const [row] = await db.select().from(taskTemplates)
      .where(and(eq(taskTemplates.id, c.req.param('id')), visibleTemplateSql(user.id, user.org_id)))
      .limit(1);
    if (!row) {
      return c.json({ error: 'Template not found', code: 'NOT_FOUND' }, 404);
    }
    return c.json({ template: (await presentFor(user))(row) });
  } catch (err) {
    console.error('Failed to get task template:');
    return c.json({ error: 'Failed to get template', code: 'INTERNAL_ERROR' }, 500);
  }
});

/** The colour a label gets when a template brings it. */
const NEW_LABEL_COLOR = '#94a3b8';

const labelKey = (name: string) => name.trim().toLowerCase();

/**
 * The workspace's label ids for the names in `wanted`, whatever their case. A
 * missing label is made, but not by a guest: for them it is left out, and so is
 * one they are not told of (lib/guest-names.ts).
 */
async function labelIdsByName(tx: CoreDatabaseTransaction, orgId: string, wanted: ReadonlyMap<string, string>, viewer: PeopleViewer) {
  const ids = new Map<string, string>();
  if (wanted.size === 0) return ids;
  // Two applies at once make a missing label once.
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`template-labels:${orgId}`}, 0))`);
  const found = await tx.select({ id: labels.id, name: labels.name }).from(labels)
    .where(and(eq(labels.org_id, orgId), inArray(sql`lower(trim(${labels.name}))`, [...wanted.keys()]), labelNamedSql(viewer)))
    .orderBy(asc(labels.created_at), asc(labels.id));
  for (const label of found) {
    const key = labelKey(label.name);
    if (!ids.has(key)) ids.set(key, label.id);
  }
  const missing = [...wanted].filter(([key]) => !ids.has(key));
  if (!viewer.guest && missing.length) {
    const made = await tx.insert(labels).values(missing.map(([, name]) => ({ org_id: orgId, name, color: NEW_LABEL_COLOR }))).returning();
    made.forEach((label) => ids.set(label.name.toLowerCase(), label.id));
  }
  return ids;
}

// POST /api/projects/:id/apply-template
taskTemplateRoutes.post('/:id/apply-template', async (c) => {
  try {
    const user = c.get('user') as { id: string; org_id: string };
    const projectId = c.req.param('id');
    const key = nativeCreateKey(c.req.header('Idempotency-Key'));
    const body = await c.req.json().catch(() => null);
    const parsed = applyTemplateSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: 'Invalid input', code: 'VALIDATION_ERROR' }, 400);
    }

    const [project] = await db
      .select()
      .from(projects)
      .where(and(eq(projects.id, projectId), eq(projects.org_id, user.org_id),
        // A guest cannot add tasks to a project they cannot see (lib/project-visibility.ts).
        visibleProjectSql(user.id)))
      .limit(1);
    if (!project) {
      return c.json({ error: 'Project not found', code: 'NOT_FOUND' }, 404);
    }
    const refusal = await taskAddRefusal(user.org_id, user.id, projectId);
    if (refusal) return c.json(refusal, 403);

    // Built-in, or the workspace's own; a guest sees none of the workspace's.
    const [template] = await db
      .select()
      .from(taskTemplates)
      .where(and(eq(taskTemplates.id, parsed.data.template_id), visibleTemplateSql(user.id, user.org_id)))
      .limit(1);
    if (!template) {
      return c.json({ error: 'Template not found', code: 'NOT_FOUND' }, 404);
    }
    const templateTasks = readTemplateTasks(template.tasks);
    if (templateTasks.length === 0) {
      return c.json({ error: 'Template has no tasks', code: 'VALIDATION_ERROR' }, 400);
    }

    const start = parsed.data.start_date
      ?? calendarDayInZone(await resolveViewerTimezone({ userId: user.id, orgId: user.org_id }));
    // A guest does not add labels to the workspace.
    const viewer = await peopleViewer(user.org_id, user.id);
    const mayCreateLabels = !viewer.guest;
    const wantedLabels = new Map(templateTasks.flatMap((task) => [task, ...(task.subtasks ?? [])])
      .flatMap((task) => task.labels ?? []).map((name) => [labelKey(name), name.trim()]));

    const { value: { tasks: createdTasks, labels: labelsThere }, replayed } = await nativeCreate({
      orgId: user.org_id, userId: user.id, operation: `apply-template:${projectId}`, key, payload: parsed.data,
      // One apply writes all its activity rows at one time: the first task finds the rest.
      replay: async (tx, firstTaskId) => {
        const [first] = await tx.select({
          at: sql<string>`${taskActivity.created_at}::text`, project_id: tasks.project_id, number: tasks.number,
        }).from(taskActivity)
          .innerJoin(tasks, and(eq(tasks.id, taskActivity.task_id), eq(tasks.org_id, user.org_id)))
          .where(and(eq(taskActivity.task_id, firstTaskId), eq(taskActivity.org_id, user.org_id), eq(taskActivity.field, 'template'))).limit(1);
        if (!first) return undefined;
        // Their numbers follow the first one's, unless that task has moved to another project.
        const span = Math.max(MAX_TEMPLATE_TASKS, countTemplateTasks(templateTasks));
        const rows = await tx.select({ task: tasks }).from(tasks)
          .innerJoin(taskActivity, eq(taskActivity.task_id, tasks.id))
          .where(and(
            eq(tasks.org_id, user.org_id), eq(tasks.project_id, projectId),
            ...(first.project_id === projectId ? [gte(tasks.number, first.number), lt(tasks.number, first.number + span)] : []),
            eq(taskActivity.org_id, user.org_id), eq(taskActivity.user_id, user.id), eq(taskActivity.action, 'created'),
            eq(taskActivity.field, 'template'), eq(taskActivity.new_value, parsed.data.template_id),
            sql`${taskActivity.created_at} = ${first.at}::timestamp`,
          )).orderBy(asc(tasks.number));
        const made = rows.map((row) => row.task);
        const attached = mayCreateLabels || !made.length ? [] : await tx.select({ name: labels.name }).from(taskLabels)
          .innerJoin(labels, and(eq(labels.id, taskLabels.label_id), eq(labels.org_id, user.org_id)))
          .where(inArray(taskLabels.task_id, made.map((task) => task.id)));
        return { id: firstTaskId, tasks: made, labels: new Set(attached.map((label) => labelKey(label.name))) };
      },
      create: async (tx) => {
        const { firstNumber } = await reserveTaskNumberRange({
          projectId,
          orgId: user.org_id,
          count: countTemplateTasks(templateTasks),
          executor: tx,
        });
        const places = await newTaskPlaces(tx, user.org_id, projectId, countTemplateTasks(templateTasks));
        const labelIds = await labelIdsByName(tx, user.org_id, wantedLabels, viewer);

        const rows: Array<typeof tasks.$inferInsert & { id: string }> = [];
        const attached: Array<{ task_id: string; label_id: string }> = [];
        const add = (task: TemplateSubtask, parentId?: string) => {
          const id = randomUUID();
          rows.push({
            id,
            org_id: user.org_id,
            project_id: projectId,
            number: firstNumber + rows.length,
            title: task.title,
            description: task.description,
            status: task.status as typeof tasks.$inferInsert.status,
            priority: task.priority as typeof tasks.$inferInsert.priority,
            estimation: task.estimation,
            created_by: user.id,
            due_date: task.due_offset_days === undefined ? undefined : dueFromStart(start, task.due_offset_days),
            parent_task_id: parentId,
            sort_order: places[rows.length]!,
          });
          for (const name of task.labels ?? []) {
            const labelId = labelIds.get(labelKey(name));
            if (labelId) attached.push({ task_id: id, label_id: labelId });
          }
          return id;
        };
        for (const task of templateTasks) {
          const parentId = add(task);
          for (const subtask of task.subtasks ?? []) add(subtask, parentId);
        }

        const inserted = await tx.insert(tasks).values(rows).returning();
        if (attached.length) await tx.insert(taskLabels).values(attached);
        await tx.insert(taskActivity).values(
          inserted.map((row) => ({
            org_id: user.org_id,
            task_id: row.id,
            user_id: user.id,
            action: 'created',
            field: 'template',
            old_value: null,
            new_value: template.id,
          })),
        );

        // Using a template is not a change to it: someone editing it is not told of one.
        await tx
          .update(taskTemplates)
          .set({ usage_count: sql`${taskTemplates.usage_count} + 1`, updated_at: sql`${taskTemplates.updated_at}` })
          .where(eq(taskTemplates.id, template.id));

        return { id: rows[0]!.id, tasks: inserted.sort((a, b) => a.number - b.number), labels: new Set(labelIds.keys()) };
      },
    });

    if (!replayed) for (const task of createdTasks) {
      emitOrgTaskEvent(user.org_id, 'task:created', { id: task.id, project_id: task.project_id });
    }

    return c.json(
      {
        template_id: template.id,
        count: createdTasks.length,
        // Whoever may make labels has none left out.
        labels_not_added: mayCreateLabels ? [] : [...wantedLabels].filter(([key]) => !labelsThere.has(key)).map(([, name]) => name),
        tasks: createdTasks.map((t) => ({
          id: t.id,
          number: t.number,
          title: t.title,
          status: t.status,
          due_date: t.due_date,
        })),
      },
      201,
    );
  } catch (err) {
    if (err instanceof NativeCreateError) return c.json({ error: err.message, code: err.code }, err.status);
    if (err instanceof ProjectDeletedError) return c.json({ error: err.message, code: err.code }, err.status);
    console.error('Failed to apply template:');
    return c.json({ error: 'Failed to apply template', code: 'INTERNAL_ERROR' }, 500);
  }
});
