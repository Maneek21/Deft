import { and, eq, inArray, sql, type SQL } from 'drizzle-orm';
import type { Context } from 'hono';
import { agentEmployees, taskAssignees, tasks, users } from '@deft/db/schema';
import { personalEmployeeSql } from './agent-personal-program.js';
import { asksForAvatarAddresses, avatarInRows, withAvatars } from './avatar-address.js';
import type { CoreDatabaseTransaction } from './database-transaction.js';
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
  includeTemplateTaskId?: string | null;
  hydrateAvatars?: boolean;
}>;

export type CompactAdditionalAssigneesActor = Omit<AdditionalAssigneesActor, 'context' | 'hydrateAvatars'>;

export type SelectExecutor = Pick<typeof db, 'execute'>;

/**
 * Removes an account's `task_assignees` row(s) after it becomes primary
 * assignee, except when the account is a personal agent whose `task_assignees`
 * row records owner-granted work (`lib/agent-personal-work.ts`).
 */
export async function clearAdditionalAssigneeForPrimary(
  tx: Pick<CoreDatabaseTransaction, 'delete'>,
  orgId: string,
  taskIds: string | readonly string[],
  userId: string,
): Promise<Array<{ id: string }>> {
  const ids = typeof taskIds === 'string' ? [taskIds] : [...new Set(taskIds.filter(Boolean))];
  if (ids.length === 0 || !userId) return [];
  const taskCond = ids.length === 1 ? eq(taskAssignees.task_id, ids[0]!) : inArray(taskAssignees.task_id, ids);
  return tx.delete(taskAssignees)
    .where(and(
      taskCond,
      eq(taskAssignees.user_id, userId),
      sql`NOT EXISTS (
        SELECT 1 FROM ${agentEmployees}
        WHERE agent_employees.org_id = ${orgId}
          AND agent_employees.user_id = ${userId}
          AND agent_employees.is_deleted = false
          AND ${personalEmployeeSql()}
      )`,
    ))
    .returning({ id: taskAssignees.id });
}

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

/** Load visible, active task_assignees rows in one materialized-CTE batch query over distinct returned task IDs. */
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
  const avatarExpr = actor.context ? avatarInRows(actor.context) : sql<string | null>`NULL::text`;
  const viewerFullView = sql`COALESCE((SELECT full_view FROM viewer_scope), false)`;
  const guestPersonVisible = personVisibleSql({ orgId: actor.orgId, userId: actor.userId, guest: true }, users.id);
  const personConditions: SQL[] = [
    activeInOrgSql(actor.orgId, users.id),
    visibleLiveMemberForOrg(actor.orgId),
    sql`(${viewerFullView} OR ${guestPersonVisible})`,
  ];
  if (held) {
    personConditions.push(personVisibleToAudienceSql(held, users.id));
  }

  const includeTemplateId = typeof actor.includeTemplateTaskId === 'string' && actor.includeTemplateTaskId.length > 0
    ? actor.includeTemplateTaskId
    : null;
  const taskConditions: SQL[] = [
    eq(tasks.org_id, actor.orgId),
    eq(tasks.is_deleted, false),
    includeTemplateId
      ? sql`(${tasks.is_template} = false OR ${tasks.id} = ${includeTemplateId})`
      : eq(tasks.is_template, false),
    visibleTaskSql(actor.userId, undefined, actor.orgId),
  ];
  if (scopedProjects !== null) {
    taskConditions.push(sql`${tasks.project_id} = ANY(${sql.param(scopedProjects)}::text[])`);
  }
  if (held) {
    taskConditions.push(taskVisibleToAudienceSql(held));
  }

  const result = await executor.execute(sql`
    WITH candidate_links AS MATERIALIZED (
      SELECT
        ${taskAssignees.id} AS id,
        ${taskAssignees.task_id} AS task_id,
        ${taskAssignees.user_id} AS user_id,
        ${taskAssignees.created_at} AS created_at
      FROM ${taskAssignees}
      WHERE ${taskAssignees.task_id} = ANY(${sql.param(ids)}::text[])
    ),
    viewer_scope AS MATERIALIZED (
      SELECT ${fullWorkspaceViewSql(actor.userId, sql`${actor.orgId}`)} AS full_view
      WHERE EXISTS (SELECT 1 FROM candidate_links)
    ),
    visible_people AS MATERIALIZED (
      SELECT
        ${users.id} AS user_id,
        ${users.name} AS user_name,
        ${avatarExpr} AS user_avatar,
        ${users.kind} AS user_kind
      FROM ${users}
      WHERE EXISTS (SELECT 1 FROM candidate_links)
        AND ${users.id} = ANY(ARRAY(SELECT DISTINCT user_id FROM candidate_links))
        AND ${and(...personConditions)}
    ),
    visible_tasks AS MATERIALIZED (
      SELECT
        ${tasks.id} AS task_id,
        ${tasks.assignee_id} AS primary_assignee_id
      FROM (
        SELECT DISTINCT cl.task_id
        FROM candidate_links cl
        INNER JOIN visible_people vp ON vp.user_id = cl.user_id
      ) needed_tasks
      CROSS JOIN LATERAL (
        SELECT *
        FROM ${tasks}
        WHERE ${tasks.id} = needed_tasks.task_id
        LIMIT 1
      ) ${tasks}
      WHERE ${and(...taskConditions)}
    )
    SELECT
      candidate_links.id,
      candidate_links.task_id,
      visible_tasks.primary_assignee_id,
      candidate_links.user_id,
      visible_people.user_name,
      visible_people.user_avatar,
      visible_people.user_kind
    FROM candidate_links
    INNER JOIN visible_tasks ON visible_tasks.task_id = candidate_links.task_id
    INNER JOIN visible_people ON visible_people.user_id = candidate_links.user_id
    ORDER BY candidate_links.created_at ASC, candidate_links.id ASC
  `);
  const rows = result.rows as unknown as RawTaskAssigneeRow[];
  return actor.context ? rows : rows.map((row) => ({ ...row, user_avatar: null }));
}

