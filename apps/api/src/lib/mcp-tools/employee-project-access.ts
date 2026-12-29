import { and, eq, inArray, sql, type SQL, type SQLWrapper } from 'drizzle-orm';
import { agentActions, agentEmployees, projects } from '@deft/db/schema';
import { QUEUED_WORK_ACTIONS } from '../agent-usage.js';
import { db } from '../db.js';
import { DEFTY_SYSTEM_EMPLOYEE_SLUG } from '../ensure-defty-membership.js';
import { NO_PROJECT_FOR_TASK, noProjectForTask } from '../resolve-project-target.js';
import type { ToolContext } from './types.js';

export type EmployeeProjectAccess =
  | {
      resolved: false;
      userId: null;
      unrestricted: false;
      projectIds: [];
    }
  | {
      resolved: true;
      userId: string;
      unrestricted: boolean;
      projectIds: string[];
    };

/**
 * Resolve the current employee task boundary from the database.
 *
 * Historical rows use both NULL and [] for org-wide access, so only a
 * non-empty project_ids array is restrictive. Callers must treat an
 * unresolved employee as denied rather than falling back to org scope.
 */
export async function loadEmployeeProjectAccess(
  ctx: Pick<ToolContext, 'org_id' | 'employee_id'>,
  executor: Pick<typeof db, 'select'> = db,
): Promise<EmployeeProjectAccess> {
  const [employee] = await executor
    .select({
      user_id: agentEmployees.user_id,
      slug: agentEmployees.slug,
      project_ids: agentEmployees.project_ids,
      runtime_kind: agentEmployees.runtime_kind,
      is_byoa: agentEmployees.is_byoa,
      is_active: agentEmployees.is_active,
      is_deleted: agentEmployees.is_deleted,
    })
    .from(agentEmployees)
    .where(
      and(
        eq(agentEmployees.id, ctx.employee_id),
        eq(agentEmployees.org_id, ctx.org_id),
      ),
    )
    .limit(1);

  // Defty is an internal system principal whose hidden employee row is kept
  // soft-deleted by design. It is not a user-created runtime and remains
  // organization-wide; every external employee still fails closed on pause
  // or deletion.
  const isDeftySystem = employee?.runtime_kind === 'defty_system'
    && employee.slug === DEFTY_SYSTEM_EMPLOYEE_SLUG
    && employee.is_byoa === false;
  if (!employee || !employee.is_active || (employee.is_deleted && !isDeftySystem)) {
    return {
      resolved: false,
      userId: null,
      unrestricted: false,
      projectIds: [],
    };
  }

  const projectIds = [...new Set(
    (isDeftySystem ? [] : employee.project_ids ?? []).filter(
      (projectId): projectId is string => typeof projectId === 'string' && projectId.length > 0,
    ),
  )];

  return {
    resolved: true,
    userId: employee.user_id,
    unrestricted: projectIds.length === 0,
    projectIds,
  };
}

export function employeeProjectAccessAllows(
  access: EmployeeProjectAccess,
  projectId: string,
): boolean {
  return access.resolved
    && (access.unrestricted || access.projectIds.includes(projectId));
}

/** The same limit inside a query: the agent works in this project, and it is not deleted. */
export function projectOfAgentSql(employeeId: string | SQLWrapper, projectId: SQLWrapper): SQL {
  return sql`EXISTS (SELECT 1 FROM agent_employees limited JOIN projects of ON of.id = ${projectId} AND of.org_id = limited.org_id AND NOT of.is_deleted
    WHERE limited.id = ${employeeId} AND (cardinality(coalesce(limited.project_ids, ARRAY[]::text[])) = 0 OR of.id = ANY(limited.project_ids)))`;
}

/**
 * On agent_actions: an agent with chosen projects reads no action that names a task (by id or key) or a project (by id,
 * key or name) outside them, and no earlier check-in, trigger or plan import: their text lists what was in the projects
 * of that day. The name counts only while no id says a project of its own. Every lookup is by id, but the ones by key
 * and by name.
 */
