import { Hono } from 'hono';
import { z } from 'zod';
import { eq, and, inArray, isNull, ne, sql } from 'drizzle-orm';
import { db } from '../lib/db.js';
import { againAfterDeadlock } from '../lib/deadlock.js';
import { files, scheduledMessages, spaceMembers, spaces, users } from '@deft/db/schema';
import { enqueue, QUEUE_NAMES } from '../lib/queues.js';
import { requireSpaceMembership } from '../lib/space-membership.js';
import { extractLegacyAttachmentIds, MAX_MESSAGE_ATTACHMENTS } from '../lib/message-attachments.js';
import { stagedAttachmentExpiry } from '../lib/attachment-retention.js';
import { releaseScheduledMessageAttachments } from '../lib/scheduled-message-cancel.js';
import { WorkspaceLimitError, assertScheduleRoom, limitResponse } from '../lib/workspace-limits.js';
import { extractNativeMentions, isMessageTooLong, MESSAGE_TOO_LONG_RESPONSE, NativeMentionLimitError } from '@deft/shared';
import { nativeMentionsEnabled } from '../lib/native-mentions.js';
import { notADriveFileSql } from '../lib/drive-file-guards.js';
import { nativeCreateKey, nativeCreateWithExecutor, NativeCreateError } from '../lib/native-create.js';

export const scheduledRoutes = new Hono();

const scheduleSchema = z.object({
  space_id: z.string().trim().min(1),
  content: z.string().trim().min(1),
  scheduled_for: z.string().min(1), // ISO date string
});

// POST /api/scheduled-messages — create scheduled message. Asked again under the same Idempotency-Key it answers with the
// one there is, also when its time has gone by or another time is asked for; a cancelled one is not found.
scheduledRoutes.post('/', async (c) => {
  const user = c.get('user');
  const body = await c.req.json();
  if (isMessageTooLong(body?.content)) return c.json(MESSAGE_TOO_LONG_RESPONSE, 400);
  const parsed = scheduleSchema.safeParse(body);
  if (!parsed.success) return c.json({ error: 'Invalid input', code: 'VALIDATION_ERROR' }, 400);

  const scheduledFor = new Date(parsed.data.scheduled_for);
  const notAhead = () => new NativeCreateError('scheduled_for must be a valid future date', 'VALIDATION_ERROR', 400);
  try {
  const key = nativeCreateKey(c.req.header('Idempotency-Key'));
  if (isNaN(scheduledFor.getTime()) || (!key && scheduledFor <= new Date())) throw notAhead();

  if (!(await requireSpaceMembership(parsed.data.space_id, user.id, user.org_id))) {
    return c.json({ error: 'Not a member of this space', code: 'FORBIDDEN' }, 403);
  }

  const attachmentIds = Array.from(new Set(extractLegacyAttachmentIds(parsed.data.content)));
  if (attachmentIds.length > MAX_MESSAGE_ATTACHMENTS) {
    return c.json({
      error: `A scheduled message can include at most ${MAX_MESSAGE_ATTACHMENTS} attachments`,
      code: 'VALIDATION_ERROR',
    }, 400);
  }
  if (nativeMentionsEnabled()) {
    try { extractNativeMentions(parsed.data.content); }
    catch (error) {
      if (error instanceof NativeMentionLimitError) return c.json({ error: error.message, code: 'NATIVE_MENTION_LIMIT' }, 400);
      throw error;
    }
  }

  const scheduled = await againAfterDeadlock(() => db.transaction(async (tx) => {
    // Hold the account, seat and room until commit in that order, matching
    // seat removal and workspace removal, so archiving or removal either ends
    // first or waits for this write.
    await tx.select({ id: users.id }).from(users).where(eq(users.id, user.id)).for('key share');
    const [seat] = await tx.select({ id: spaceMembers.id }).from(spaceMembers)
      .where(and(eq(spaceMembers.space_id, parsed.data.space_id), eq(spaceMembers.user_id, user.id)))
      .limit(1).for('share');
    if (!seat) return null;
    const [room] = await tx.select({ is_archived: spaces.is_archived }).from(spaces)
      .where(and(eq(spaces.id, parsed.data.space_id), eq(spaces.org_id, user.org_id)))
      .limit(1).for('share');
    if (!room) return null;
    const { value } = await nativeCreateWithExecutor(tx, {
    orgId: user.org_id, userId: user.id, operation: 'scheduled-message', key,
    payload: { space_id: parsed.data.space_id, content: parsed.data.content },
    replay: async (tx, id) => (await tx.select().from(scheduledMessages).where(and(
      eq(scheduledMessages.id, id), eq(scheduledMessages.org_id, user.org_id), eq(scheduledMessages.user_id, user.id), ne(scheduledMessages.status, 'cancelled'),
    )).limit(1))[0],
    create: async (tx) => {
    if (room.is_archived) throw new NativeCreateError('This space is archived', 'SPACE_ARCHIVED', 409);
    if (scheduledFor <= new Date()) throw notAhead();
    if (attachmentIds.length > 0) {
      const availableFiles = await tx.select({ id: files.id })
        .from(files)
        .where(and(
          inArray(files.id, attachmentIds),
          eq(files.org_id, user.org_id),
          eq(files.uploaded_by, user.id),
          isNull(files.message_id),
          isNull(files.task_id),
          notADriveFileSql(files.id, files.org_id),
        ));
      if (availableFiles.length !== attachmentIds.length) {
        throw new NativeCreateError('One or more attachments are unavailable', 'ATTACHMENT_NOT_FOUND', 404);
      }
    }
    await assertScheduleRoom(tx, user.org_id, 'scheduled_messages');

    const [created] = await tx.insert(scheduledMessages).values({
      org_id: user.org_id,
      user_id: user.id,
      space_id: parsed.data.space_id,
      content: parsed.data.content,
      scheduled_for: scheduledFor,
    }).returning();

    if (!created) throw new Error('Failed to create scheduled message');

    if (attachmentIds.length > 0) {
      const retained = await tx.update(files)
        // A file with no expiry is kept (a note claimed it: note-file-claims.ts); it stays kept.
        .set({ staged_expires_at: sql`CASE WHEN ${files.staged_expires_at} IS NULL THEN NULL
          ELSE greatest(${files.staged_expires_at}, ${stagedAttachmentExpiry(scheduledFor)}) END` })
        .where(and(
          inArray(files.id, attachmentIds),
          eq(files.org_id, user.org_id),
          eq(files.uploaded_by, user.id),
          isNull(files.message_id),
          isNull(files.task_id),
          notADriveFileSql(files.id, files.org_id),
        ))
        .returning({ id: files.id });
      if (retained.length !== attachmentIds.length) {
        throw new Error('One or more scheduled-message attachments became unavailable');
      }
    }

    await enqueue(
      QUEUE_NAMES.SCHEDULED_JOBS,
      'scheduled-message-send',
      { scheduledId: created.id },
      {
        delay: Math.max(0, scheduledFor.getTime() - Date.now()),
        maxAttempts: 5,
        orgId: user.org_id,
        dedupeKey: `scheduled-message:${created.id}`,
        executor: tx,
      },
    );

    return created;
    } });
    return value;
  }));
  if (!scheduled) return c.json({ error: 'Not a member of this space', code: 'FORBIDDEN' }, 403);
  return c.json(scheduled, 201);
  } catch (error) {
    if (error instanceof WorkspaceLimitError) return limitResponse(c, error);
    if (error instanceof NativeCreateError) return c.json({ error: error.message, code: error.code }, error.status);
    throw error;
  }
});

