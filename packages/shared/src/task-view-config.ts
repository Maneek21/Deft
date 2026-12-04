import { z } from 'zod';

/**
 * A document's live task view (drives S4): the settings the `taskView` node
 * stores (@deft/doc-schema's TaskView, attribute `config`). It holds ids and
 * choices only, never a task title or a project name: each viewer's rows are
 * read live from POST /api/task-views/rows, through the task list query and
 * task visibility, and are never written into the document.
 *
 * - `project_id`: one project, or null for every project the viewer can see.
 * - `filters.assignee`: 'me' (whoever is viewing, as the assignee or a
 *   co-assignee), a person's id, or null / absent for anyone.
 * - `filters.status`, `priority`, `label_ids`: absent or empty means any; a
 *   task with any one of the labels matches.
 * - `limit`: 1 to 50 rows.
 */
export const TASK_VIEW_STATUSES = ['backlog', 'todo', 'in_progress', 'in_review', 'done', 'cancelled'] as const;
export const TASK_VIEW_PRIORITIES = ['p0', 'p1', 'p2', 'p3'] as const;
export const TASK_VIEW_SORT_FIELDS = ['priority', 'due_date', 'updated_at', 'status'] as const;
export const TASK_VIEW_COLUMNS = ['status', 'assignee', 'priority', 'due_date', 'project'] as const;
export const TASK_VIEW_MAX_LIMIT = 50;

export type TaskViewConfigV1 = {
  v: 1;
  project_id: string | null;
  filters: {
    status?: Array<'backlog' | 'todo' | 'in_progress' | 'in_review' | 'done' | 'cancelled'>;
    assignee?: 'me' | string | null;
    priority?: Array<'p0' | 'p1' | 'p2' | 'p3'>;
    label_ids?: string[];
  };
  sort: { by: 'priority' | 'due_date' | 'updated_at' | 'status'; dir: 'asc' | 'desc' };
  columns: Array<'status' | 'assignee' | 'priority' | 'due_date' | 'project'>;
  limit: number /* 1..50 */;
};

const Id = z.string().min(1).max(200);

export const TaskViewConfigV1Schema: z.ZodType<TaskViewConfigV1> = z.strictObject({
  v: z.literal(1),
  project_id: Id.nullable(),
  filters: z.strictObject({
    status: z.array(z.enum(TASK_VIEW_STATUSES)).max(TASK_VIEW_STATUSES.length).optional(),
    assignee: Id.nullable().optional(),
    priority: z.array(z.enum(TASK_VIEW_PRIORITIES)).max(TASK_VIEW_PRIORITIES.length).optional(),
    label_ids: z.array(Id).max(50).optional(),
  }),
  sort: z.strictObject({ by: z.enum(TASK_VIEW_SORT_FIELDS), dir: z.enum(['asc', 'desc']) }),
  columns: z.array(z.enum(TASK_VIEW_COLUMNS)).max(TASK_VIEW_COLUMNS.length),
  limit: z.number().int().min(1).max(TASK_VIEW_MAX_LIMIT),
});

/** What `/tasks` inserts: the viewer's open tasks, most urgent first, up to 20. */
export const DEFAULT_TASK_VIEW_CONFIG: TaskViewConfigV1 = Object.freeze({
  v: 1,
  project_id: null,
  filters: Object.freeze({ assignee: 'me', status: Object.freeze(['backlog', 'todo', 'in_progress', 'in_review']) }),
  sort: Object.freeze({ by: 'priority', dir: 'asc' }),
  columns: Object.freeze(['status', 'priority', 'due_date', 'project']),
  limit: 20,
}) as unknown as TaskViewConfigV1;

/** One row of POST /api/task-views/rows: only tasks the viewer can see, people only as the people rule allows. */
export type TaskViewRow = {
  id: string;
  key: string;
  title: string;
  status: (typeof TASK_VIEW_STATUSES)[number];
  /** Null when no one is assigned, or the viewer may not see who is (then `assignee_hidden`). */
  assignee: { id: string; name: string } | null;
  /** True when someone is assigned whom the people rule hides from the viewer; they are never named. */
  assignee_hidden: boolean;
  priority: 'p0' | 'p1' | 'p2' | 'p3';
  due_date: string | null;
  project: { id: string; name: string };
  /** The statuses this task may move to next (the project's transitions). */
  allowed_next_statuses: Array<(typeof TASK_VIEW_STATUSES)[number]>;
};
