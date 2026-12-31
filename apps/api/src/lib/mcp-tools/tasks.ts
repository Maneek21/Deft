import { queryCompactTasks, type CompactTaskQuery } from '../task-compact-query.js';
import type { ToolContext, ToolResult } from './types.js';
import { errorResult, textResult } from './types.js';
import { loadEmployeeProjectAccess } from './employee-project-access.js';
import { withCompactAdditionalAssignees } from '../task-additional-assignees.js';

export type TaskQueryArgs = CompactTaskQuery & {
  caller_employee_slug: string;
  filter?: {
    status?: string;
    assignee_id?: string;
    project_id?: string;
  };
};

export async function taskQuery(args: TaskQueryArgs, ctx: ToolContext): Promise<ToolResult> {
  try {
    const projectAccess = await loadEmployeeProjectAccess(ctx);
    if (!projectAccess.resolved) return errorResult('task_query: caller employee not found');
    const legacy = args.filter ?? {};
    const projectIds = projectAccess.unrestricted ? null : projectAccess.projectIds;
    const rows = await queryCompactTasks({
      ...args,
      project_id: args.project_id ?? legacy.project_id,
      statuses: args.statuses ?? (legacy.status ? [legacy.status] : undefined),
      assignee_ids: args.assignee_ids ?? (legacy.assignee_id ? [legacy.assignee_id] : undefined),
    }, {
      orgId: ctx.org_id,
      userId: projectAccess.userId,
      employeeId: ctx.employee_id,
      projectIds,
      audience: ctx.room?.audience,
    });
    return textResult(
      await withCompactAdditionalAssignees(rows, {
        orgId: ctx.org_id,
        userId: projectAccess.userId,
        projectIds,
        audience: ctx.room?.audience,
      }),
    );
  } catch (err) {
    return errorResult(`task_query failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}
