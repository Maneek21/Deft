/**
 * What a hosted workspace keeps about its emails to a person, and the one-time
 * links they carry (docs of the requests: lib/hosted-mail.ts).
 *
 * CONFIRMED ADDRESS. `user_mail.confirmed_email` is set by one thing only: the
 * link of a confirmation email (`confirmAddress`). It counts only while it is
 * the account's address. No route changes an address, so whoever does it
 * writes to the database: `clearOldAddress` then takes the confirmation and
 * the links sent to the old address away: when the person's settings are read
 * and no longer match, when a link is made, and with every pass of the
 * `missed-mail` job.
 * `users.email_verified` is not this: any accepted invitation sets that one,
 * from a copied link too.
 *
 * LINKS. A link is a signed token naming a `user_mail_links` row, which says
 * what it may do and whether it was used. The token goes to the hosting
 * service and nowhere else: it is not stored, logged or shown to anybody.
 *
 * Lock order: account, membership, then these rows (lib/membership-guard.ts).
 */
import { randomUUID } from 'node:crypto';
import { and, eq, gt, isNull, lt, sql } from 'drizzle-orm';
import jwt from 'jsonwebtoken';
import { z } from 'zod';
import { userMail, userMailLinks } from '@deft/db/account-mail';
import { orgMembers, users } from '@deft/db/schema';
import { canSignIn } from './account-sign-in.js';
import { db } from './db.js';
import { env } from './env.js';
import { askForPersonMail, neverSent, type MailAnswer } from './hosted-mail.js';
import { isPausedStart } from './paused-start.js';

export type MailTx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type LinkKind = 'confirm' | 'password_reset';

const HOUR_MS = 60 * 60 * 1000;
/** How long each link lasts. */
export const LINK_LASTS_MS: Record<LinkKind, number> = { confirm: 24 * HOUR_MS, password_reset: HOUR_MS };
/** Emails of one kind to one person in an hour. */
export const LINKS_PER_HOUR = 3;
/** Rows are kept this long: past every link's end and the hourly limit. */
const LINK_KEPT_MS = 48 * HOUR_MS;

const PURPOSES = { confirm: 'mail-confirm', password_reset: 'mail-password-reset' } as const;

/** Whether the account's own address is confirmed. For a query on `users` joined to `user_mail`. */
export const addressConfirmedSql = sql<boolean>`COALESCE(${userMail.confirmed_email} = ${users.email}, false)`;

/** Take away what was confirmed or sent for an address that is no longer the account's: one person's, or everybody's. */
export async function clearOldAddress(userId?: string, executor: Pick<typeof db, 'execute'> = db): Promise<void> {
  const whose = userId === undefined ? sql`` : sql` AND u.id = ${userId}`;
  await executor.execute(sql`UPDATE user_mail m SET confirmed_email = NULL, confirmed_at = NULL, updated_at = now()
    FROM users u WHERE u.id = m.user_id AND m.confirmed_email IS NOT NULL AND m.confirmed_email IS DISTINCT FROM u.email${whose}`);
  await executor.execute(sql`DELETE FROM user_mail_links l USING users u WHERE u.id = l.user_id AND l.email IS DISTINCT FROM u.email${whose}`);
}

/** What the signed-in person's own screens show. */
export async function ownMailSettings(userId: string): Promise<{ confirmed: boolean; missed_messages: boolean }> {
  const [row] = await db.select({ confirmed: addressConfirmedSql, address: userMail.confirmed_email, off: userMail.missed_off_at }).from(users)
    .leftJoin(userMail, eq(userMail.user_id, users.id)).where(eq(users.id, userId)).limit(1);
  // A paused install only reads.
  if (row?.address && !row.confirmed && !isPausedStart()) await clearOldAddress(userId);
  return { confirmed: row?.confirmed ?? false, missed_messages: !row?.off };
}

async function activeRole(tx: MailTx, orgId: string, userId: string): Promise<string | null> {
  const [membership] = await tx.select({ role: orgMembers.role }).from(orgMembers)
    .where(and(eq(orgMembers.org_id, orgId), eq(orgMembers.user_id, userId), eq(orgMembers.is_active, true))).for('share');
  return membership?.role ?? null;
}

async function isConfirmed(tx: MailTx, userId: string, email: string): Promise<boolean> {
  const [row] = await tx.select({ email: userMail.confirmed_email }).from(userMail).where(eq(userMail.user_id, userId)).limit(1);
  return row?.email === email;
}

export type MadeLink = { id: string; personId: string; to: string; token: string; expiresAt: Date };
export type NoLink = 'not_allowed' | 'already_confirmed' | 'limited';

/**
 * Make a link for a person's own address, if they may have one now: an active
 * person (never an agent), at most LINKS_PER_HOUR of a kind; for a password
 * reset, one who has a password and a confirmed address. `also` runs in the
 * same transaction.
 */
