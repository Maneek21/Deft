/**
 * A workspace's own task templates: make one from a project, change,
 * duplicate and delete. Mounted on /api/task-templates only; list, read and
 * apply are in task-templates.ts.
 */
import { randomUUID } from 'node:crypto';
import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { and, eq } from 'drizzle-orm';
import { auditLog, taskTemplates } from '@deft/db/schema';
import type { CoreDatabaseTransaction } from '../lib/database-transaction.js';
import { db } from '../lib/db.js';
import { nativeCreate, nativeCreateKey, NativeCreateError } from '../lib/native-create.js';
import {
  calendarDateSchema, canManageTemplate, countTemplateTasks, draftFromProject, listSourceTasks, lockTemplateToManage,
  MAX_TEMPLATE_TASKS, requireTemplateEditor, storedTemplateTasks, TaskTemplateError, TEMPLATE_NOT_FOUND,
  templateDescriptionSchema, templateNameSchema, templateTasksSchema, visibleTemplateSql,
  type TaskTemplateRow, type TemplateEditor,
} from '../lib/task-templates.js';

export const taskTemplateLibraryRoutes = new Hono();

const draftSchema = z.object({
  project_id: z.string().min(1).max(200),
  task_ids: z.array(z.string().min(1).max(200)).min(1).max(MAX_TEMPLATE_TASKS),
  start_date: calendarDateSchema.optional(),
}).strict();
const createSchema = draftSchema.extend({
  name: templateNameSchema,
  description: templateDescriptionSchema.optional(),
  /** From the preview: refused when what would be stored has changed since. */
  fingerprint: z.string().max(128).optional(),
}).strict();
const updateSchema = z.object({
  expected_updated_at: z.string().datetime(),
  name: templateNameSchema.optional(),
  description: templateDescriptionSchema.optional(),
  tasks: templateTasksSchema.optional(),
}).strict();

async function input<T extends z.ZodType>(c: Context, schema: T): Promise<z.infer<T>> {
  const parsed = schema.safeParse(await c.req.json().catch(() => null));
  if (parsed.success) return parsed.data;
  const tooMany = parsed.error.issues.some((issue) => issue.path.length === 1 && ['task_ids', 'tasks'].includes(String(issue.path[0])) && (issue.code === 'too_big' || issue.code === 'custom'));
  throw new TaskTemplateError(tooMany ? `A template holds up to ${MAX_TEMPLATE_TASKS} tasks, subtasks included` : 'Invalid input', 'VALIDATION_ERROR', 400);
}

function failed(c: Context, err: unknown, what: string) {
  if (err instanceof TaskTemplateError || err instanceof NativeCreateError) return c.json({ error: err.message, code: err.code }, err.status);
  console.error('[task-templates] a request failed');
  return c.json({ error: `Failed to ${what}`, code: 'INTERNAL_ERROR' }, 500);
}

const present = (template: TaskTemplateRow, editor: TemplateEditor) => ({ ...template, can_manage: canManageTemplate(editor, template) });

/** What an audit entry says about a template: never the text of its tasks. */
const summary = (template: TaskTemplateRow) => ({
  name: template.name, description: template.description, task_count: countTemplateTasks(template.tasks as Array<{ subtasks?: unknown[] }>),
});

async function audit(tx: CoreDatabaseTransaction, editor: TemplateEditor, action: 'created' | 'updated' | 'deleted',
  before: TaskTemplateRow | null, after: TaskTemplateRow | null, metadata: Record<string, unknown> = {}) {
  await tx.insert(auditLog).values({
    org_id: editor.orgId, actor_type: 'user', actor_id: editor.id,
    action: `task_template_${action}`, entity_type: 'task_template', entity_id: (after ?? before)!.id,
    before_state: before && summary(before), after_state: after && summary(after), metadata,
  });
}

async function insertTemplate(tx: CoreDatabaseTransaction, editor: TemplateEditor,
  values: { name: string; description: string | null; tasks: unknown; icon?: string | null }, metadata: Record<string, unknown>) {
  const [template] = await tx.insert(taskTemplates).values({
    ...values, org_id: editor.orgId, source: 'org', slug: `template-${randomUUID()}`, created_by: editor.id,
  }).returning();
  await audit(tx, editor, 'created', null, template!, metadata);
  return template!;
}

const replayOf = (editor: TemplateEditor) => async (tx: CoreDatabaseTransaction, id: string) =>
  (await tx.select().from(taskTemplates).where(and(
    eq(taskTemplates.id, id), eq(taskTemplates.org_id, editor.orgId), eq(taskTemplates.created_by, editor.id), eq(taskTemplates.is_deleted, false),
  )).limit(1))[0];

// GET /api/task-templates/projects/:projectId/tasks — the tasks a template can be made from.
taskTemplateLibraryRoutes.get('/projects/:projectId/tasks', async (c) => {
  try {
    const user = c.get('user');
    const editor = await requireTemplateEditor(user.org_id, user.id);
    return c.json(await listSourceTasks(editor, c.req.param('projectId')));
  } catch (err) { return failed(c, err, 'load tasks'); }
});

