import { and, asc, eq, sql, type SQL } from 'drizzle-orm';
import type { Context } from 'hono';
import { taskAssignees, tasks, users } from '@deft/db/schema';
import { avatarInRows, withAvatars } from './avatar-address.js';
import { db } from './db.js';
import { personVisibleToAudienceSql, sharedAudience, taskVisibleToAudienceSql, type DeftyAudience } from './defty-audience.js';
import { visibleLiveMemberForOrg } from './member-visibility.js';
import { fullWorkspaceViewSql, personVisibleSql } from './people-visibility-sql.js';
import { activeInOrgSql } from './resolve-assignee.js';
import { visibleTaskSql } from './task-visibility.js';

export type CompactAdditionalAssignee = {
  user_id: string;
  user_name: string | null;
  user_kind: 'human' | 'agent' | 'system';
};

export type AdditionalAssignee = CompactAdditionalAssignee & {
  user_avatar: string | null;
};

export type TaskAssigneeMembership = AdditionalAssignee & {
  id: string;
};

export type RawTaskAssigneeRow = TaskAssigneeMembership & {
  task_id: string;
  primary_assignee_id: string | null;
};

export type AdditionalAssigneesActor = Readonly<{
  orgId: string;
  userId: string;
  audience?: DeftyAudience | null;
  projectIds?: readonly string[] | null;
  context?: Context;
}>;

export type CompactAdditionalAssigneesActor = Omit<AdditionalAssigneesActor, 'context'>;

export type SelectExecutor = Pick<typeof db, 'select'>;

/** Group visible junction rows by task in query order, excluding the stored primary and duplicate users. */
export function groupAdditionalAssignees(rows: readonly RawTaskAssigneeRow[]): Map<string, AdditionalAssignee[]> {
  const byTask = new Map<string, AdditionalAssignee[]>();
  const seenByTask = new Map<string, Set<string>>();
  for (const row of rows) {
    if (row.primary_assignee_id !== null && row.user_id === row.primary_assignee_id) {
      continue;
    }
    const seen = seenByTask.get(row.task_id) ?? new Set<string>();
    seenByTask.set(row.task_id, seen);
    if (seen.has(row.user_id)) {
      continue;
    }
    seen.add(row.user_id);
    const list = byTask.get(row.task_id) ?? [];
    list.push({
      user_id: row.user_id,
      user_name: row.user_name,
      user_avatar: row.user_avatar,
      user_kind: row.user_kind,
    });
    byTask.set(row.task_id, list);
  }
  return byTask;
}

/** Strip user_avatar for non-HTTP AI and MCP payloads. */
export function toCompactAdditionalAssignees(
  assignees: readonly AdditionalAssignee[],
): CompactAdditionalAssignee[] {
  return assignees.map((assignee) => ({
    user_id: assignee.user_id,
    user_name: assignee.user_name,
    user_kind: assignee.user_kind,
  }));
}

/** Project filtered junction rows for standalone GET /api/tasks/:id/assignees in query order, preserving junction ids and primary duplicates. */
export function standaloneTaskAssignees(rows: readonly RawTaskAssigneeRow[]): TaskAssigneeMembership[] {
  const out: TaskAssigneeMembership[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    if (seen.has(row.user_id)) {
      continue;
    }
    seen.add(row.user_id);
    out.push({
      id: row.id,
      user_id: row.user_id,
      user_name: row.user_name,
      user_avatar: row.user_avatar,
      user_kind: row.user_kind,
    });
  }
  return out;
}

