// Live task views inside documents (drives S4).
//
// POST /api/task-views/rows { config } answers the rows of a document's
// `taskView` node for the person asking. The node stores only its settings
// (TaskViewConfigV1, @deft/shared); the rows are never written into the
// document's stored JSON or plain text, so someone who can open the document
// but not a task never sees that task's title. Per-viewer document exports
// (lib/document-export.ts) reuse the exact same viewer-scoped query
// (lib/task-views.ts) to render a readable point-in-time snapshot containing
// only the rows the exporting caller is allowed to see.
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
import { TaskViewConfigV1Schema } from '@deft/shared';
import { queryTaskViewRows } from '../lib/task-views.js';

export const taskViewRoutes = new Hono();

const rowsSchema = z.object({ config: TaskViewConfigV1Schema });

// POST /api/task-views/rows { config }: this viewer's rows for a task view.
taskViewRoutes.post('/rows', async (c) => {
  try {
    const user = c.get('user');
    const parsed = rowsSchema.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return c.json({ error: 'Invalid task view settings', code: 'VALIDATION_ERROR' }, 400);
    const rows = await queryTaskViewRows(user.org_id, user.id, parsed.data.config);
    return c.json({ rows });
  } catch {
    console.error('[task-views] Failed to read task view rows');
    return c.json({ error: 'Failed to load the tasks', code: 'INTERNAL_ERROR' }, 500);
  }
});