// POST /api/task-templates/preview — exactly what a template of these tasks would store. Stores nothing.
taskTemplateLibraryRoutes.post('/preview', async (c) => {
  try {
    const user = c.get('user');
    const editor = await requireTemplateEditor(user.org_id, user.id);
    return c.json(await draftFromProject(editor, await input(c, draftSchema)));
  } catch (err) { return failed(c, err, 'preview the template'); }
});

// POST /api/task-templates — save tasks of a project as a template.
taskTemplateLibraryRoutes.post('/', async (c) => {
  try {
    const user = c.get('user');
    const editor = await requireTemplateEditor(user.org_id, user.id);
    const key = nativeCreateKey(c.req.header('Idempotency-Key'));
    const data = await input(c, createSchema);
    const { value } = await nativeCreate({
      orgId: editor.orgId, userId: editor.id, operation: 'task_template:create', key, payload: data,
      replay: replayOf(editor),
      create: async (tx) => {
        const draft = await draftFromProject(editor, data, tx);
        if (data.fingerprint && data.fingerprint !== draft.fingerprint) {
          throw new TaskTemplateError('These tasks changed since the preview. Check the preview again.', 'TASKS_CHANGED', 409);
        }
        return insertTemplate(tx, editor, { name: data.name, description: data.description || null, tasks: draft.tasks }, { project_id: data.project_id });
      },
    });
    return c.json({ template: present(value, editor) }, 201);
  } catch (err) { return failed(c, err, 'save the template'); }
});

// POST /api/task-templates/:id/duplicate — a copy that belongs to the person who made it.
taskTemplateLibraryRoutes.post('/:id/duplicate', async (c) => {
  try {
    const user = c.get('user');
    const editor = await requireTemplateEditor(user.org_id, user.id);
    const key = nativeCreateKey(c.req.header('Idempotency-Key'));
    const id = c.req.param('id');
    const { value } = await nativeCreate({
      orgId: editor.orgId, userId: editor.id, operation: `task_template:duplicate:${id}`, key, payload: { id },
      replay: replayOf(editor),
      create: async (tx) => {
        const [source] = await tx.select().from(taskTemplates)
          .where(and(eq(taskTemplates.id, id), visibleTemplateSql(editor.id, editor.orgId))).limit(1);
        if (!source) throw TEMPLATE_NOT_FOUND();
        if (source.org_id !== null && !canManageTemplate(editor, source)) {
          throw new TaskTemplateError('Only its author, an admin or an owner can duplicate this template.', 'FORBIDDEN', 403);
        }
        return insertTemplate(tx, editor, {
          name: `${source.name.slice(0, 193)} (copy)`, description: source.description, tasks: source.tasks, icon: source.icon,
        }, { duplicated_from: source.id });
      },
    });
    return c.json({ template: present(value, editor) }, 201);
  } catch (err) { return failed(c, err, 'duplicate the template'); }
});

// PATCH /api/task-templates/:id — rename or edit. `tasks` replaces the whole list.
taskTemplateLibraryRoutes.patch('/:id', async (c) => {
  try {
    const user = c.get('user');
    const editor = await requireTemplateEditor(user.org_id, user.id);
    const { expected_updated_at: expected, tasks, ...data } = await input(c, updateSchema);
    const stored = tasks && storedTemplateTasks(tasks);
    const template = await db.transaction(async (tx) => {
      const before = await lockTemplateToManage(tx, editor, c.req.param('id'));
      if (before.updated_at.getTime() !== Date.parse(expected)) {
        throw new TaskTemplateError('Someone else changed this template while you were editing. Your changes are not saved.', 'CONFLICT', 409);
      }
      const [after] = await tx.update(taskTemplates).set({
        ...(data.name !== undefined ? { name: data.name } : {}),
        ...(data.description !== undefined ? { description: data.description || null } : {}),
        ...(stored ? { tasks: stored } : {}),
        // Every change has its own time, even two in one millisecond.
        updated_at: new Date(Math.max(Date.now(), before.updated_at.getTime() + 1)),
      }).where(and(eq(taskTemplates.id, before.id), eq(taskTemplates.org_id, editor.orgId))).returning();
      await audit(tx, editor, 'updated', before, after!, {
        changed: [...Object.keys(data), ...(stored ? ['tasks'] : [])],
      });
      return after!;
    });
    return c.json({ template: present(template, editor) });
  } catch (err) { return failed(c, err, 'save the template'); }
});

// DELETE /api/task-templates/:id — hides it. Projects made from it keep their tasks.
taskTemplateLibraryRoutes.delete('/:id', async (c) => {
  try {
    const user = c.get('user');
    const editor = await requireTemplateEditor(user.org_id, user.id);
    await db.transaction(async (tx) => {
      const before = await lockTemplateToManage(tx, editor, c.req.param('id'));
      await tx.update(taskTemplates).set({ is_deleted: true })
        .where(and(eq(taskTemplates.id, before.id), eq(taskTemplates.org_id, editor.orgId)));
      await audit(tx, editor, 'deleted', before, null);
    });
    return c.json({ success: true });
  } catch (err) { return failed(c, err, 'delete the template'); }
});