/** Load visible, active task_assignees rows in one typed batch query over distinct returned task IDs. */
export async function loadVisibleTaskAssigneeRows(
  taskIds: readonly string[],
  actor: AdditionalAssigneesActor,
  executor: SelectExecutor = db,
): Promise<RawTaskAssigneeRow[]> {
  const ids = [...new Set(taskIds.filter((id): id is string => typeof id === 'string' && id.length > 0))];
  if (ids.length === 0) {
    return [];
  }
  const scopedProjects = actor.projectIds == null
    ? null
    : [...new Set(actor.projectIds.filter((id): id is string => typeof id === 'string' && id.length > 0))];
  if (scopedProjects !== null && scopedProjects.length === 0) {
    return [];
  }

  const held = sharedAudience(actor.audience);
  const guestPersonVisible = personVisibleSql({ orgId: actor.orgId, userId: actor.userId, guest: true }, users.id);
  const conditions: SQL[] = [
    sql`${taskAssignees.task_id} = ANY(${sql.param(ids)}::text[])`,
    eq(tasks.org_id, actor.orgId),
    eq(tasks.is_deleted, false),
    eq(tasks.is_template, false),
    visibleTaskSql(actor.userId, undefined, actor.orgId),
    activeInOrgSql(actor.orgId, users.id),
    visibleLiveMemberForOrg(actor.orgId),
    sql`(${fullWorkspaceViewSql(actor.userId, sql`${actor.orgId}`)} OR ${guestPersonVisible})`,
  ];
  if (scopedProjects !== null) {
    conditions.push(sql`${tasks.project_id} = ANY(${sql.param(scopedProjects)}::text[])`);
  }
  if (held) {
    conditions.push(taskVisibleToAudienceSql(held), personVisibleToAudienceSql(held, users.id));
  }

  const rows = await executor
    .select({
      id: taskAssignees.id,
      task_id: taskAssignees.task_id,
      primary_assignee_id: tasks.assignee_id,
      user_id: taskAssignees.user_id,
      user_name: users.name,
      user_avatar: actor.context ? avatarInRows(actor.context) : sql<string | null>`NULL::text`,
      user_kind: users.kind,
    })
    .from(taskAssignees)
    .innerJoin(tasks, eq(tasks.id, taskAssignees.task_id))
    .innerJoin(users, eq(users.id, taskAssignees.user_id))
    .where(and(...conditions))
    .orderBy(asc(taskAssignees.created_at), asc(taskAssignees.id));
  return actor.context ? rows : rows.map((row) => ({ ...row, user_avatar: null }));
}

export async function additionalAssigneesByTask(
  taskIds: readonly string[],
  actor: AdditionalAssigneesActor,
  executor: SelectExecutor = db,
): Promise<Map<string, AdditionalAssignee[]>> {
  const grouped = groupAdditionalAssignees(await loadVisibleTaskAssigneeRows(taskIds, actor, executor));
  if (!actor.context || grouped.size === 0) {
    return grouped;
  }
  const hydrated = await withAvatars(actor.context, [...grouped.values()].flat(), 'user_id', 'user_avatar');
  let offset = 0;
  for (const [taskId, list] of grouped) {
    grouped.set(taskId, hydrated.slice(offset, offset + list.length));
    offset += list.length;
  }
  return grouped;
}

export async function compactAdditionalAssigneesByTask(
  taskIds: readonly string[],
  actor: CompactAdditionalAssigneesActor,
  executor: SelectExecutor = db,
): Promise<Map<string, CompactAdditionalAssignee[]>> {
  const rows = await loadVisibleTaskAssigneeRows(
    taskIds,
    {
      orgId: actor.orgId,
      userId: actor.userId,
      audience: actor.audience,
      projectIds: actor.projectIds,
    },
    executor,
  );
  const grouped = groupAdditionalAssignees(rows);
  const compact = new Map<string, CompactAdditionalAssignee[]>();
  for (const [taskId, list] of grouped) {
    compact.set(taskId, toCompactAdditionalAssignees(list));
  }
  return compact;
}

export async function withAdditionalAssignees<T extends { id: string }>(
  rows: readonly T[],
  actor: AdditionalAssigneesActor,
  executor: SelectExecutor = db,
): Promise<Array<T & { additional_assignees: AdditionalAssignee[] }>> {
  if (rows.length === 0) {
    return [];
  }
  const byTask = await additionalAssigneesByTask(rows.map((row) => row.id), actor, executor);
  return rows.map((row) => ({
    ...row,
    additional_assignees: byTask.get(row.id) ?? [],
  }));
}

export async function withCompactAdditionalAssignees<T extends { id: string }>(
  rows: readonly T[],
  actor: CompactAdditionalAssigneesActor,
  executor: SelectExecutor = db,
): Promise<Array<T & { additional_assignees?: CompactAdditionalAssignee[] }>> {
  if (rows.length === 0) {
    return [];
  }
  const byTask = await compactAdditionalAssigneesByTask(rows.map((row) => row.id), actor, executor);
  return rows.map((row) => {
    const extra = byTask.get(row.id);
    if (extra && extra.length > 0) {
      return {
        ...row,
        additional_assignees: extra,
      };
    }
    return { ...row };
  });
}

export async function listTaskAssignees(
  taskId: string,
  actor: AdditionalAssigneesActor,
  executor: SelectExecutor = db,
): Promise<TaskAssigneeMembership[]> {
  const memberships = standaloneTaskAssignees(await loadVisibleTaskAssigneeRows([taskId], actor, executor));
  return actor.context ? withAvatars(actor.context, memberships, 'user_id', 'user_avatar') : memberships;
}
