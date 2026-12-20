/**
 * W2-AI-001: a guest never writes org-wide (team) memory.
 *
 * Org memory is the org-scope wiki (pages every member reads, including
 * decisions) and org-scope `agent_memory`. Guests may still write their own
 * (user) and space-scoped pages. Every org-memory writer a guest can reach
 * (REST wiki and decisions, human MCP memory_write / wiki_upsert, approved
 * Defty wiki_write / note_to_wiki) calls one of these helpers.
 */
import { sql, type SQL, type SQLWrapper } from 'drizzle-orm';
import { canWriteMemoryScope as canWriteSharedMemoryScope } from '@deft/shared';
import { fullWorkspaceViewSql, isGuestRole } from './people-visibility-sql.js';
import { peopleViewer } from './people-visibility.js';

export const GUEST_ORG_MEMORY_CODE = 'GUEST_ORG_MEMORY_WRITE';
export const GUEST_ORG_MEMORY_ERROR = 'Guests cannot write team-wide (org) memory or wiki pages.';

/**
 * True when `role` gets the limited view: a guest, or any role that is not
 * owner, admin or member (fail closed). One rule for the whole API, kept in
 * people-visibility-sql.ts. Use the caller's live org_members role.
 */
export { isGuestRole } from './people-visibility-sql.js';

/**
 * True when a caller with `role` may create, edit, delete or reverse memory in
 * `scope`. The web app hides the write actions with @deft/shared's
 * canWriteMemoryScope; the API enforces this stricter form, which also refuses
 * org writes to a missing or unknown role (fail closed).
 */
export function canWriteMemoryScope(role: string | null | undefined, scope: string | null | undefined): boolean {
  return canWriteSharedMemoryScope(role, scope) && !(scope === 'org' && isGuestRole(role));
}

/**
 * True when `userId` gets the limited view in `orgId`, read from their active
 * org_members row: a guest, an unknown role, or a person with no active
 * membership (fail closed). An agent with no membership row keeps the full
 * view (peopleViewer). For executors that only hold a user id.
 */
export async function isGuestMember(orgId: string, userId: string): Promise<boolean> {
  return (await peopleViewer(orgId, userId)).guest;
}

/**
 * True when `userId` may read the workspace's legacy org-scope agent_memory:
 * owners, admins, members and agents. A guest (or unknown role) reads none of
 * it; their own user and conversation memories are unaffected.
 */
export function orgAgentMemoryReadableSql(userId: string | SQLWrapper, orgId: string): SQL {
  return sql`(${fullWorkspaceViewSql(userId, sql`${orgId}`)})`;
}
