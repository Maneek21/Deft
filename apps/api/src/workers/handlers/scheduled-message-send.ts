import { and, asc, eq, getTableColumns, inArray, isNull, sql } from 'drizzle-orm';
import { files, messageAttachments as messageAttachmentLinks, messages, scheduledMessages, spaceMembers, spaces, users } from '@deft/db/schema';
import { NativeMentionLimitError } from '@deft/shared';
import { announceChatMessage } from '../../lib/announce-chat-message.js';
import { db } from '../../lib/db.js';
import { againAfterDeadlock } from '../../lib/deadlock.js';
import { resolveMentionedUserIds } from '../../lib/defty-wake.js';
import { announcingMessage, enqueueMessageAlerts } from '../../lib/message-alerts.js';
import { enqueueNativeMentionPublication, nativeMentionRecipients } from '../../lib/native-mentions.js';
import { enqueue, enqueueOrRearmFailed, QUEUE_NAMES } from '../../lib/queues.js';
import { mentionsTaskKey } from '../../lib/task-key.js';
import type { JobData } from '../types.js';
import {
  extractLegacyAttachmentIds,
  getMessageAttachments,
  MAX_MESSAGE_ATTACHMENTS,
  toMessageAttachment,
} from '../../lib/message-attachments.js';
import { notADriveFileSql } from '../../lib/drive-file-guards.js';
import { releaseScheduledMessageAttachments } from '../../lib/scheduled-message-cancel.js';
import { holdSenderMembership, tellUnsentScheduledMessage } from '../../lib/scheduled-work-notice.js';

type ScheduledMessageJobData = {
  scheduledId?: unknown;
};

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** Whether the message is more than an hour late, by the database's clock. The column holds UTC without a zone. */
const tooLate = sql<boolean>`clock_timestamp() > (${scheduledMessages.scheduled_for} + interval '1 hour') AT TIME ZONE 'UTC'`;

/**
 * Whether the sender may still post in the room, held until the transaction ends: a removal or an archiving at the same
 * moment is ordered before this (nothing is sent) or after the commit. The locks are taken as a removal takes them:
 * account, membership, seat, room (lib/membership-guard.ts, routes/spaces.ts). The room is held as strongly as the
 * message insert needs it, so messages for one room wait for each other here.
 */
async function holdSenderPlace(tx: Tx, scheduled: typeof scheduledMessages.$inferSelect): Promise<{ id: string } | null> {
  const { org_id, user_id, space_id } = scheduled;
  if (!(await holdSenderMembership(tx, scheduled))) return null;
  const [seat] = await tx.select({ id: spaceMembers.id }).from(spaceMembers)
    .where(and(eq(spaceMembers.space_id, space_id), eq(spaceMembers.user_id, user_id))).for('share');
  if (!seat) return null;
  const [room] = await tx.select({ id: spaces.id }).from(spaces)
    .where(and(eq(spaces.id, space_id), eq(spaces.org_id, org_id), eq(spaces.is_archived, false))).for('update');
  return room ?? null;
}

/** What the same person planned for the same room before this message and is not sent yet, in order. */
async function plannedBefore(scheduledId: string): Promise<string[]> {
  const { rows } = await db.execute(sql`
    SELECT earlier.id FROM scheduled_messages own
    JOIN scheduled_messages earlier
      ON earlier.org_id = own.org_id AND earlier.user_id = own.user_id AND earlier.space_id = own.space_id
      AND earlier.status = 'pending'
      AND (earlier.scheduled_for, earlier.created_at, earlier.id) < (own.scheduled_for, own.created_at, own.id)
    WHERE own.id = ${scheduledId} AND own.status = 'pending'
    ORDER BY earlier.scheduled_for, earlier.created_at, earlier.id`);
  return (rows as Array<{ id: string }>).map((row) => row.id);
}

/**
 * Sends one scheduled message, after those the same person planned earlier for the same room. An earlier one that
 * cannot be sent now does not hold it up: its own job tries it again.
 */
export async function sendScheduledMessage(scheduledId: string): Promise<boolean> {
  for (const earlierId of await plannedBefore(scheduledId)) {
    await sendOne(earlierId).catch(() => console.warn('[scheduled-message] an earlier message was not sent yet'));
  }
  return sendOne(scheduledId);
}

