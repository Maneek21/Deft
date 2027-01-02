// Who may see a task. Two rules, both here:
//
// - A restricted task (metadata.visibility = 'restricted') is seen only by
//   the people it names (assignee, co-assignee, creator, named viewer)
//   and its project's lead. Watching is a subscription for every role.
// - A guest sees tasks in projects they lead or belong to, and tasks that
//   name them. A guest belongs to a project linked to a space of that
//   workspace they are a member of (archived or not). A task names them as
//   its assignee, a co-assignee, its creator or a named viewer. The guest rule
//   applies alongside the restricted rule. The role is read from
//   org_members for the task's workspace, as people-visibility.ts does, never
//   from a session or token claim.
//
// Whoever sees a task sees the names on it: its assignees, its creator, who
// commented and who changed it. That is intended, also for a guest who sees
// those people nowhere else (people-visibility-sql.ts) and for an agent held
// to a guest: the name only, never an email address or a profile.
//
// Every condition here is total (true or false, never NULL), so `NOT` of one
// means "hidden". This module reads no database itself, so the workspace
// exporter can use it.
import { or, sql, eq, type SQL, type SQLWrapper } from 'drizzle-orm';
import { agentEmployees, projectSpaces, projects, spaceMembers, spaces, taskActivity, taskAssignees, tasks, users } from '@deft/db/schema';
import { fullWorkspaceViewSql, sharedSpacePeopleSql, type PeopleViewer } from './people-visibility-sql.js';

/** The task columns the rules read, for a query that names `tasks` by an alias. */
export type TaskVisibilityColumns = Readonly<{
  id: SQLWrapper;
  orgId: SQLWrapper;
  projectId: SQLWrapper;
  assigneeId: SQLWrapper;
  createdBy: SQLWrapper;
  metadata: SQLWrapper;
}>;

const TABLE_COLUMNS: TaskVisibilityColumns = {
  id: tasks.id,
  orgId: tasks.org_id,
  projectId: tasks.project_id,
  assigneeId: tasks.assignee_id,
  createdBy: tasks.created_by,
  metadata: tasks.metadata,
};

/** The columns of `tasks` under the SQL alias `alias` (for example `t`). */
export function taskAliasColumns(alias: string): TaskVisibilityColumns {
  if (!/^[a-z_][a-z0-9_]*$/.test(alias)) throw new Error(`Invalid task alias: ${alias}`);
  const column = (name: string) => sql.raw(`${alias}.${name}`);
  return {
    id: column('id'),
    orgId: column('org_id'),
    projectId: column('project_id'),
    assigneeId: column('assignee_id'),
    createdBy: column('created_by'),
    metadata: column('metadata'),
  };
}

export function unrestrictedTaskCondition() {
  return sql`coalesce(${tasks.metadata}->>'visibility', 'org') != 'restricted'`;
}

// Every check below is a lookup by key (a scalar subquery), never IN or
// EXISTS: PostgreSQL plans those twice (per row and hashed), and these
// conditions sit inside checks it plans on every Inbox read and approval
// review (lib/attention.ts).

/**
 * True when the task names `userId`: assignee, co-assignee, creator or named
 * viewer. Never NULL.
 */
function taskNamesUserSql(userId: string | SQLWrapper, task: TaskVisibilityColumns): SQL {
  return sql`(${taskRowNamesUserSql(userId, task)}
    OR COALESCE((SELECT true FROM ${taskAssignees} named_assignee
      WHERE named_assignee.task_id = ${task.id} AND named_assignee.user_id = ${userId} LIMIT 1), false))`;
}

/** What keeps a task open to a guest who left its rooms: it names them. Never NULL. (Leading its project does too.) */
export function taskNamesPersonSql(userId: string): SQL {
  return taskNamesUserSql(userId, TABLE_COLUMNS);
}

/** The part of `taskNamesUserSql` the task's own row answers: assignee, creator or named viewer. Never NULL. */
function taskRowNamesUserSql(userId: string | SQLWrapper, task: TaskVisibilityColumns): SQL {
  return sql`COALESCE(${task.assigneeId} = ${userId}, false)
    OR COALESCE(${task.createdBy} = ${userId}, false)
    OR coalesce(${task.metadata}->'visible_user_ids', '[]'::jsonb) ? ${userId}`;
}

