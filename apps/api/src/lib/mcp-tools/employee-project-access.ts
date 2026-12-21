import { and, eq, inArray, type SQL } from 'drizzle-orm';
import { agentEmployees, projects } from '@deft/db/schema';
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

/**
 * The project a task goes to when the agent names none: the first active
 * project in its boundary. Null when there is none, so the task has nowhere
 * to go. Checked before a task_create is queued and again when it runs.
 */
export async function defaultTaskProjectId(
  orgId: string,
  access: EmployeeProjectAccess,
  permitted?: SQL,
): Promise<string | null> {
  if (!access.resolved) return null;
  const availableProjects = await db
    .select({ id: projects.id })
    .from(projects)
    .where(and(
      eq(projects.org_id, orgId),
      eq(projects.is_archived, false),
      permitted,
      eq(projects.is_deleted, false),
      access.unrestricted ? undefined : inArray(projects.id, access.projectIds),
    ))
    .limit(access.unrestricted ? 1 : access.projectIds.length);
  if (access.unrestricted) return availableProjects[0]?.id ?? null;
  const available = new Set(availableProjects.map((project) => project.id));
  return access.projectIds.find((projectId) => available.has(projectId)) ?? null;
}

/** What an agent is told when `defaultTaskProjectId` finds nothing. */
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
  return await defaultTaskProjectId(orgId, access) ? null : noTaskProjectMessage(access);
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
