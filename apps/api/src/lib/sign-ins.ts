import { createHash } from 'node:crypto';
import { and, desc, eq, gt, inArray, isNull, ne } from 'drizzle-orm';
import { orgMembers, orgs, users, webPushSubscriptions, webSessions } from '@deft/db/schema';
import { db } from './db.js';
import { logAuditEvent } from './audit.js';
import { activeOrgMembershipWhere } from './org-membership.js';
import { emitWebSessionRevocations } from './web-sessions.js';

/**
 * Where a person is signed in. A sign-in belongs to the account, so these
 * read and end the sign-ins of that one person in every workspace they are in.
 */
type Caller = { id: string; org_id: string; sid: string };
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** The id the browser is given. The session's own id is never sent, and cannot be worked out from this one. */
const publicId = (sid: string) => createHash('sha256').update(`deft-sign-in:${sid}`).digest('hex');

const live = (userId: string) => and(
  eq(webSessions.user_id, userId), isNull(webSessions.revoked_at), gt(webSessions.expires_at, new Date()),
);

/** One whose membership has ended opens nothing, and its workspace is not named any more. */
const inTheWorkspace = activeOrgMembershipWhere(webSessions.org_id, webSessions.user_id);

export async function listSignIns(caller: Caller) {
  const rows = await db.select({
    sid: webSessions.id, org_id: webSessions.org_id, workspace: orgs.name,
    created_at: webSessions.created_at, expires_at: webSessions.expires_at,
  }).from(webSessions)
    .innerJoin(orgs, eq(orgs.id, webSessions.org_id))
    .innerJoin(orgMembers, inTheWorkspace)
    .where(live(caller.id))
    .orderBy(desc(webSessions.created_at), desc(webSessions.id));
  const now = Date.now();
  return rows.map((row) => ({
    id: publicId(row.sid),
    signed_in_at: row.created_at.toISOString(),
    /** How long it still lasts, not until when: the clock of the person's device may be wrong. */
    expires_in_ms: Math.max(0, row.expires_at.getTime() - now),
    current: row.sid === caller.sid,
    /** Named only when it is another workspace than the one being used. */
    workspace: row.org_id === caller.org_id ? null : row.workspace,
  }));
}

/**
 * Holds the account's row, as signing in and a new password do, so two
 * browsers ending each other take turns. False: the caller's own sign-in was
 * ended meanwhile.
 */
async function lockAsCaller(tx: Tx, caller: Caller): Promise<boolean> {
  await tx.select({ id: users.id }).from(users).where(eq(users.id, caller.id)).for('no key update');
  const [own] = await tx.select({ id: webSessions.id }).from(webSessions).where(and(eq(webSessions.id, caller.sid), live(caller.id))).limit(1);
  return Boolean(own);
}

/** One entry in each workspace that lost sign-ins: how many, and nothing about where they were. */
async function writeAudit(tx: Tx, caller: Caller, orgIds: string[], everywhereElse: boolean) {
  for (const orgId of new Set(orgIds)) {
    await logAuditEvent({
      orgId, actorType: 'user', actorId: caller.id, action: 'sign_ins.ended', entityType: 'user', entityId: caller.id,
      metadata: { count: orgIds.filter((id) => id === orgId).length, everywhere_else: everywhereElse },
    }, tx);
  }
}

export async function endSignIn(caller: Caller, id: string): Promise<'ended' | 'current' | 'not_found' | 'signed_out'> {
  const result = await db.transaction(async (tx) => {
    if (!await lockAsCaller(tx, caller)) return 'signed_out';
    const own = await tx.select({ sid: webSessions.id }).from(webSessions).innerJoin(orgMembers, inTheWorkspace).where(live(caller.id));
    const chosen = own.find((row) => publicId(row.sid) === id);
    if (!chosen) return 'not_found';
    if (chosen.sid === caller.sid) return 'current';
    const ended = await tx.update(webSessions).set({ revoked_at: new Date() })
      .where(and(eq(webSessions.id, chosen.sid), live(caller.id))).returning({ org_id: webSessions.org_id });
    if (!ended.length) return 'not_found';
    await writeAudit(tx, caller, ended.map((row) => row.org_id), false);
    return { sid: chosen.sid };
  });
  if (typeof result === 'string') return result;
  emitWebSessionRevocations([result.sid]);
  return 'ended';
}

/**
 * Ends every sign-in but the caller's. A notification subscription does not
 * say which sign-in made it, but all except this browser's belong elsewhere:
 * those go too. `thisBrowserPush` is the hash of this browser's own, null when
 * it has none, undefined when it could not tell (then all stay). Sign-ins to a
 * workspace the person is no longer active in end as well, but the list never
 * showed them: they are not counted, and that workspace gets no audit entry.
 */
export async function endOtherSignIns(caller: Caller, thisBrowserPush: string | null | undefined): Promise<{ ended: number } | 'signed_out'> {
  const ended = await db.transaction(async (tx) => {
    if (!await lockAsCaller(tx, caller)) return null;
    const memberships = await tx.select({ org_id: orgMembers.org_id, is_active: orgMembers.is_active }).from(orgMembers).where(eq(orgMembers.user_id, caller.id));
    const active = new Set(memberships.filter((row) => row.is_active).map((row) => row.org_id));
    const rows = await tx.update(webSessions).set({ revoked_at: new Date() })
      .where(and(live(caller.id), ne(webSessions.id, caller.sid)))
      .returning({ sid: webSessions.id, org_id: webSessions.org_id });
    if (thisBrowserPush !== undefined) {
      await tx.delete(webPushSubscriptions).where(and(
        inArray(webPushSubscriptions.org_id, memberships.map((row) => row.org_id)),
        eq(webPushSubscriptions.user_id, caller.id),
        thisBrowserPush === null ? undefined : ne(webPushSubscriptions.endpoint_hash, thisBrowserPush),
      ));
    }
    const shown = rows.map((row) => row.org_id).filter((orgId) => active.has(orgId));
    await writeAudit(tx, caller, shown, true);
    return { sids: rows.map((row) => row.sid), count: shown.length };
  });
  if (!ended) return 'signed_out';
  emitWebSessionRevocations(ended.sids);
  return { ended: ended.count };
}
