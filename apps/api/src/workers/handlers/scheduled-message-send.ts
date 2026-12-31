import { and, asc, eq, getTableColumns, inArray, isNull, sql } from 'drizzle-orm';
import { files, messageAttachments as messageAttachmentLinks, messages, scheduledMessages, spaceMembers, spaces, users } from '@deft/db/schema';
import { db } from '../../lib/db.js';
import { againAfterDeadlock } from '../../lib/deadlock.js';
import { enqueue, enqueueOrRearmFailed, QUEUE_NAMES } from '../../lib/queues.js';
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
import { announceChatMessage } from '../../lib/announce-chat-message.js';
import { enqueueChatObservation } from '../../lib/chat-observation.js';
import { enqueueAgentEmployeeMessageJobs, resolveAgentEmployeeMessageTargets } from '../../lib/dispatch-agent-message.js';
import {
  enqueueDeftyWake,
  finishDeftyWake,
  type DeftyWakeOutcome,
  normalizeChatMentions,
  planDeftyWake,
  resolveMentionedUserIds,
} from '../../lib/defty-wake.js';
import { announcingMessage, enqueueMessageAlerts } from '../../lib/message-alerts.js';
import { enqueueNativeMentionPublication, nativeMentionRecipients } from '../../lib/native-mentions.js';
import { mentionsTaskKey } from '../../lib/task-key.js';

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
async function holdSenderPlace(tx: Tx, scheduled: typeof scheduledMessages.$inferSelect): Promise<boolean> {
  const { org_id, user_id, space_id } = scheduled;
  if (!(await holdSenderMembership(tx, scheduled))) return false;
  const [seat] = await tx.select({ id: spaceMembers.id }).from(spaceMembers)
    .where(and(eq(spaceMembers.space_id, space_id), eq(spaceMembers.user_id, user_id))).for('share');
  if (!seat) return false;
  const [room] = await tx.select({ id: spaces.id }).from(spaces)
    .where(and(eq(spaces.id, space_id), eq(spaces.org_id, org_id), eq(spaces.is_archived, false))).for('update');
  return Boolean(room);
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
  const [preview] = await db
    .select()
    .from(scheduledMessages)
    .where(and(
      eq(scheduledMessages.id, scheduledId),
      eq(scheduledMessages.status, 'pending'),
    ))
    .limit(1);
  if (!preview) return false;

  const normalizedContent = await normalizeChatMentions(preview.org_id, preview.content, preview.user_id);
  const mentionedUserIds = await resolveMentionedUserIds(normalizedContent, preview.org_id);
  const nativeRecipientIds = nativeMentionRecipients(normalizedContent);
  const deftyWakeInput = {
    orgId: preview.org_id,
    userId: preview.user_id,
    spaceId: preview.space_id,
    content: normalizedContent,
    mentionedUserIds,
    parentId: null as string | null,
    notice: null as null,
  };
  const deftyWake = await planDeftyWake(deftyWakeInput);
  const employeeWakeTargets = await resolveAgentEmployeeMessageTargets({
    spaceId: preview.space_id,
    orgId: preview.org_id,
    actorUserId: preview.user_id,
    content: normalizedContent,
    mentionedUserIds,
    notice: null,
    parentId: null,
  });

  let announced: (() => void) | undefined;
  let deftyWakeOutcome: DeftyWakeOutcome | null = null;
  try {
    const result = await againAfterDeadlock(() => db.transaction(async (tx) => {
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

      if (late || !(await holdSenderPlace(tx, scheduled))) {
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
          content: normalizedContent,
        })
        .returning();

      if (!message) throw new Error('Failed to persist scheduled message');

      await enqueueNativeMentionPublication(
        tx,
        { orgId: scheduled.org_id, userId: scheduled.user_id },
        { kind: 'message', id: message.id },
        normalizedContent,
      );
      await enqueueMessageAlerts(tx, {
        orgId: scheduled.org_id,
        spaceId: scheduled.space_id,
        messageId: message.id,
        senderId: scheduled.user_id,
        mentionedUserIds,
        nativeRecipientIds,
        content: normalizedContent,
        parentId: null,
      });
      announced?.();
      announced = announcingMessage(message.id);
      deftyWakeOutcome = await enqueueDeftyWake(tx, deftyWake, {
        ...deftyWakeInput,
        messageId: message.id,
        followedByAgent: employeeWakeTargets.followed,
      });
      await enqueueAgentEmployeeMessageJobs(
        employeeWakeTargets,
        { messageId: message.id, spaceId: scheduled.space_id, orgId: scheduled.org_id },
        tx,
      );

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

      return {
        message,
        spaceId: scheduled.space_id,
        userId: scheduled.user_id,
        typedContent: scheduled.content,
        attachments: messageAttachments,
      };
    }));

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

    const messageWithUser = {
      ...result.message,
      user_name: user?.name,
      user_avatar: user?.avatar_url,
      user_kind: user?.kind,
      reactions: [],
      reply_count: 0,
      latest_reply_at: null,
      file_ids: attachments.map((file) => file.id),
      files: attachments,
    };

    await announceChatMessage({
      spaceId: result.spaceId,
      message: messageWithUser,
      typedContent: result.typedContent,
      parentId: null,
    });
    announced?.();

    await finishDeftyWake(deftyWakeOutcome, { ...deftyWakeInput, messageId: result.message.id });

    if (mentionsTaskKey(normalizedContent)) {
      try {
        await enqueue(QUEUE_NAMES.AGENT_JOBS, 'cross-reference', {
          messageId: result.message.id,
          spaceId: result.spaceId,
          content: normalizedContent,
          orgId: result.message.org_id,
          userId: result.userId,
        });
      } catch {
        console.error('[scheduled-message] Failed to enqueue cross-reference job');
      }
    }

    try {
      await enqueueChatObservation({
        orgId: result.message.org_id,
        messageId: result.message.id,
        spaceId: result.spaceId,
        userId: result.userId,
      });
    } catch {
      console.error('[scheduled-message] Failed to enqueue chat observation');
    }

    return true;
  } finally {
    announced?.();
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
