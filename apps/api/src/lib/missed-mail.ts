/**
 * One late email about unread direct messages and mentions. Hosted workspaces
 * only, for a person (never an agent) with a confirmed address who has not
 * switched it off.
 *
 * WHEN. Something unread is older than four hours and the person has not used
 * Deft since it arrived. Then none until they have been back, and never two
 * within 24 hours. Do Not Disturb and quiet hours only delay it.
 *
 * WHAT. Two numbers, counted as it is sent, under a lock on the person's row:
 * the unread direct messages and the unread mentions elsewhere that arrived
 * since they were last here and that they can still see. No names, no text.
 *
 * ONCE. `missed_asked_at` is written before the hosting service is asked, so a
 * stop at any point never leads to a second email. Until the service has
 * answered, the same request is asked again: its token, and so its
 * `request_id`, is made from that time, and the service sends one email for
 * one id (lib/hosted-mail.ts).
 *
 * "Used Deft" is `last_used_at`, which the web app reports while somebody is
 * at it (POST /api/auth/email/used). `users.last_seen_at` is not enough: it
 * moves when a tab left open reconnects. It counts only until the first report.
 */
import { createHash } from 'node:crypto';
import { and, eq, inArray, sql } from 'drizzle-orm';
import jwt from 'jsonwebtoken';
import { z } from 'zod';
import { userMail } from '@deft/db/account-mail';
import { messages, notifications, orgMembers, spaceMembers, spaces, users } from '@deft/db/schema';
import { addressConfirmedSql, clearOldAddress, type MailTx } from './account-mail.js';
import { db } from './db.js';
import { isDoNotDisturb } from './do-not-disturb.js';
import { env } from './env.js';
import { askForPersonMail, mailTarget } from './hosted-mail.js';
import { isConversationMessageSql } from './thread-turns.js';
import { asStoredNotificationType } from './notification-types.js';
import { nativeNotificationAccessSql } from './native-mention-visibility.js';
import { isQuietNow } from './web-push.js';

export const MISSED_MAIL_JOB = 'missed-mail';
export const MISSED_MAIL_CRON_KEY = 'cron:missed-mail';
export const MISSED_MAIL_EVERY_MS = 5 * 60_000;

const PURPOSE = 'mail-missed-off';
const LINK_LASTS_S = 30 * 24 * 60 * 60;

/** Whether there is anybody to send for: never on a self-hosted Deft. */
export function missedMailDue(): boolean {
  return mailTarget() !== null;
}

const lastUsed = sql`COALESCE(${userMail.last_used_at}, ${users.last_seen_at}, 'epoch'::timestamp)`;
/** A first or new case, or one the hosting service has not answered. Two minutes: another pass may still be asking. */
const mayBeAsked = sql`(
  ${userMail.missed_asked_at} IS NULL
  OR (${userMail.missed_asked_at} < now() - interval '24 hours' AND ${lastUsed} > ${userMail.missed_asked_at})
  OR (${userMail.missed_answered_at} IS NULL AND ${lastUsed} <= ${userMail.missed_asked_at}
    AND ${userMail.missed_asked_at} BETWEEN now() - interval '24 hours' AND now() - interval '2 minutes'))`;
const eligible = and(
  eq(users.kind, 'human'), eq(orgMembers.is_active, true), addressConfirmedSql, sql`${userMail.missed_off_at} IS NULL`,
  sql`${lastUsed} < now() - interval '4 hours'`, mayBeAsked,
);

type Person = { userId: string; orgId: string };

function readPerson(reader: Pick<MailTx, 'select'>, where: ReturnType<typeof and>) {
  return reader.select({
    userId: users.id, orgId: orgMembers.org_id, email: users.email, timezone: users.timezone, preferences: users.notification_preferences,
    status_text: users.status_text, status_expires_at: users.status_expires_at, asked_at: userMail.missed_asked_at, answered_at: userMail.missed_answered_at,
    retry: sql<boolean>`COALESCE(${userMail.missed_answered_at} IS NULL AND ${lastUsed} <= ${userMail.missed_asked_at}, false)`,
  }).from(userMail)
    .innerJoin(users, eq(users.id, userMail.user_id))
    .innerJoin(orgMembers, eq(orgMembers.user_id, users.id))
    .where(where);
}

