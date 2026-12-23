/**
 * Password reset by email. Hosted workspaces only.
 *
 * Anybody can ask, so the answer never says anything about the address: it is
 * given before any work starts. The email goes only to an active person who
 * has a password and a confirmed address (lib/account-mail.ts).
 *
 * This link is not a recovery link. A recovery link counts because of whoever
 * made it, which is asked again when it is used (lib/membership-guard.ts
 * linkMakerStillCounts). This one counts because only the person's own
 * confirmed address received it, so it has a purpose of its own and rules of
 * its own (spendMailLink): 60 minutes, once, and ended by any change of the
 * password, the address, the role or the active state. What follows is the
 * same: every session ends, and two-step verification stays as it is and is
 * asked for at the next sign-in.
 */
import { and, eq } from 'drizzle-orm';
import { auditLog, type notifications, orgMembers } from '@deft/db/schema';
import { findAccountByEmail } from './account-sign-in.js';
import { makeMailLink, readMailLink, sendMailLink, spendMailLink, type LinkClaims } from './account-mail.js';
import { syncNotificationToAttention } from './attention.js';
import { db } from './db.js';
import { createNotificationIfAllowed } from './notification-policy.js';
import { changeWebPassword, WebCredentialsChangedError } from './web-sessions.js';

const HOUR_MS = 60 * 60 * 1000;
const PER_CALLER = 10;
const CALLERS_KEPT = 10_000;

/** When each caller asked, in the last hour. In memory, like the other limits of a caller's address. */
const askedBy = new Map<string, number[]>();

function callerMayAsk(caller: string, now = Date.now()): boolean {
  if (askedBy.size >= CALLERS_KEPT) {
    for (const [key, times] of askedBy) if (times.at(-1)! <= now - HOUR_MS) askedBy.delete(key);
  }
  const recent = (askedBy.get(caller) ?? []).filter((at) => at > now - HOUR_MS);
  if (recent.length >= PER_CALLER || (recent.length === 0 && askedBy.size >= CALLERS_KEPT)) return false;
  askedBy.set(caller, [...recent, now]);
  return true;
}

export function forgetPasswordResetCallersForTest(): void {
  askedBy.clear();
}

const working = new Set<Promise<void>>();
/** Test seam: the work of every request so far is over. */
export async function passwordResetWorkSettled(): Promise<void> {
  while (working.size > 0) await Promise.all(working);
}

/** Somebody asked for a reset of this address. Returns at once; the work follows once the answer is out. */
export function requestPasswordReset(email: string, caller: string): void {
  if (!callerMayAsk(caller)) return;
  const work = new Promise<void>((done) => { setImmediate(done); })
    .then(() => emailPasswordReset(email))
    // The error may hold the address: only that it failed is said.
    .catch(() => { console.error('[password-reset] a request could not be handled'); })
    .finally(() => { working.delete(work); });
  working.add(work);
}

async function emailPasswordReset(email: string): Promise<void> {
  const { account } = await findAccountByEmail(db, email);
  if (!account) return;
  // The workspace a sign-in would open (routes/auth.ts); a hosted workspace has only the one.
  const [membership] = await db.select({ org_id: orgMembers.org_id }).from(orgMembers)
    .where(and(eq(orgMembers.user_id, account.id), eq(orgMembers.is_active, true))).limit(1);
  if (!membership) return;
  const orgId = membership.org_id;
  const link = await makeMailLink('password_reset', { userId: account.id, orgId }, async (tx) => {
    await tx.insert(auditLog).values({
      org_id: orgId, actor_type: 'system', actor_id: 'password-reset', action: 'password_reset.requested', entity_type: 'user', entity_id: account.id,
    });
  });
  if (typeof link !== 'string') await sendMailLink('password_reset', link);
}

/** The claims when the token is this kind of link; null for a recovery link or anything else. */
export function readPasswordResetLink(token: string): LinkClaims | null {
  return readMailLink('password_reset', token);
}

/** Set the new password with an emailed link. Throws, changing nothing, when the link does not count. */
export async function resetPasswordByLink(claims: LinkClaims, passwordHash: string): Promise<void> {
  const notices: Array<typeof notifications.$inferSelect> = [];
  await changeWebPassword(claims.id, passwordHash, {
    mailLink: async (tx, account) => {
      if (!await spendMailLink(tx, 'password_reset', claims, account)) throw new WebCredentialsChangedError('Reset link is not valid');
      await tx.insert(auditLog).values({
        org_id: claims.org_id, actor_type: 'user', actor_id: account.id, action: 'password_reset.used', entity_type: 'user', entity_id: account.id,
      });
      const notice = await createNotificationIfAllowed({
        org_id: claims.org_id, user_id: account.id, type: 'system',
        title: 'Your password was reset',
        body: 'Your password was reset with a link sent to your email, and every session was signed out. If this was not you, tell an owner or admin.',
        link: '/settings/profile',
        metadata: { kind: 'password_reset_by_email' },
      }, { bypassUserPreferences: true }, tx);
      if (notice) notices.push(notice);
    },
  });
  for (const notice of notices) await syncNotificationToAttention(notice).catch(() => console.warn('[password-reset] notice attention copy failed'));
}