/**
 * Sends one scheduled message exactly once at the database layer.
 *
 * The pending -> sending claim, message insert, and sent transition share one
 * transaction. A crash rolls the claim back; a retry after commit observes the
 * terminal status and becomes a no-op. A message more than an hour late is
 * called off in that same transaction, with the notice to its sender. Socket
 * delivery remains best-effort — clients recover the committed message through
 * the normal history fetch.
 * A transaction ended by a deadlock runs again here, within the same try of the job.
 */
async function sendOne(scheduledId: string): Promise<boolean> {
  let announced: (() => void) | undefined;
  // The wait of a message's notices ends when it was shown, when its try failed, and in any case at the end.
  const release = () => {
    announced?.();
    announced = undefined;
  };
  try {
    const result = await againAfterDeadlock(async () => {
      release();
      try {
        return await db.transaction(async (tx) => {
          const [claimed] = await tx
            .update(scheduledMessages)
            .set({ status: 'sending' })
            .where(and(
              eq(scheduledMessages.id, scheduledId),
              eq(scheduledMessages.status, 'pending'),
            ))
            .returning({ ...getTableColumns(scheduledMessages), late: tooLate });

          if (!claimed) return null;
          const { late, ...scheduled } = claimed;

          // Who is mentioned is worked out before the room is held, on this transaction: no second connection is taken.
          const mentionedUserIds = late ? [] : await resolveMentionedUserIds(scheduled.content, scheduled.org_id, tx);
          let nativeRecipientIds: string[] = [];
          let nativeMentionLimited = false;
          if (!late) {
            try {
              nativeRecipientIds = nativeMentionRecipients(scheduled.content);
            } catch (error) {
              if (!(error instanceof NativeMentionLimitError)) throw error;
              nativeMentionLimited = true; // It was planned before the limit was checked: it goes out without these notices.
            }
          }

          const room = late ? null : await holdSenderPlace(tx, scheduled);
          if (!room) {
            // Who left the workspace is not told.
            const tells = await holdSenderMembership(tx, scheduled);
            await tx
              .update(scheduledMessages)
              .set({ status: 'cancelled' })
              .where(and(
                eq(scheduledMessages.id, scheduledId),
                eq(scheduledMessages.status, 'sending'),
              ));
            await releaseScheduledMessageAttachments(tx, {
              orgId: scheduled.org_id, userId: scheduled.user_id, attachmentIds: Array.from(new Set(extractLegacyAttachmentIds(scheduled.content))),
            });
            return { showNotice: tells ? await tellUnsentScheduledMessage(tx, scheduled) : null };
          }

          const [message] = await tx
            .insert(messages)
            .values({
              org_id: scheduled.org_id,
              space_id: scheduled.space_id,
              user_id: scheduled.user_id,
              content: scheduled.content,
            })
            .returning();

          if (!message) throw new Error('Failed to persist scheduled message');

          // As a typed message does. Who may read the room is asked again when the notice goes out.
          if (!nativeMentionLimited) {
            await enqueueNativeMentionPublication(tx, { orgId: scheduled.org_id, userId: scheduled.user_id }, { kind: 'message', id: message.id }, scheduled.content);
          }
          await enqueueMessageAlerts(tx, {
            orgId: scheduled.org_id,
            spaceId: scheduled.space_id,
            messageId: message.id,
            senderId: scheduled.user_id,
            mentionedUserIds,
            nativeRecipientIds,
            content: scheduled.content,
            parentId: null,
          });
          announced = announcingMessage(message.id);

          const attachmentIds = Array.from(new Set(extractLegacyAttachmentIds(scheduled.content)));
          if (attachmentIds.length > MAX_MESSAGE_ATTACHMENTS) {
            throw new Error(`Scheduled message exceeds the ${MAX_MESSAGE_ATTACHMENTS}-attachment limit`);
          }
          const claimedFiles = attachmentIds.length > 0
            ? await tx.update(files)
              .set({ message_id: message.id, staged_expires_at: null })
              .where(and(
                inArray(files.id, attachmentIds),
                eq(files.org_id, scheduled.org_id),
                eq(files.uploaded_by, scheduled.user_id),
                isNull(files.message_id),
                isNull(files.task_id),
                notADriveFileSql(files.id, files.org_id),
              ))
              .returning({
                id: files.id,
                filename: files.filename,
                mime_type: files.mime_type,
                size_bytes: files.size_bytes,
              })
            : [];
          if (claimedFiles.length !== attachmentIds.length) {
            throw new Error('One or more scheduled-message attachments are unavailable');
          }
          if (attachmentIds.length > 0) {
            await tx.insert(messageAttachmentLinks).values(attachmentIds.map((fileId, position) => ({
              org_id: scheduled.org_id,
              message_id: message.id,
              file_id: fileId,
              position,
            })));
          }
          const claimedById = new Map(claimedFiles.map((file) => [file.id, file]));
          const messageAttachments = attachmentIds.map((id) => toMessageAttachment(claimedById.get(id)!));

          await tx
            .update(scheduledMessages)
            .set({ status: 'sent', sent_at: new Date() })
            .where(and(
              eq(scheduledMessages.id, scheduledId),
              eq(scheduledMessages.status, 'sending'),
            ));

          if (mentionsTaskKey(scheduled.content)) {
            await enqueue(
              QUEUE_NAMES.AGENT_JOBS,
              'cross-reference',
              {
                messageId: message.id,
                spaceId: scheduled.space_id,
                content: scheduled.content,
                orgId: scheduled.org_id,
                userId: scheduled.user_id,
              },
              {
                executor: tx,
                orgId: scheduled.org_id,
                dedupeKey: `cross-reference:${message.id}`,
              },
            );
          }

          return {
            message,
            spaceId: scheduled.space_id,
            userId: scheduled.user_id,
            attachments: messageAttachments,
          };
        });
      } catch (error) {
        release();
        throw error;
      }
    });

    if (!result) return false;
    if ('showNotice' in result) {
      result.showNotice?.();
      return false;
    }

    // Read again with files, as routes/messages.ts does: their pictures' sizes come with them.
    const attachments = result.attachments.length === 0 ? []
      : (await getMessageAttachments([result.message.id], result.message.org_id)).get(result.message.id) ?? [];

    const [user] = await db
      .select({ name: users.name, avatar_url: users.avatar_url, kind: users.kind })
      .from(users)
      .where(eq(users.id, result.userId))
      .limit(1);

    await announceChatMessage({
      spaceId: result.spaceId,
      message: {
        ...result.message,
        user_name: user?.name,
        user_avatar: user?.avatar_url,
        user_kind: user?.kind,
        reactions: [],
        reply_count: 0,
        latest_reply_at: null,
        file_ids: attachments.map((file) => file.id),
        files: attachments,
      },
      typedContent: result.message.content,
      parentId: null,
    });
    return true;
  } finally {
    release();
  }
}

