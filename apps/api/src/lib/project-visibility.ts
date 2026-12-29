// Which projects a caller may see: a project's name, prefix, icon, colour,
// lead and counts. Its description goes with its updates
// (`toldProjectDescriptionSql`).
//
// Owners, admins, members and agents see every project of their workspace,
// as before. A guest sees a project only when it is connected to something
// they can already see:
//
// - a live task of the project they may see (task-visibility.ts: a task
//   that names them, or an unrestricted task of a project linked to one of
//   their rooms);
// - a room of the workspace they are a member of (archived or not) that the
//   project is linked to (project_spaces), even before it has tasks;
// - or they lead it.
//
// Everything else is hidden from a guest exactly as a project that does not
// exist: lists leave it out and a read by id answers 404. The role is read
// from org_members for the project's workspace (fullWorkspaceViewSql), never
// from a session or token claim.
//
// Every condition here is total (true or false, never NULL). Like
// task-visibility.ts, this module reads no database itself, so the workspace
// exporter can use it, and each check is a lookup by key (a scalar
// subquery), never IN or EXISTS; only `visibleListedProjectSql`, for lists,
// reads the workspace's tasks, once.
import { sql, type SQL, type SQLWrapper } from 'drizzle-orm';
import { projectSpaces, projects, spaceMembers, spaces, tasks } from '@deft/db/schema';
import { fullWorkspaceViewSql } from './people-visibility-sql.js';
import { namedTaskProjectIdsSql, taskAliasColumns, visibleTaskOnceSql } from './task-visibility.js';

/** The project columns the rule reads, for a query that names `projects` by an alias. */
export type ProjectVisibilityColumns = Readonly<{
  id: SQLWrapper;
  orgId: SQLWrapper;
  leadId: SQLWrapper;
}>;

const TABLE_COLUMNS: ProjectVisibilityColumns = {
  id: projects.id,
  orgId: projects.org_id,
  leadId: projects.lead_id,
};

/** The columns of `projects` under the SQL alias `alias` (for example `p`). */
export function projectAliasColumns(alias: string): ProjectVisibilityColumns {
  if (!/^[a-z_][a-z0-9_]*$/.test(alias)) throw new Error(`Invalid project alias: ${alias}`);
  const column = (name: string) => sql.raw(`${alias}.${name}`);
  return { id: column('id'), orgId: column('org_id'), leadId: column('lead_id') };
}

/**
 * The guest rule alone, without the role check: true when the project is
 * connected to something `userId` may see (a visible live task of it, a
 * linked room they are in, or they lead it). Never NULL. Use it only behind
 * the role check (`visibleProjectSql`), or where the caller is known to be a
 * guest. `throughTask`: when a task of the project counts (always, unless given).
 */
export function guestVisibleProjectSql(
  userId: string | SQLWrapper, project: ProjectVisibilityColumns = TABLE_COLUMNS, throughTask?: SQL,
): SQL {
  return sql`(${guestOwnProjectSql(userId, project)}
    OR ${throughTask ? sql`(${throughTask}) AND ` : sql``}COALESCE((SELECT true FROM ${tasks} connected_task
        WHERE connected_task.project_id = ${project.id}
          AND connected_task.org_id = ${project.orgId}
          AND connected_task.is_deleted = false
          AND ${visibleTaskOnceSql(userId, taskAliasColumns('connected_task'))}
        LIMIT 1), false))`;
}

/** The projects shared with a guest themselves: linked to a room they are in, or theirs to lead. */
function guestOwnProjectSql(userId: string | SQLWrapper, project: ProjectVisibilityColumns): SQL {
  return sql`(COALESCE(${project.leadId} = ${userId}, false)
    OR COALESCE((SELECT true FROM ${projectSpaces} connected_link
        JOIN ${spaceMembers} connected_space_member
          ON connected_space_member.space_id = connected_link.space_id AND connected_space_member.user_id = ${userId}
        JOIN ${spaces} connected_space ON connected_space.id = connected_link.space_id AND connected_space.org_id = ${project.orgId}
        WHERE connected_link.project_id = ${project.id} LIMIT 1), false))`;
}

/**
 * True when `userId` may add a task to the project, in any way (a new task, a
 * subtask, a copy, a template, one made from a message): always for an owner,
 * admin, member or agent, and for a guest only in a project linked to one of
 * their rooms or that they lead, never in one they see only through a task.
 * Never NULL. A route that has found the project asks taskAddRefusal
 * (resolve-project-target.ts), before it takes a task number.
 */
export function canAddTasksToProjectSql(userId: string | SQLWrapper, project: ProjectVisibilityColumns = TABLE_COLUMNS): SQL<boolean> {
  return sql<boolean>`COALESCE((${fullWorkspaceViewSql(userId, project.orgId)}
    OR ${guestOwnProjectSql(userId, project)}), false)`;
}

/**
 * True when `userId` may read the updates of the project (project-updates.ts):
 * the rule of canAddTasksToProjectSql. Always for an owner, admin, member or
 * agent, and for a guest only in a project linked to one of their rooms or
 * that they lead. Never NULL.
 */
