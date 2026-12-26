import { sql } from 'drizzle-orm';
import { db } from './db.js';

/**
 * Whether the workspace has an App, so whether the tools that only work on Apps
 * and their records (APP_TOOL_NAMES) are listed. Asked each time, so a new
 * App's tools are there at once. If it can't be told, the answer is yes.
 * `forEmployees` leaves out Apps with records that no agent employee may read.
 */
export async function workspaceHasApps(orgId: string, options: { forEmployees?: boolean } = {}): Promise<boolean> {
  try {
    const [row] = (await db.execute(sql`SELECT
      EXISTS (SELECT 1 FROM module_installations WHERE org_id = ${orgId} AND is_deleted = false
        ${options.forEmployees ? sql`AND agent_access IN ('read', 'write')` : sql``})
      OR EXISTS (SELECT 1 FROM app_installations WHERE org_id = ${orgId} AND state IN ('active', 'disabled')) AS installed`)).rows as Array<{ installed: boolean }>;
    return row?.installed !== false;
  } catch {
    return true;
  }
}