export async function additionalAssigneesByTask(
  taskIds: readonly string[],
  actor: AdditionalAssigneesActor,
  executor: SelectExecutor = db,
): Promise<Map<string, AdditionalAssignee[]>> {
  const grouped = groupAdditionalAssignees(await loadVisibleTaskAssigneeRows(taskIds, actor, executor));
  if (!actor.context || actor.hydrateAvatars === false || grouped.size === 0 || !asksForAvatarAddresses(actor.context)) {
    return grouped;
  }
  const uniqueIds = new Set<string>();
  for (const list of grouped.values()) {
    for (const person of list) {
      uniqueIds.add(person.user_id);
    }
  }
  const hydrated = await withAvatars(
    actor.context,
    [...uniqueIds].map((user_id) => ({ user_id, user_avatar: null as string | null })),
    'user_id',
    'user_avatar',
  );
  const avatarByUserId = new Map(hydrated.map((entry) => [entry.user_id, entry.user_avatar]));
  for (const list of grouped.values()) {
    for (const person of list) {
      person.user_avatar = avatarByUserId.get(person.user_id) ?? null;
    }
  }
  return grouped;
}

/** Hydrate primary and co-assignee avatar addresses in one distinct-user query when requested. */
export async function hydrateTaskListAvatars<T extends { id: string; assignee_id: string | null; assignee_avatar: string | null }>(
  c: Context,
  rows: readonly T[],
  additionalMap: ReadonlyMap<string, AdditionalAssignee[]>,
): Promise<T[]> {
  if (!asksForAvatarAddresses(c)) {
    return [...rows];
  }
  const ids = new Set<string>();
  for (const row of rows) {
    if (row.assignee_id) {
      ids.add(row.assignee_id);
    }
  }
  for (const list of additionalMap.values()) {
    for (const person of list) {
      ids.add(person.user_id);
    }
  }
  if (ids.size === 0) {
    return [...rows];
  }
  const hydrated = await withAvatars(
    c,
    [...ids].map((id) => ({ id, avatar: null as string | null })),
    'id',
    'avatar',
  );
  const avatarById = new Map(hydrated.map((entry) => [entry.id, entry.avatar]));
  for (const list of additionalMap.values()) {
    for (const person of list) {
      person.user_avatar = avatarById.get(person.user_id) ?? null;
    }
  }
  return rows.map((row) => ({
    ...row,
    assignee_avatar: row.assignee_id ? (avatarById.get(row.assignee_id) ?? null) : null,
  }));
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
      includeTemplateTaskId: actor.includeTemplateTaskId,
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
