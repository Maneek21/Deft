/**
 * W2-AI-001: a guest never writes org-wide (team) memory.
 *
 * Org memory is the org-scope wiki (pages every member reads, including
 * decisions) and org-scope `agent_memory`. Guests may still write their own
 * (user) and space-scoped pages. Every org-memory writer a guest can reach
 * (REST wiki and decisions, human MCP memory_write / wiki_upsert, approved
 * Defty wiki_write / note_to_wiki) calls one of these helpers.
 */
import { and, eq } from 'drizzle-orm';
import { orgMembers } from '@deft/db/schema';
import { db } from './db.js';

export const GUEST_ORG_MEMORY_CODE = 'GUEST_ORG_MEMORY_WRITE';
export const GUEST_ORG_MEMORY_ERROR = 'Guests cannot write team-wide (org) memory or wiki pages.';

/** True when `role` is a guest's. Use the caller's live role where the request already carries it. */
export function isGuestRole(role: string | null | undefined): boolean {
  return role === 'guest';
}

/**
 * Who may write which memory scope lives in @deft/shared, so the web app hides
 * the write actions with the very rule these routes enforce.
 */
export { canWriteMemoryScope } from '@deft/shared';

/**
 * True when `userId` holds a guest membership in `orgId`. For executors that
 * only hold a user id; membership itself is enforced on their own paths.
 */
export async function isGuestMember(orgId: string, userId: string): Promise<boolean> {
  const [membership] = await db
    .select({ role: orgMembers.role })
    .from(orgMembers)
    .where(and(eq(orgMembers.org_id, orgId), eq(orgMembers.user_id, userId)))
    .limit(1);
  return membership?.role === 'guest';
}
