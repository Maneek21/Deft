/**
 * Raises a pending approval's Needs-you items as soon as the approval is saved.
 *
 * Without this, many approvals got their items only at a reviewer's next
 * Inbox read (the back-fill, lib/attention.ts), and the event that tells open
 * screens went out then. Screens now read on a slow clock and on events, so
 * the items are raised here: the same items, for the same reviewers, as the
 * back-fill would make, and like it with no push.
 *
 * Call it after the approval is committed. It is best effort: a failure never
 * reaches the write it follows, and the back-fill still raises the items.
 */
import { and, eq } from 'drizzle-orm';
import { agentActions } from '@deft/db/schema';
import { db } from './db.js';

export async function raiseApprovalAttention(orgId: string, actionId: string | null | undefined, saved: 'new' | 'existing' = 'new'): Promise<void> {
  if (!actionId) return;
  try {
    const [action] = await db.select().from(agentActions)
      .where(and(eq(agentActions.id, actionId), eq(agentActions.org_id, orgId)))
      .limit(1);
    // Nothing is raised for an action no longer pending, or of the auto tier.
    if (!action) return;
    // Loaded on use, as other callers do: the modules that save approvals stay light to import.
    const attention = await import('./attention.js');
    if (saved === 'existing') await attention.refreshApprovalItems(action);
    else await attention.syncApprovalToAttention(action, { deliver: false });
  } catch {
    console.warn('[inbox-refresh] a pending approval was not added to Needs you yet');
  }
}
