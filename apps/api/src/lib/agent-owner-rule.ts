import { and, eq, ne, sql, type SQLWrapper } from 'drizzle-orm';
import { orgMembers } from '@deft/db/schema';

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