/**
 * The projects of the live tasks of `orgId` that name `userId`, each once and
 * never NULL: assignee, co-assignee, creator or named viewer, as
 * in `taskNamesUserSql`. It says nothing about the project
 * itself, which may be deleted. For a list of projects read by a guest
 * (`visibleListedProjectSql`): one read of the workspace's
 * tasks, whatever the number of projects.
 */
export function namedTaskProjectIdsSql(userId: string, orgId: string): SQL {
  return sql`SELECT DISTINCT named_task.project_id FROM ${tasks} named_task
    WHERE named_task.org_id = ${orgId}
      AND named_task.is_deleted = false
      AND named_task.project_id IS NOT NULL
      AND (${taskRowNamesUserSql(userId, taskAliasColumns('named_task'))}
        OR named_task.id IN (SELECT named_assignee.task_id FROM ${taskAssignees} named_assignee WHERE named_assignee.user_id = ${userId}))`;
}

/** The task's project is linked to a space of the task's workspace that `userId` is a member of. Never NULL. */
function taskInRoomOfSql(userId: string | SQLWrapper, task: TaskVisibilityColumns, knownOrgId?: string): SQL {
  const rooms = sql`FROM ${projectSpaces} member_link
        JOIN ${spaceMembers} member_space_member
          ON member_space_member.space_id = member_link.space_id AND member_space_member.user_id = ${userId}
        JOIN ${spaces} member_space ON member_space.id = member_link.space_id AND member_space.org_id = ${knownOrgId ?? task.orgId}`;
  // For a batch in one workspace PostgreSQL can read the matching projects once.
  if (knownOrgId !== undefined) return sql`COALESCE(${task.projectId} IN (SELECT member_link.project_id ${rooms}), false)`;
  return sql`COALESCE((SELECT true ${rooms} WHERE member_link.project_id = ${task.projectId} LIMIT 1), false)`;
}

/**
 * What a guest may see, without the role check: a task that names them,
 * a task of a project they lead, or an
 * unrestricted task of a project linked to a space of the task's workspace
 * they are a member of (archived or not). So the restricted rule is included:
 * a restricted task needs the guest named on it or leading its project.
 * Never NULL. Use it only behind the role check (`guestTaskScopeSql`,
 * `taskHiddenFromGuestSql`).
 */
export function memberProjectOrNamedTaskSql(userId: string | SQLWrapper, task: TaskVisibilityColumns): SQL {
  return sql`(${taskNamesUserSql(userId, task)}
    OR COALESCE((SELECT true FROM ${projects} member_led_project
      WHERE member_led_project.id = ${task.projectId} AND member_led_project.lead_id = ${userId}), false)
    OR (${taskInRoomOfSql(userId, task)}
      AND coalesce(${task.metadata}->>'visibility', 'org') != 'restricted'))`;
}

/**
 * The guest rule alone: true unless `userId` is a guest of the task's
 * workspace and may not see it (`memberProjectOrNamedTaskSql`, which applies
 * the restricted rule to a guest). Always true for an owner, admin or member;
 * for them combine it with the restricted rule (`visibleTaskCondition` does
 * both). Never NULL.
 *
 * `knownOrgId` is for a query that itself says the task's org_id is that
 * workspace: with a `userId` that is a value too, the role is then read once
 * in the statement, not again for every task. The answer is the same. Leave
 * it out wherever the query does not say so.
 */
export function guestTaskScopeSql(userId: string | SQLWrapper, task: TaskVisibilityColumns = TABLE_COLUMNS, knownOrgId?: string): SQL {
  return sql`(${fullWorkspaceViewSql(userId, knownOrgId === undefined ? task.orgId : sql`${knownOrgId}`)}
    OR ${memberProjectOrNamedTaskSql(userId, task)})`;
}

