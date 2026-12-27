import { and, eq } from 'drizzle-orm';
import { orgMembers, reminders, scheduledMessages, users } from '@deft/db/schema';
import { db } from './db.js';
import type { CoreDatabaseTransaction } from './database-transaction.js';
import { againAfterDeadlock, DEADLOCK_ATTEMPTS, isDeadlock } from './deadlock.js';
import { emitToUser } from '../socket.js';
import { extractLegacyAttachmentIds } from './message-attachments.js';
import { createNotificationIfAllowed, createNotificationsIfAllowed } from './notification-policy.js';
import { releaseScheduledMessageAttachments } from './scheduled-message-cancel.js';
import { htmlToText } from '@deft/shared/rich-text';

async function tell(notice: Parameters<typeof createNotificationIfAllowed>[0]): Promise<void> {
  // The person asked for this themselves, so no notice setting drops it, as for a reminder.
  const row = await createNotificationIfAllowed(notice, { bypassUserPreferences: true, onConflictDoNothing: true });
  if (row) emitToUser(row.org_id, row.user_id, 'notification:new', row);
}

/** Whether the sender is in the workspace, held until the transaction ends. */
export async function holdSenderMembership(tx: CoreDatabaseTransaction, { org_id, user_id }: typeof scheduledMessages.$inferSelect): Promise<boolean> {
  const [account] = await tx.select({ id: users.id }).from(users).where(eq(users.id, user_id)).for('key share');
  if (!account) return false;
  const [membership] = await tx.select({ id: orgMembers.id }).from(orgMembers)
    .where(and(eq(orgMembers.org_id, org_id), eq(orgMembers.user_id, user_id), eq(orgMembers.is_active, true))).for('share');
  return Boolean(membership);
}

/**
 * Tells the sender that a scheduled message will not be sent, with their own words to send again. The notice is part of
 * `tx`, which calls the message off; what is returned shows it at once in an open app, after the commit.
 */
export async function tellUnsentScheduledMessage(tx: CoreDatabaseTransaction, scheduled: typeof scheduledMessages.$inferSelect): Promise<() => void> {
  const words = htmlToText(scheduled.content, { keepTypeArguments: true, blockSeparator: '\n' }).replace(/\[\[file:[^\n]*?\]\]/g, '').trim();
  const rows = await createNotificationsIfAllowed([{
    org_id: scheduled.org_id,
    user_id: scheduled.user_id,
    type: 'system',
    title: 'Your scheduled message was not sent',
    // Not the room: a notice outlives the person's place in it.
    body: words || null,
    metadata: { scheduled_message_id: scheduled.id },
  }], { bypassUserPreferences: true, onConflictDoNothing: true }, tx);
  return () => { for (const row of rows) emitToUser(row.org_id, row.user_id, 'notification:new', row); };
}

/**
 * Tells a person who lost their place in a room, but is still in the workspace, which of their scheduled messages were
 * called off with it. A notice that cannot be written never keeps them in the room. What is returned shows the notices
 * at once in an open app, after the commit.
 */
export async function tellCalledOffWithSeat(tx: CoreDatabaseTransaction, calledOff: ReadonlyArray<typeof scheduledMessages.$inferSelect>): Promise<() => void> {
  if (calledOff.length === 0) return () => {};
  const shows = await tx.transaction(async (notice) => {
    // Read, not locked: the caller's room-access lock holds off a removal, and an invitation back takes these rows first.
    const { org_id, user_id } = calledOff[0]!;
    const [here] = await notice.select({ id: orgMembers.id }).from(orgMembers)
      .where(and(eq(orgMembers.org_id, org_id), eq(orgMembers.user_id, user_id), eq(orgMembers.is_active, true)));
    if (!here) return [];
    const all: Array<() => void> = [];
    for (const row of calledOff) all.push(await tellUnsentScheduledMessage(notice, row));
    return all;
  }).catch(() => {
    console.warn('[scheduled-message] called off without a notice');
    return [];
  });
  return () => { for (const show of shows) show(); };
}

/**
 * Its job failed for good: it is called off, so nothing sends it later, its files are let go, and its sender, if still
 * in the workspace, is told. The notice has a savepoint of its own: when it cannot be written, the message is called
 * off all the same. Only a deadlock runs the whole again first.
 */
export async function giveUpScheduledMessage(orgId: string, scheduledId: string): Promise<void> {
  const showNotice = await againAfterDeadlock((attempt) => db.transaction(async (tx) => {
    const [row] = await tx.update(scheduledMessages).set({ status: 'cancelled' })
      .where(and(eq(scheduledMessages.id, scheduledId), eq(scheduledMessages.org_id, orgId), eq(scheduledMessages.status, 'pending')))
      .returning();
    if (!row) return null;
    // Asked before the files are held, as a removal and the sending take their locks. Who left the workspace is not told.
    const show = await tx.transaction(async (notice) => (
      await holdSenderMembership(notice, row) ? tellUnsentScheduledMessage(notice, row) : null
    )).catch((error: unknown) => {
      if (isDeadlock(error) && attempt < DEADLOCK_ATTEMPTS) throw error;
      console.warn('[scheduled-message] called off without a notice');
      return null;
    });
    await releaseScheduledMessageAttachments(tx, {
      orgId, userId: row.user_id, attachmentIds: Array.from(new Set(extractLegacyAttachmentIds(row.content))),
    });
    return show;
  }));
  showNotice?.();
}

/** Its job failed for good: the reminder is shown late, once, and nothing shows it again. */
export async function giveUpReminder(orgId: string, reminderId: string): Promise<void> {
  const [reminder] = await db.update(reminders).set({ is_sent: true })
    .where(and(eq(reminders.id, reminderId), eq(reminders.org_id, orgId), eq(reminders.is_sent, false)))
    .returning();
  if (!reminder) return;
  await tell({
    org_id: reminder.org_id,
    user_id: reminder.user_id,
    type: 'reminder',
    // As when it is shown on time: the words of another person's message are not repeated here.
    title: reminder.source_message_id ? 'Message reminder' : reminder.message.slice(0, 200),
    body: 'This reminder could not be shown on time.',
    link: '/reminders',
    metadata: { reminder_id: reminder.id },
  });
}