/** What waits for the person, unread and still theirs to see, that arrived since they were last here. */
async function countMissed(tx: MailTx, { userId, orgId }: Person) {
  const since = sql`(SELECT ${lastUsed} FROM ${users} LEFT JOIN ${userMail} ON ${userMail.user_id} = ${users.id} WHERE ${users.id} = ${userId})`;
  const late = (at: typeof messages.created_at | typeof notifications.created_at) => sql<boolean>`COALESCE(bool_or(${at} < now() - interval '4 hours'), false)`;
  // As the Inbox counts them, less what the chat does not show and conversations the person muted.
  const [direct] = await tx.select({ count: sql<number>`count(*)::int`, late: late(messages.created_at) }).from(messages)
    .innerJoin(spaces, and(eq(spaces.id, messages.space_id), eq(spaces.org_id, messages.org_id)))
    .innerJoin(spaceMembers, and(eq(spaceMembers.space_id, spaces.id), eq(spaceMembers.user_id, userId)))
    .where(and(
      eq(messages.org_id, orgId), inArray(spaces.type, ['dm', 'group_dm']), eq(spaces.is_archived, false), eq(messages.is_deleted, false),
      sql`${messages.user_id} <> ${userId}`, sql`${messages.parent_id} IS NULL`,
      isConversationMessageSql(messages.metadata), sql`${messages.metadata}->>'kind' IS DISTINCT FROM 'tool_result'`,
      sql`${spaceMembers.notification_level} <> 'nothing'`, eq(spaceMembers.is_muted, false),
      sql`${messages.created_at} > GREATEST(COALESCE(${spaceMembers.last_read_at}, 'epoch'::timestamp), ${since})`,
    ));
  // The rule of the person's own notification list. A mention at the top of a direct message is counted there already.
  const messageId = sql`COALESCE(${notifications.metadata}->>'message_id', substring(${notifications.link} from '^/chat\\?(?:[^#]*&)?message=([^&#]+)'))`;
  const [mentions] = await tx.select({ count: sql<number>`count(*)::int`, late: late(notifications.created_at) }).from(notifications)
    .where(and(
      eq(notifications.org_id, orgId), eq(notifications.user_id, userId), eq(notifications.is_read, false),
      inArray(notifications.type, (['mention', 'document_mention'] as const).map(asStoredNotificationType)), sql`${notifications.created_at} > ${since}`,
      nativeNotificationAccessSql(userId, sql`${notifications.metadata}`, sql`${notifications.org_id}`),
      sql`NOT EXISTS (SELECT 1 FROM messages dm_message JOIN spaces dm_space ON dm_space.id = dm_message.space_id AND dm_space.org_id = dm_message.org_id
        WHERE dm_message.id = ${messageId} AND dm_message.org_id = ${orgId} AND dm_message.parent_id IS NULL AND dm_space.type IN ('dm', 'group_dm'))`,
    ));
  return { unread_count: direct?.count ?? 0, mention_count: mentions?.count ?? 0, late: Boolean(direct?.late || mentions?.late) };
}

const addressMark = (email: string) => createHash('sha256').update(email).digest('base64url').slice(0, 22);

type Claimed = { email: string; askedAt: Date; before: { asked_at: Date | null; answered_at: Date | null }; counts: { unread_count: number; mention_count: number } };

/** Look again under the person's lock and, if the email is still due, write down that it is asked for. */
async function claim(person: Person): Promise<Claimed | null> {
  return db.transaction(async (tx) => {
    // A pass that waited here for another one then reads what that one wrote.
    await tx.select({ id: userMail.user_id }).from(userMail).where(eq(userMail.user_id, person.userId)).for('update');
    const [row] = await readPerson(tx, and(eligible, eq(users.id, person.userId), eq(orgMembers.org_id, person.orgId))).limit(1);
    if (!row?.email || isDoNotDisturb(row.status_text, row.status_expires_at) || isQuietNow(row.preferences, row.timezone, new Date())) return null;
    const { late, ...counts } = await countMissed(tx, person);
    if (!late) return null;
    const askedAt = row.retry && row.asked_at ? row.asked_at : new Date();
    await tx.update(userMail).set({ missed_asked_at: askedAt, missed_answered_at: null }).where(eq(userMail.user_id, person.userId));
    return { email: row.email, askedAt, before: { asked_at: row.asked_at, answered_at: row.answered_at }, counts };
  });
}