export async function makeMailLink(
  kind: LinkKind, person: { userId: string; orgId: string }, also?: (tx: MailTx) => Promise<void>,
): Promise<MadeLink | NoLink> {
  return db.transaction(async (tx) => {
    const [account] = await tx.select().from(users).where(eq(users.id, person.userId)).for('update');
    if (!account?.email || !canSignIn(account.kind)) return 'not_allowed';
    const role = await activeRole(tx, person.orgId, account.id);
    if (!role) return 'not_allowed';
    await clearOldAddress(account.id, tx);
    const confirmed = await isConfirmed(tx, account.id, account.email);
    if (kind === 'confirm' && confirmed) return 'already_confirmed';
    if (kind === 'password_reset' && !(confirmed && account.password_hash)) return 'not_allowed';

    const now = Date.now();
    const own = and(eq(userMailLinks.user_id, account.id), eq(userMailLinks.kind, kind));
    await tx.delete(userMailLinks).where(and(own, lt(userMailLinks.created_at, new Date(now - LINK_KEPT_MS))));
    const recent = await tx.select({ id: userMailLinks.id }).from(userMailLinks)
      .where(and(own, gt(userMailLinks.created_at, new Date(now - HOUR_MS)))).limit(LINKS_PER_HOUR);
    if (recent.length >= LINKS_PER_HOUR) return 'limited';

    const id = randomUUID();
    // Whole seconds, as the token has them.
    const exp = Math.floor((now + LINK_LASTS_MS[kind]) / 1000);
    const expiresAt = new Date(exp * 1000);
    await tx.insert(userMailLinks).values({
      id, org_id: person.orgId, user_id: account.id, kind, email: account.email, password_version: account.password_version, role, expires_at: expiresAt,
      created_at: new Date(now),
    });
    await also?.(tx);
    const token = jwt.sign({ purpose: PURPOSES[kind], link: id, id: account.id, org_id: person.orgId, exp }, env.JWT_SECRET, { algorithm: 'HS256' });
    return { id, personId: account.id, to: account.email, token, expiresAt };
  });
}

/** Ask the hosting service for the email of a link just made. A link that was never sent is taken away, so it does not count towards LINKS_PER_HOUR. */
export async function sendMailLink(kind: LinkKind, link: MadeLink): Promise<MailAnswer> {
  const answer = await askForPersonMail({
    kind, requestId: link.id, personId: link.personId, to: link.to, token: link.token, expiresAt: link.expiresAt,
    linkStands: async () => {
      const [row] = await db.select({ id: userMailLinks.id }).from(userMailLinks)
        .innerJoin(users, and(eq(users.id, userMailLinks.user_id), eq(users.email, userMailLinks.email)))
        .innerJoin(orgMembers, and(eq(orgMembers.org_id, userMailLinks.org_id), eq(orgMembers.user_id, users.id), eq(orgMembers.is_active, true)))
        .where(and(eq(userMailLinks.id, link.id), isNull(userMailLinks.used_at))).limit(1);
      return Boolean(row);
    },
  });
  if (neverSent(answer)) await db.delete(userMailLinks).where(and(eq(userMailLinks.id, link.id), eq(userMailLinks.user_id, link.personId), isNull(userMailLinks.used_at)));
  return answer;
}

const claimsSchema = z.object({ purpose: z.string(), link: z.string().min(1), id: z.string().min(1), org_id: z.string().min(1) });
export type LinkClaims = z.infer<typeof claimsSchema>;

/** The claims of a link of this kind, or null when it is anything else, altered or past its time. */
export function readMailLink(kind: LinkKind, token: string): LinkClaims | null {
  try {
    const claims = claimsSchema.parse(jwt.verify(token, env.JWT_SECRET, { algorithms: ['HS256'] }));
    return claims.purpose === PURPOSES[kind] ? claims : null;
  } catch {
    return null;
  }
}

/**
 * Use a link up: once, before its end, and only while everything it was made
 * for still holds: the person is active in that workspace and their address is
 * the one it was sent to; for a password reset, also with the same password,
 * role and active state (`password_version` moves on with each of them) and a
 * confirmed address. The caller holds the account row's lock and passes the
 * account as read under it. False changes nothing.
 */
export async function spendMailLink(tx: MailTx, kind: LinkKind, claims: LinkClaims, account: typeof users.$inferSelect): Promise<boolean> {
  if (account.id !== claims.id || !account.email || !canSignIn(account.kind)) return false;
  const role = await activeRole(tx, claims.org_id, account.id);
  if (!role) return false;
  const [link] = await tx.select().from(userMailLinks).where(and(
    eq(userMailLinks.id, claims.link), eq(userMailLinks.org_id, claims.org_id), eq(userMailLinks.user_id, account.id), eq(userMailLinks.kind, kind),
  )).for('update');
  if (!link || link.used_at || link.expires_at.getTime() <= Date.now() || link.email !== account.email) return false;
  if (kind === 'password_reset' && (link.password_version !== account.password_version || link.role !== role || !account.password_hash
    || !await isConfirmed(tx, account.id, account.email))) return false;
  await tx.update(userMailLinks).set({ used_at: new Date() }).where(eq(userMailLinks.id, link.id));
  return true;
}

/** The link of a confirmation email was opened and its button pressed. The only thing that confirms an address. */
export async function confirmAddress(token: string): Promise<boolean> {
  const claims = readMailLink('confirm', token);
  if (!claims) return false;
  return db.transaction(async (tx) => {
    const [account] = await tx.select().from(users).where(eq(users.id, claims.id)).for('update');
    if (!account || !await spendMailLink(tx, 'confirm', claims, account)) return false;
    const mark = { confirmed_email: account.email, confirmed_at: new Date() };
    await tx.insert(userMail).values({ user_id: account.id, ...mark }).onConflictDoUpdate({ target: userMail.user_id, set: { ...mark, updated_at: new Date() } });
    return true;
  });
}
