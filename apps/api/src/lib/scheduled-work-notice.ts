import { and, eq } from 'drizzle-orm';
import { reminders, scheduledMessages } from '@deft/db/schema';
import { db } from './db.js';
import { emitToUser } from '../socket.js';
import { extractLegacyAttachmentIds } from './message-attachments.js';
import { createNotificationIfAllowed } from './notification-policy.js';
import { releaseScheduledMessageAttachments } from './scheduled-message-cancel.js';
import { htmlToText } from '@deft/shared/rich-text';

async function tell(notice: Parameters<typeof createNotificationIfAllowed>[0]): Promise<void> {
  // The person asked for this themselves, so no notice setting drops it, as for a reminder.
  const row = await createNotificationIfAllowed(notice, { bypassUserPreferences: true, onConflictDoNothing: true });
  if (row) emitToUser(row.org_id, row.user_id, 'notification:new', row);
}

/** Tells the sender that a scheduled message will not be sent, with their own words to send again. */
export async function tellUnsentScheduledMessage(scheduled: typeof scheduledMessages.$inferSelect): Promise<void> {
  const words = htmlToText(scheduled.content, { keepTypeArguments: true, blockSeparator: '\n' }).replace(/\[\[file:[^\n]*?\]\]/g, '').trim();
  await tell({
    org_id: scheduled.org_id,
    user_id: scheduled.user_id,
    type: 'system',
    title: 'Your scheduled message was not sent',
    // Not the room: a notice outlives the person's place in it.
    body: words || null,
    metadata: { scheduled_message_id: scheduled.id },
  });
}

/** Its job failed for good: it is called off, so nothing sends it later, its files are let go, and its sender is told. */
export async function giveUpScheduledMessage(orgId: string, scheduledId: string): Promise<void> {
  const given = await db.transaction(async (tx) => {
    const [row] = await tx.update(scheduledMessages).set({ status: 'cancelled' })
      .where(and(eq(scheduledMessages.id, scheduledId), eq(scheduledMessages.org_id, orgId), eq(scheduledMessages.status, 'pending')))
      .returning();
    if (row) {
      await releaseScheduledMessageAttachments(tx, {
        orgId, userId: row.user_id, attachmentIds: Array.from(new Set(extractLegacyAttachmentIds(row.content))),
      });
    }
    return row ?? null;
  });
  if (given) await tellUnsentScheduledMessage(given);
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