export function actionInAgentProjectsSql(employeeId: string): SQL {
  const { params, org_id, action } = agentActions;
  const outside = sql`(outside.is_deleted OR outside.id <> ALL(limited.project_ids))`;
  return sql`NOT EXISTS (SELECT 1 FROM agent_employees limited WHERE limited.id = ${employeeId} AND cardinality(coalesce(limited.project_ids, ARRAY[]::text[])) > 0 AND (
    ${action} IN ('heartbeat_tick', 'trigger_dispatch', 'workspace_plan_import')
    OR EXISTS (SELECT 1 FROM jsonb_each(CASE jsonb_typeof(${params}) WHEN 'object' THEN ${params} ELSE '{}'::jsonb END) AS field(name, content)
      CROSS JOIN LATERAL jsonb_array_elements_text(CASE jsonb_typeof(field.content) WHEN 'array' THEN field.content WHEN 'string' THEN jsonb_build_array(field.content) ELSE '[]'::jsonb END) AS said(word)
      WHERE (field.name LIKE '%project_id' AND EXISTS (SELECT 1 FROM projects outside WHERE outside.id = said.word AND outside.org_id = ${org_id} AND ${outside}))
        OR (field.name LIKE '%task_id%' AND EXISTS (SELECT 1 FROM tasks named JOIN projects outside ON outside.id = named.project_id
          WHERE named.id = said.word AND named.org_id = ${org_id} AND ${outside}))
        OR ((field.name = 'project_identifier' OR (field.name LIKE '%task_id%' AND said.word ~ '^[[:space:]]*#?[^[:space:]]+-[0-9]+[[:space:]]*$'))
          AND EXISTS (SELECT 1 FROM projects outside WHERE outside.org_id = ${org_id} AND ${outside}
            AND lower(outside.prefix) IN (lower(btrim(said.word)), regexp_replace(ltrim(lower(btrim(said.word)), '#'), '-[0-9]+$', ''))))
        OR (field.name = 'project_name' AND NOT coalesce(coalesce(${params}->>'resolved_project_id', ${params}->>'project_id') = ANY(limited.project_ids), false)
          AND EXISTS (SELECT 1 FROM projects outside WHERE outside.org_id = ${org_id} AND ${outside} AND lower(btrim(outside.name)) = lower(btrim(said.word)))))))`;
}

/** The same for what waits, but for the work itself: that was made for the agent as it is now, or given to it by somebody. */
export function waitingInAgentProjectsSql(employeeId: string): SQL {
  return sql`(${inArray(agentActions.action, QUEUED_WORK_ACTIONS)} OR ${actionInAgentProjectsSql(employeeId)})`;
}

/** The same limit for a query of projects. */
export function employeeProjectsSql(access: EmployeeProjectAccess): SQL | undefined {
  return !access.resolved ? sql`false` : access.unrestricted ? undefined : inArray(projects.id, access.projectIds);
}

/** What an agent is told when there is no project its task could go to. */
export function noTaskProjectMessage(access: EmployeeProjectAccess): string {
  return access.unrestricted
    ? NO_PROJECT_FOR_TASK
    : 'There is no project this agent can add tasks to. Ask an owner or admin to give it one.';
}

/**
 * Why a new task of this agent has no project to go to, or null when it has
 * one. Without an employee (Defty, or a person's own key) the person asking
 * decides which projects count.
 */
export async function noProjectForNewTask(
  orgId: string,
  userId: string,
  agentEmployeeId?: string | null,
): Promise<string | null> {
  if (!agentEmployeeId) return noProjectForTask(orgId, userId);
  const access = await loadEmployeeProjectAccess({ org_id: orgId, employee_id: agentEmployeeId });
  const [possible] = await db.select({ id: projects.id }).from(projects)
    .where(and(eq(projects.org_id, orgId), eq(projects.is_archived, false), eq(projects.is_deleted, false), employeeProjectsSql(access)))
    .limit(1);
  return possible ? null : noTaskProjectMessage(access);
}

export async function employeeCanAccessProject(
  ctx: Pick<ToolContext, 'org_id' | 'employee_id'>,
  projectId: string,
  executor: Pick<typeof db, 'select'> = db,
): Promise<boolean> {
  return employeeProjectAccessAllows(
    await loadEmployeeProjectAccess(ctx, executor),
    projectId,
  );
}
