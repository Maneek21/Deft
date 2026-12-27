import { and, inArray, isNotNull, isNull, ne, sql } from 'drizzle-orm';
import { users, webSessions } from '@deft/db/schema';
import { db } from './db.js';
import { DEFTY_EMAIL } from './defty-identity.js';

/**
 * Only a person's account signs in or takes a password. Agent and system
 * accounts (Defty, agent employees) never get a session from a login or a
 * refresh, a recovery link, or a password from a reset link or an invite; each
 * of those answers as it would for an unknown account.
 */
export function canSignIn(kind: string | null | undefined): boolean {
  return kind === 'human';
}

/**
 * Invited and not accepted yet. No recovery link is made or used for them: its
 * password would use the invitation up and leave them unable to sign in, since
 * only accepting the invitation confirms their address.
 */
export function awaitsInvitation(account: { password_hash: string | null; email_verified: boolean }): boolean {
  return !account.password_hash && !account.email_verified;
}

/** Defty's email, in any letter case, can't be used to sign up or be invited. */
export function isReservedAccountEmail(email: string): boolean {
  return email.trim().toLowerCase() === DEFTY_EMAIL.toLowerCase();
}

/**
 * The account an email belongs to, whatever its letter case. The address as
 * typed wins. Otherwise it is the one account whose address differs only in
 * case; with two of those the answer is nobody, never a guess, and `ambiguous`
 * says so to a caller that would otherwise make an account.
 */
export async function findAccountByEmail(executor: Pick<typeof db, 'select'>, email: string) {
  const [first, second] = await executor.select().from(users)
    .where(sql`lower(${users.email}) = lower(${email})`)
    .orderBy(sql`${users.email} = ${email} DESC`)
    .limit(2);
  const account = first && (first.email === email || !second) ? first : null;
  return { account, ambiguous: !!first && !account };
}

/**
 * At startup: end any web session an agent or system account still holds and
 * clear any password one was given before agent accounts were closed to
 * sign-in. Idempotent; a second run changes nothing.
 */
export async function closeAgentAccountSignIn(): Promise<{ sessions: number; passwords: number }> {
  const agentAccounts = db.select({ id: users.id }).from(users).where(ne(users.kind, 'human'));
  const sessions = await db.update(webSessions).set({ revoked_at: new Date() })
    .where(and(isNull(webSessions.revoked_at), inArray(webSessions.user_id, agentAccounts)))
    .returning({ id: webSessions.id });
  const passwords = await db.update(users).set({ password_hash: null })
    .where(and(ne(users.kind, 'human'), isNotNull(users.password_hash)))
    .returning({ id: users.id });
  return { sessions: sessions.length, passwords: passwords.length };
}