/**
 * True when the task `taskId` of `orgId` exists and `userId`, as a guest of
 * that workspace, may not see it. Always false for an owner, admin or member,
 * and for an id that names no task. For a surface that names a task by id
 * (an Inbox item, a notification) rather than reading the task.
 */
export function taskHiddenFromGuestSql(userId: string | SQLWrapper, taskId: SQLWrapper, orgId: SQLWrapper): SQL {
  return sql`COALESCE((SELECT ${guestTaskScopeSql(userId, taskAliasColumns('guest_hidden_task'))} IS NOT TRUE
    FROM ${tasks} guest_hidden_task
    WHERE guest_hidden_task.id = ${taskId} AND guest_hidden_task.org_id = ${orgId}), false)`;
}

/**
 * The restricted rule alone, for a person the statement already knows is not a
 * guest (for a guest it is not enough: use `visibleTaskSql`). Never NULL.
 */
export function restrictedTaskRuleSql(userId: string | SQLWrapper, task: TaskVisibilityColumns = TABLE_COLUMNS): SQL {
  return sql`(coalesce(${task.metadata}->>'visibility', 'org') != 'restricted'
      OR ${taskNamesUserSql(userId, task)}
      OR COALESCE((SELECT true FROM ${projects} led_project
        WHERE led_project.id = ${task.projectId} AND led_project.lead_id = ${userId}), false))`;
}

/**
 * Both rules, for a query that does not join `projects` (the project lead is
 * read by a subquery): on `tasks` itself by default, or on `tasks` under an
 * alias (`taskAliasColumns`). Every surface that returns task rows, titles
 * or counts uses this or `visibleTaskCondition`, never `guestTaskScopeSql`
 * alone (that is the guest rule only). `knownOrgId`: see `guestTaskScopeSql`.
 */
export function visibleTaskSql(userId: string | SQLWrapper, task: TaskVisibilityColumns = TABLE_COLUMNS, knownOrgId?: string): SQL {
  return sql`COALESCE((${restrictedTaskRuleSql(userId, task)}
    AND ${guestTaskScopeSql(userId, task, knownOrgId)}), false)`;
}

/**
 * `visibleTaskSql` with each lookup written once, for a check inside a larger
 * rule (an Inbox item, an approval), where every lookup costs a backend memory
 * to plan. Both rules pass for a person the task names and for its project's
 * lead, so those two are asked once, beside what is left of the two rules:
 * the task is unrestricted and they see the whole workspace or belong to
 * one of its project rooms. Never NULL.
 */
export function visibleTaskOnceSql(userId: string | SQLWrapper, task: TaskVisibilityColumns): SQL {
  const leads = sql`COALESCE((SELECT true FROM ${projects} led_project
    WHERE led_project.id = ${task.projectId} AND led_project.lead_id = ${userId}), false)`;
  return taskAccessSql(userId, task, leads);
}

/** The same rule for a batch of tasks joined to projects in one workspace. */
export function visibleTaskBatchSql(userId: string, orgId: string): SQL {
  return sql`(${tasks.org_id} = ${orgId} AND ${taskAccessSql(userId, TABLE_COLUMNS, eq(projects.lead_id, userId), orgId)})`;
}

function taskAccessSql(userId: string | SQLWrapper, task: TaskVisibilityColumns, leads: SQL, knownOrgId?: string): SQL {
  const org = knownOrgId === undefined ? task.orgId : sql`${knownOrgId}`;
  const unrestricted = sql`coalesce(${task.metadata}->>'visibility', 'org') != 'restricted'`;
  return sql`COALESCE(((${unrestricted}
      AND (${fullWorkspaceViewSql(userId, org)} OR ${taskInRoomOfSql(userId, task, knownOrgId)}))
    OR ${taskNamesUserSql(userId, task)}
    OR ${leads}), false)`;
}

/**
 * Restricted tasks are hidden from org-wide surfaces unless the caller has a
 * direct relationship to the task, and a guest sees only the tasks of their
 * projects and the tasks that name them. The check expects queries to join
 * projects. `knownOrgId`: see `guestTaskScopeSql`.
 */