export async function handleScheduledMessageSend(job: JobData): Promise<void> {
  const { scheduledId } = job.data as ScheduledMessageJobData;
  if (typeof scheduledId !== 'string' || scheduledId.length === 0) {
    throw new Error('scheduled-message-send requires data.scheduledId');
  }
  await sendScheduledMessage(scheduledId);
}

/**
 * Backfills durable jobs for pending rows created by the legacy in-process
 * timer implementation or interrupted during an older deployment. A message
 * whose job failed for good there gets its tries again: it goes out, or its
 * sender is told.
 */
export async function rehydratePendingScheduledMessages(): Promise<number> {
  const pending = await db
    .select({
      id: scheduledMessages.id,
      orgId: scheduledMessages.org_id,
      scheduledFor: scheduledMessages.scheduled_for,
    })
    .from(scheduledMessages)
    .where(eq(scheduledMessages.status, 'pending'))
    .orderBy(asc(scheduledMessages.scheduled_for));

  for (const scheduled of pending) {
    await enqueueOrRearmFailed(
      QUEUE_NAMES.SCHEDULED_JOBS,
      'scheduled-message-send',
      { scheduledId: scheduled.id },
      {
        delay: Math.max(0, scheduled.scheduledFor.getTime() - Date.now()),
        maxAttempts: 5,
        orgId: scheduled.orgId,
        dedupeKey: `scheduled-message:${scheduled.id}`,
      },
    );
  }

  return pending.length;
}