// GET /api/scheduled-messages — list pending scheduled messages. A message for
// a space the caller is no longer in is not listed: it cannot be sent (the
// send worker cancels it), and leaving a space cancels it outright.
scheduledRoutes.get('/', async (c) => {
  const user = c.get('user');
  const pending = await db.select()
    .from(scheduledMessages)
    .where(and(
      eq(scheduledMessages.org_id, user.org_id),
      eq(scheduledMessages.user_id, user.id),
      eq(scheduledMessages.status, 'pending'),
      sql`EXISTS (SELECT 1 FROM ${spaceMembers} WHERE ${spaceMembers.space_id} = ${scheduledMessages.space_id} AND ${spaceMembers.user_id} = ${user.id})`,
    ))
    .orderBy(scheduledMessages.scheduled_for);
  return c.json(pending);
});

// DELETE /api/scheduled-messages/:id — cancel
scheduledRoutes.delete('/:id', async (c) => {
  const user = c.get('user');
  const id = c.req.param('id');
  await db.transaction(async (tx) => {
    const [cancelled] = await tx.update(scheduledMessages)
      .set({ status: 'cancelled' })
      .where(and(
        eq(scheduledMessages.id, id),
        eq(scheduledMessages.org_id, user.org_id),
        eq(scheduledMessages.user_id, user.id),
        eq(scheduledMessages.status, 'pending'),
      ))
      .returning({ content: scheduledMessages.content });
    if (!cancelled) return;
    const attachmentIds = Array.from(new Set(extractLegacyAttachmentIds(cancelled.content)));
    await releaseScheduledMessageAttachments(tx, { orgId: user.org_id, userId: user.id, attachmentIds });
  });
  return c.json({ success: true });
});

export { sendScheduledMessage } from '../workers/handlers/scheduled-message-send.js';
