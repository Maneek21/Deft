// Shared viewer-scoped task view row query (drives S4 + Lane IMPEX exports).
//
// Used by both `POST /api/task-views/rows` and per-viewer document export
// snapshots so embedded task views obey the exact same task, project, label,
// and people visibility rules on every surface.
import { and, eq, inArray } from 'drizzle-orm';
import { labels, projects } from '@deft/db/schema';
import { TASK_VIEW_STATUSES, type TaskViewConfigV1, type TaskViewRow } from '@deft/shared';
import { db } from './db.js';
import { labelNamedSql } from './guest-names.js';
import { canSeePerson, peopleViewer, visiblePersonIds } from './people-visibility.js';
import { visibleProjectSql } from './project-visibility.js';
import { queryCompactTasks } from './task-compact-query.js';

type TaskViewStatus = (typeof TASK_VIEW_STATUSES)[number];
const taskViewStatuses = new Set<string>(TASK_VIEW_STATUSES);
const isTaskViewStatus = (status: string): status is TaskViewStatus => taskViewStatuses.has(status);

function isoDate(value: Date | string | null): string | null {
  if (value === null) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

export async function queryTaskViewRows(
  orgId: string,
  userId: string,
  config: TaskViewConfigV1,
  opts?: { maxLimit?: number },
): Promise<TaskViewRow[]> {
  if (config.project_id) {
    const [seen] = await db.select({ id: projects.id }).from(projects).where(and(
      eq(projects.id, config.project_id),
      eq(projects.org_id, orgId),
      eq(projects.is_deleted, false),
      visibleProjectSql(userId),
    )).limit(1);
    if (!seen) return [];
  }
  const viewer = await peopleViewer(orgId, userId);
  const labelIds = [...new Set(config.filters.label_ids ?? [])];
  if (labelIds.length > 0) {
    // A label a guest is not told of answers like one that is not there.
    const found = await db.select({ id: labels.id }).from(labels)
      .where(and(eq(labels.org_id, orgId), inArray(labels.id, labelIds), labelNamedSql(viewer)));
    if (found.length !== labelIds.length) return [];
  }
  const visiblePeople = await visiblePersonIds(viewer);
  const assignee = config.filters.assignee ?? null;
  if (assignee !== null && assignee !== 'me' && !canSeePerson(visiblePeople, assignee)) return [];

  const limit = opts?.maxLimit !== undefined ? Math.min(config.limit, opts.maxLimit) : config.limit;
  if (limit <= 0) return [];

  const tasks = await queryCompactTasks({
    project_id: config.project_id ?? undefined,
    mine: assignee === 'me',
    assignee_ids: assignee !== null && assignee !== 'me' ? [assignee] : undefined,
    statuses: config.filters.status,
    priorities: config.filters.priority,
    label_ids: labelIds,
    sort: { field: config.sort.by, direction: config.sort.dir },
    limit,
  }, { orgId, userId });

  return tasks.map((task) => {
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
}