/** One pass over everybody (the `missed-mail` job). Goes on in the next pass when the hosting service does not answer. */
export async function sendMissedMail(signal?: AbortSignal): Promise<void> {
  if (!mailTarget()) return;
  await clearOldAddress();
  // New cases first: one the service keeps failing on never holds up the others.
  const people = await readPerson(db, eligible).orderBy(sql`(${userMail.missed_asked_at} IS NOT NULL AND ${userMail.missed_answered_at} IS NULL)`, users.id);
  for (const person of people) {
    if (signal?.aborted) return;
    const claimed = await claim(person);
    if (!claimed) continue;
    const { userId, orgId } = person;
    const iat = Math.floor(claimed.askedAt.getTime() / 1000);
    const exp = iat + LINK_LASTS_S;
    const answer = await askForPersonMail({
      kind: 'unread', personId: userId, to: claimed.email, counts: claimed.counts, expiresAt: new Date(exp * 1000),
      token: jwt.sign({ purpose: PURPOSE, id: userId, org_id: orgId, to: addressMark(claimed.email), iat, exp }, env.JWT_SECRET, { algorithm: 'HS256' }),
      // Back meanwhile, or switched off: not a second time.
      linkStands: async () => {
        const [row] = await db.select({ still: sql<boolean>`${addressConfirmedSql} AND ${userMail.missed_off_at} IS NULL AND ${lastUsed} < now() - interval '4 hours'` })
          .from(users).innerJoin(userMail, eq(userMail.user_id, users.id)).where(eq(users.id, userId)).limit(1);
        return row?.still ?? false;
      },
    });
    const own = and(eq(userMail.user_id, userId), eq(userMail.missed_asked_at, claimed.askedAt));
    if (answer === 'queued' || answer === 'refused') {
      await db.update(userMail).set({ missed_answered_at: new Date() }).where(own);
    } else if (answer === 'unknown' || answer === null) {
      // The service does not offer this email: nothing was sent, so the case stays as it was.
      await db.update(userMail).set({ missed_asked_at: claimed.before.asked_at, missed_answered_at: claimed.before.answered_at }).where(own);
      return;
    } else {
      return;
    }
  }
}

/** "Email me about messages I missed", by the person themselves. */
export async function setMissedMail(userId: string, enabled: boolean): Promise<void> {
  const value = { missed_off_at: enabled ? null : new Date() };
  await db.insert(userMail).values({ user_id: userId, ...value }).onConflictDoUpdate({ target: userMail.user_id, set: { ...value, updated_at: new Date() } });
}

/** Somebody is at the app now. */
export async function recordUse(userId: string): Promise<void> {
  const now = sql`now()`;
  await db.insert(userMail).values({ user_id: userId, last_used_at: now }).onConflictDoUpdate({ target: userMail.user_id, set: { last_used_at: now } });
}

const claimsSchema = z.object({ purpose: z.literal(PURPOSE), id: z.string().min(1), org_id: z.string().min(1), to: z.string().min(1) });

/**
 * The email's own link: switches these emails off for the person it was sent
 * to, while the address it was sent to is still theirs. It does nothing else,
 * and works any number of times in its 30 days.
 */
export async function switchOffMissedMail(token: string): Promise<boolean> {
  let claims: z.infer<typeof claimsSchema>;
  try {
    claims = claimsSchema.parse(jwt.verify(token, env.JWT_SECRET, { algorithms: ['HS256'] }));
  } catch {
    return false;
  }
  const [person] = await db.select({ email: users.email }).from(users)
    .innerJoin(orgMembers, and(eq(orgMembers.user_id, users.id), eq(orgMembers.org_id, claims.org_id), eq(orgMembers.is_active, true)))
    .where(and(eq(users.id, claims.id), eq(users.kind, 'human'))).limit(1);
  if (!person?.email || addressMark(person.email) !== claims.to) return false;
  await setMissedMail(claims.id, false);
  return true;
}
