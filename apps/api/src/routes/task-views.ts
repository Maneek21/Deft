// Live task views inside documents (drives S4).
//
// POST /api/task-views/rows { config } answers the rows of a document's
// `taskView` node for the person asking. The node stores only its settings
// (TaskViewConfigV1, @deft/shared); the rows are never written into the
// document, its text, its markdown or an export, so someone who can open the
// document but not a task never sees that task's title.
//
// - Rows come from the task list query (lib/task-compact-query.ts) with task
//   visibility (lib/task-visibility.ts): restricted tasks only for the people
//   they name, and a guest only the tasks of their projects and the tasks
//   that name them. `assignee: 'me'` is whoever is asking.
// - A project the viewer can't see (lib/project-visibility.ts), a label
//   outside their workspace, or a person the people rule hides from them
//   answers the same shape with no rows: nothing says whether it exists, and
//   no project is named.
// - An assignee is named only as the people rule allows; otherwise null,
//   with `assignee_hidden` saying someone is assigned (never who).
// - Status and assignee change through the task routes (PATCH
//   /api/tasks/:id), never here.
import { Hono } from 'hono';
import { z } from 'zod';
import { and, eq, inArray } from 'drizzle-orm';
import { labels, projects } from '@deft/db/schema';
import { TASK_VIEW_STATUSES, TaskViewConfigV1Schema, type TaskViewRow } from '@deft/shared';
import { db } from '../lib/db.js';
import { canSeePerson, peopleViewer, visiblePersonIds } from '../lib/people-visibility.js';
import { visibleProjectSql } from '../lib/project-visibility.js';
import { queryCompactTasks } from '../lib/task-compact-query.js';

export const taskViewRoutes = new Hono();

const rowsSchema = z.object({ config: TaskViewConfigV1Schema });

type TaskViewStatus = (typeof TASK_VIEW_STATUSES)[number];
const taskViewStatuses = new Set<string>(TASK_VIEW_STATUSES);
/** True for one of the six task statuses a task view shows (every engineering-default status is one). */
const isTaskViewStatus = (status: string): status is TaskViewStatus => taskViewStatuses.has(status);

function isoDate(value: Date | string | null): string | null {
  if (value === null) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

// POST /api/task-views/rows { config }: this viewer's rows for a task view.
taskViewRoutes.post('/rows', async (c) => {
  try {
    const user = c.get('user');
    const parsed = rowsSchema.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return c.json({ error: 'Invalid task view settings', code: 'VALIDATION_ERROR' }, 400);
    const { config } = parsed.data;
    const none = () => c.json({ rows: [] as TaskViewRow[] });

    if (config.project_id) {
      const [seen] = await db.select({ id: projects.id }).from(projects).where(and(
        eq(projects.id, config.project_id),
        eq(projects.org_id, user.org_id),
        eq(projects.is_deleted, false),
        visibleProjectSql(user.id),
      )).limit(1);
      if (!seen) return none();
    }
    const labelIds = [...new Set(config.filters.label_ids ?? [])];
    if (labelIds.length > 0) {
      const found = await db.select({ id: labels.id }).from(labels)
        .where(and(eq(labels.org_id, user.org_id), inArray(labels.id, labelIds)));
      if (found.length !== labelIds.length) return none();
    }
    const visiblePeople = await visiblePersonIds(await peopleViewer(user.org_id, user.id));
    const assignee = config.filters.assignee ?? null;
    if (assignee !== null && assignee !== 'me' && !canSeePerson(visiblePeople, assignee)) return none();

    const tasks = await queryCompactTasks({
      project_id: config.project_id ?? undefined,
      mine: assignee === 'me',
      assignee_ids: assignee !== null && assignee !== 'me' ? [assignee] : undefined,
      statuses: config.filters.status,
      priorities: config.filters.priority,
      label_ids: labelIds,
      sort: { field: config.sort.by, direction: config.sort.dir },
      limit: config.limit,
    }, { orgId: user.org_id, userId: user.id });

    const rows: TaskViewRow[] = tasks.map((task) => {
      const named = task.assignee_id !== null && task.assignee_name !== null && canSeePerson(visiblePeople, task.assignee_id);
      return {
        id: task.id,
        key: task.task_key,
        title: task.title,
        status: task.status,
        assignee: named ? { id: task.assignee_id!, name: task.assignee_name! } : null,
        assignee_hidden: task.assignee_id !== null && !named,
        priority: task.priority,
        due_date: isoDate(task.due_date),
        project: { id: task.project_id, name: task.project_name },
        allowed_next_statuses: task.allowed_next_statuses.filter(isTaskViewStatus),
      };
    });
    return c.json({ rows });
  } catch (error) {
    console.error('Failed to read task view rows:', error instanceof Error ? error.message : 'unknown error');
    return c.json({ error: 'Failed to load the tasks', code: 'INTERNAL_ERROR' }, 500);
  }
});
