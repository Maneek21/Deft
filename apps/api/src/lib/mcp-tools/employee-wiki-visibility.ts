import { and, eq, isNull, or } from 'drizzle-orm';
import { wikiPages } from '@deft/db/schema';
import { visibleWikiPageCondition } from '../wiki-visibility.js';

/**
 * Employee-owned memory rows written by `memory_write` (`scope = 'user'`,
 * `user_id IS NULL`, `agent_employee_id = employeeId`) from non-routed origins.
 * Used only inside employee-authenticated MCP tools (never human callers).
 */
export function employeeOwnMemoryCondition(employeeId: string) {
  return and(
    eq(wikiPages.agent_employee_id, employeeId),
    eq(wikiPages.scope, 'user'),
    isNull(wikiPages.user_id),
    or(isNull(wikiPages.created_via), eq(wikiPages.created_via, 'hermes_memory_sync')),
  );
}

/**
 * Employee MCP wiki visibility: pages visible to the employee's shadow user via
 * `visibleWikiPageCondition`, plus the employee's own `memory_write` rows.
 */
export function employeeMcpWikiVisibilityCondition(
  employeeId: string,
  employeeUserId: string,
  orgId: string,
) {
  return or(
    visibleWikiPageCondition(employeeUserId, orgId),
    employeeOwnMemoryCondition(employeeId),
  );
}
