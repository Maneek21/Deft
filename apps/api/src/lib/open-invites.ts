import { and, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import jwt from 'jsonwebtoken';
import { invites } from '@deft/db/schema';
import type { db } from './db.js';

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Account = { id: string; email: string | null };

/**
 * The invitations of this workspace to an account's address that nobody has accepted, expired ones too, newest first.
 * An address in other capital letters is the same one, unless the invitation's link names another account.
 */
function openInvites(tx: Pick<Tx, 'select'>, orgId: string, account: Account) {
  return tx.select({ id: invites.id, token: invites.token }).from(invites)
    .where(and(eq(invites.org_id, orgId), isNull(invites.accepted_at), sql`lower(${invites.email}) = lower(${account.email})`))
    .orderBy(desc(invites.created_at), desc(invites.id));
}
function isFor(account: Account, invite: { token: string }): boolean {
  const claims = jwt.decode(invite.token);
  return !claims || typeof claims === 'string' || !claims.user_id || claims.user_id === account.id;
}

/** The newest open invitation of an account, for whoever may invite people. */
export async function newestOpenInvite(tx: Pick<Tx, 'select'>, orgId: string, account: Account): Promise<{ id: string } | null> {
  return (await openInvites(tx, orgId, account)).find((invite) => isFor(account, invite)) ?? null;
}

/**
 * Someone is in: every open invitation to their address in this workspace is closed, so its link stops working and
 * People no longer says they are awaited. Call it in the transaction that lets them in, after the account and the
 * membership (lib/membership-guard.ts's order). `skipLocked` for a caller that holds a session, which others lock last:
 * an invitation somebody is changing is then left for the next time.
 */
export async function closeOpenInvites(tx: Tx, orgId: string, account: Account, { skipLocked = false } = {}): Promise<void> {
  const open = (await openInvites(tx, orgId, account).for('update', skipLocked ? { skipLocked: true } : {})).filter((invite) => isFor(account, invite));
  if (open.length === 0) return;
  await tx.update(invites).set({ accepted_by: account.id, accepted_at: new Date() })
    .where(and(eq(invites.org_id, orgId), inArray(invites.id, open.map((invite) => invite.id)), isNull(invites.accepted_at)));
}
