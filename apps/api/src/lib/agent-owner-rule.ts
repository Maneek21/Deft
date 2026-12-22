import { and, eq, ne, sql, type SQLWrapper } from 'drizzle-orm';
import { agentEmployees, orgMembers } from '@deft/db/schema';
import type { db } from './db.js';

/** A guest may use an agent shared with them, but cannot own one. */
export function eligibleAgentOwner(orgId: string | SQLWrapper) {
  return and(eq(orgMembers.org_id, orgId), eq(orgMembers.is_active, true), ne(orgMembers.role, 'guest'));
}

/** The creator grants no special access after leaving, even after a return. */
export function currentAgentOwnerSql(agent: { orgId: string | SQLWrapper; ownerId: SQLWrapper; overrides: SQLWrapper }) {
  return sql<string | null>`(select ${orgMembers.user_id} from ${orgMembers}
    where ${orgMembers.user_id} = ${agent.ownerId} and ${eligibleAgentOwner(agent.orgId)}
      and (${agent.overrides} ->> 'owner_left') is distinct from 'true')`;
}

export function ownerLeftMarker(overrides: unknown): boolean {
  return !!overrides && typeof overrides === 'object' && 'owner_left' in overrides && String(overrides.owner_left) === 'true';
}

/** For queries on agent_employees without a SQL alias. */
export function currentEmployeeOwnerSql(orgId: string | SQLWrapper) {
  return currentAgentOwnerSql({ orgId, ownerId: agentEmployees.created_by, overrides: agentEmployees.heartbeat_overrides });
}

type OwnerFields = { created_by?: unknown; heartbeat_overrides?: unknown };

function ownerCandidate(employee: OwnerFields): string | null {
  return ownerLeftMarker(employee.heartbeat_overrides) || typeof employee.created_by !== 'string'
    ? null : employee.created_by.trim() || null;
}

/** For a loaded row, ownerLeft includes the membership check from agentOwnerLeftSql.
 * Also honor the marker on rows returned directly by a settings write. */
export function currentAgentOwnerId(employee: OwnerFields, ownerLeft: boolean) {
  return ownerLeft ? null : ownerCandidate(employee);
}

// A takeover or departure may have changed the owner since dispatch loaded
// this employee. Check the current row and membership together.
export async function actorIsCurrentAgentOwner(
  reader: Pick<typeof db, 'select'>, orgId: string,
  employee: OwnerFields & { id: string }, actorId: string,
): Promise<boolean> {
  if (ownerCandidate(employee) !== actorId) return false;
  const [owner] = await reader.select({ ownedId: agentEmployees.id }).from(agentEmployees)
    .where(and(
      eq(agentEmployees.org_id, orgId), eq(agentEmployees.id, employee.id), eq(agentEmployees.is_deleted, false),
      sql`${currentEmployeeOwnerSql(orgId)} = ${actorId}`,
    )).limit(1);
  return Boolean(owner);
}