export function visibleTaskCondition(userId: string, knownOrgId?: string): SQL {
  const restrictedRule = or(
    unrestrictedTaskCondition(),
    taskNamesUserSql(userId, TABLE_COLUMNS),
    eq(projects.lead_id, userId),
  );
  // Total: a NULL (an unassigned task, a project with no lead) reads as false.
  return sql`COALESCE((${restrictedRule} AND ${guestTaskScopeSql(userId, TABLE_COLUMNS, knownOrgId)}), false)`;
}

/**
 * The entries of a task's history a reader is told, for every read that gives them out: a guest hears of no parent
 * task, neither one that is gone nor one it was moved to. `fullViews` are `fullWorkspaceViewSql` of the person and, in a shared conversation, of everyone
 * who reads the answer (`fullWorkspaceViewForAudienceSql`). Never NULL when the action is not.
 */
export function toldTaskActivitySql(fullViews: readonly SQL[], action: SQLWrapper = taskActivity.action): SQL {
  return sql`(${action} NOT IN ('parent_deleted', 'parent_changed') OR (${sql.join([...fullViews], sql` AND `)}))`;
}

/**
 * How the line of a hand-over that failed ends, after the agent's name; and the line for a reader who may not see that
 * agent. Stored lines are recognised by this end: when the words change, keep the old ones here too.
 */
export const FAILED_TASK_HANDOVER_SUFFIX = ' could not be told about this task. Try again.';
export const FAILED_TASK_HANDOVER_WITHOUT_NAME = `An agent${FAILED_TASK_HANDOVER_SUFFIX}`;

/**
 * One stored value (`old_value` or `new_value`) of a task's history as its
 * reader may see it: lines that hold a person (`assignee_id`, `assignee`, or
 * an additional assignee change) keep the value only when every reader may see
 * that person, and otherwise read `'someone else'`. The failed hand-over line
 * (`agent_progress`, `old_value = 'failed'`, ending in `FAILED_TASK_HANDOVER_SUFFIX`)
 * keeps the agent's name only when every reader may see that agent's account,
 * and otherwise reads `FAILED_TASK_HANDOVER_WITHOUT_NAME`. Non-person lines,
 * NULL, self-written agent progress and full-view readers get the stored value
 * unchanged. So does the line of a sign-off: the task itself shows whom it was
 * asked of. `hidden` stands in place of the two texts, to ask whether a value is kept.
 */