export function readsProjectUpdatesSql(userId: string | SQLWrapper, project: ProjectVisibilityColumns = TABLE_COLUMNS): SQL<boolean> {
  return canAddTasksToProjectSql(userId, project);
}

/**
 * `readsProjectUpdatesSql` for a query that itself says the project's org_id
 * is `orgId`: the role is read once in the statement.
 */
export function readsListedProjectUpdatesSql(userId: string, orgId: string, project: ProjectVisibilityColumns = TABLE_COLUMNS): SQL<boolean> {
  return sql<boolean>`(CASE WHEN ${fullWorkspaceViewSql(userId, sql`${orgId}`)} THEN true ELSE ${guestOwnProjectSql(userId, project)} END)`;
}

/**
 * What the project's description says to `userId`: told like its updates
 * (`readsProjectUpdatesSql`), so NULL for a guest who sees the project only
 * through a task of it. For a query that itself says the project's org_id is
 * `orgId`, and names `projects` as `alias`.
 */
export function toldProjectDescriptionSql(userId: string, orgId: string, alias = 'projects'): SQL<string | null> {
  const project = projectAliasColumns(alias);
  return sql<string | null>`(CASE WHEN ${readsListedProjectUpdatesSql(userId, orgId, project)} THEN ${sql.raw(`${alias}.description`)} END)`;
}

/**
 * True when `userId` may see the project: always for an owner, admin, member
 * or agent of its workspace, and for a guest only a connected project
 * (`guestVisibleProjectSql`). Never NULL. Every surface that names, counts or
 * resolves projects for a caller who may be a guest uses this.
 */
export function visibleProjectSql(userId: string | SQLWrapper, project: ProjectVisibilityColumns = TABLE_COLUMNS): SQL {
  return sql`COALESCE((${fullWorkspaceViewSql(userId, project.orgId)}
    OR ${guestVisibleProjectSql(userId, project)}), false)`;
}

/**
 * `visibleProjectSql` for a list of projects, with the same answer for every
 * project: for a query that itself says the project's org_id is `orgId`. The
 * role is read once in the statement, and for a guest the projects of the
 * tasks that name them are collected once, instead of reading each project's
 * tasks. A lookup of one project uses `visibleProjectSql`, which reads that
 * project's tasks only.
 *
 * The tasks that name them are all a guest needs here: the other tasks they
 * may see (`memberProjectOrNamedTaskSql`) are in a project they lead or that
 * is linked to a room of theirs, which `guestOwnProjectSql` covers.
 * An owner, admin, member or agent never pays for the guest rule.
 */
export function visibleListedProjectSql(userId: string, orgId: string, project: ProjectVisibilityColumns = TABLE_COLUMNS): SQL {
  return sql`(CASE WHEN ${fullWorkspaceViewSql(userId, sql`${orgId}`)} THEN true
    ELSE (${guestOwnProjectSql(userId, project)}
      OR COALESCE(${project.id} = ANY(ARRAY(${namedTaskProjectIdsSql(userId, orgId)})), false)) END)`;
}

/**
 * True when the task `taskId` of `orgId` exists and `userId`, as a guest of
 * that workspace, may not see its project (`projectHiddenFromGuestSql`): a
 * surface that names the task by id also names its project's key. False for
 * an owner, admin, member or agent, and for an id that names no task.
 */
export function taskProjectHiddenFromGuestSql(userId: string | SQLWrapper, taskId: SQLWrapper, orgId: SQLWrapper): SQL {
  return sql`COALESCE((SELECT ${projectHiddenFromGuestSql(userId, sql.raw('project_hidden_task.project_id'), orgId)}
    FROM ${tasks} project_hidden_task
    WHERE project_hidden_task.id = ${taskId} AND project_hidden_task.org_id = ${orgId}), false)`;
}

/**
 * True when the project `projectId` of `orgId` exists and `userId`, as a
 * guest of that workspace, may not see it. Always false for an owner, admin,
 * member or agent, and for an id that names no project. For a surface that
 * names a project by id (a notification, an Inbox item) rather than reading
 * the project.
 */
export function projectHiddenFromGuestSql(userId: string | SQLWrapper, projectId: SQLWrapper, orgId: SQLWrapper): SQL {
  return sql`COALESCE((SELECT ${visibleProjectSql(userId, projectAliasColumns('guest_hidden_project'))} IS NOT TRUE
    FROM ${projects} guest_hidden_project
    WHERE guest_hidden_project.id = ${projectId} AND guest_hidden_project.org_id = ${orgId}), false)`;
}

/** `projectHiddenFromGuestSql` for a list that names projects of the one workspace `orgId` (`visibleListedProjectSql`). */
export function listedProjectHiddenFromGuestSql(userId: string, projectId: SQLWrapper, orgId: string): SQL {
  return sql`COALESCE((SELECT NOT ${visibleListedProjectSql(userId, orgId, projectAliasColumns('guest_hidden_project'))}
    FROM ${projects} guest_hidden_project
    WHERE guest_hidden_project.id = ${projectId} AND guest_hidden_project.org_id = ${orgId}), false)`;
}