export function toldTaskActivityValueSql(
  value: SQLWrapper,
  entry: Readonly<{ action?: SQLWrapper; field?: SQLWrapper; oldValue?: SQLWrapper; actingAgentEmployeeId?: SQLWrapper; hidden?: SQLWrapper }>,
  reader: PeopleViewer | Readonly<{
    orgId: string;
    fullViews: readonly SQL[];
    readerIds: readonly string[];
    seen: (personId: SQLWrapper) => SQL;
  }>,
): SQL<string | null> {
  if ('guest' in reader && !reader.guest) return sql<string | null>`${value}`;
  const action = entry.action ?? taskActivity.action;
  const field = entry.field ?? taskActivity.field;
  const oldValue = entry.oldValue ?? taskActivity.old_value;
  const actingAgentId = entry.actingAgentEmployeeId ?? taskActivity.acting_agent_employee_id;
  const holdsPerson = sql`(COALESCE(${field} IN ('assignee_id', 'assignee'), false)
    OR COALESCE(${action} IN ('added_an_assignee', 'removed_an_assignee'), false))`;
  const failedHandover = sql`(COALESCE(${action} = 'agent_progress', false)
    AND COALESCE(${oldValue} = 'failed', false)
    AND COALESCE(right(${value}, ${FAILED_TASK_HANDOVER_SUFFIX.length}) = ${FAILED_TASK_HANDOVER_SUFFIX}, false))`;
  const anchor = 'guest' in reader
    ? sql`${reader.userId}::text`
    : sql`(SELECT activity_anchor.user_id
        FROM unnest(${sql.param([...new Set(reader.readerIds)])}::text[]) activity_anchor(user_id)
        WHERE NOT ${fullWorkspaceViewSql(sql.raw('activity_anchor.user_id'), sql`${reader.orgId}`)}
        LIMIT 1)`;
  const fullView = 'guest' in reader ? sql`` : sql` OR (${sql.join([...reader.fullViews], sql` AND `)})`;
  const alsoSeen = 'guest' in reader ? sql`` : sql` AND ${reader.seen(sql.raw('activity_person.id'))}`;
  const visibleRoomPeople = sql`(
        SELECT visible_anchor.user_id FROM (SELECT ${anchor} AS user_id) visible_anchor
        WHERE visible_anchor.user_id IS NOT NULL
        UNION
        ${sharedSpacePeopleSql({ orgId: reader.orgId, userId: anchor })}
      ) activity_room_person
      JOIN ${users} activity_person ON activity_person.id = activity_room_person.user_id`;
  return sql<string | null>`CASE
    WHEN (NOT ${holdsPerson} AND NOT ${failedHandover}) OR ${value} IS NULL${fullView} THEN ${value}
    WHEN ${failedHandover} THEN CASE
      WHEN EXISTS (
        SELECT 1 FROM ${visibleRoomPeople}
        JOIN ${agentEmployees} activity_agent
          ON activity_agent.id = ${actingAgentId}
         AND activity_agent.org_id = ${reader.orgId}
         AND activity_agent.user_id = activity_person.id
        WHERE true${alsoSeen}
      ) THEN ${value}
      ELSE ${entry.hidden ?? FAILED_TASK_HANDOVER_WITHOUT_NAME}
    END
    WHEN EXISTS (
      SELECT 1 FROM ${visibleRoomPeople}
      WHERE (activity_person.id = ${value}
          OR (COALESCE(${field} = 'assignee', false) AND activity_person.name = ${value}))${alsoSeen}
    ) THEN ${value}
    ELSE ${entry.hidden ?? sql`'someone else'`}
  END`;
}

/**
 * A task that stands alone for `userId`: it has no parent, or, for a guest, none they may see. The same rule as
 * `withoutHiddenParents` (task-parent-projection.ts), for a list of their own tasks. Never NULL.
 */
export function topLevelTaskForSql(userId: string, orgId: string): SQL {
  return sql`(${tasks.parent_task_id} IS NULL OR (NOT ${fullWorkspaceViewSql(userId, sql`${orgId}`)}
    AND NOT COALESCE((SELECT ${visibleTaskSql(userId, taskAliasColumns('seen_parent'), orgId)} FROM ${tasks} seen_parent
      WHERE seen_parent.id = ${tasks.parent_task_id} AND seen_parent.org_id = ${orgId} AND seen_parent.is_deleted = false), false)))`;
}

/**
 * The part of a task's metadata that restricts it (`visibility` and
 * `visible_user_ids`), to carry onto a task made from it (a duplicate, the
 * next occurrence of a recurring task) so the copy is hidden from the same
 * people. `alsoNamed` are the people the original names in other ways that
 * the copy does not keep (its creator, its co-assignees, or an assignee left
 * out of the copy): they become named viewers of the copy, so it reaches the
 * same people. Undefined for a task that is not restricted.
 */
export function taskRestrictionMetadata(
  metadata: unknown,
  alsoNamed: ReadonlyArray<string | null | undefined> = [],
): { visibility: 'restricted'; visible_user_ids: string[] } | undefined {
  if (!metadata || typeof metadata !== 'object') return undefined;
  const source = metadata as Record<string, unknown>;
  if (source.visibility !== 'restricted') return undefined;
  // The rule reads `visible_user_ids` with jsonb `?`: array elements, or the
  // keys of an object. Both forms carry over.
  const viewers = source.visible_user_ids;
  const named = Array.isArray(viewers)
    ? viewers.filter((id): id is string => typeof id === 'string')
    : viewers && typeof viewers === 'object' ? Object.keys(viewers) : [];
  return {
    visibility: 'restricted',
    visible_user_ids: [...new Set([...named, ...alsoNamed.filter((id): id is string => typeof id === 'string' && id.length > 0)])],
  };
}
