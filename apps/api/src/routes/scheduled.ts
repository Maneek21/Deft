import { Hono } from 'hono';
import { z } from 'zod';
import { eq, and, inArray, isNull, sql } from 'drizzle-orm';
import { db } from '../lib/db.js';
import { againAfterDeadlock } from '../lib/deadlock.js';
import { files, scheduledMessages, spaceMembers, spaces } from '@deft/db/schema';
import { enqueue, QUEUE_NAMES } from '../lib/queues.js';
import { requireSpaceMembership } from '../lib/space-membership.js';
import { extractLegacyAttachmentIds, MAX_MESSAGE_ATTACHMENTS } from '../lib/message-attachments.js';
import { stagedAttachmentExpiry } from '../lib/attachment-retention.js';
import { releaseScheduledMessageAttachments } from '../lib/scheduled-message-cancel.js';
import { WorkspaceLimitError, assertScheduleRoom, limitResponse } from '../lib/workspace-limits.js';
import { isMessageTooLong, MESSAGE_TOO_LONG_RESPONSE } from '@deft/shared';
import { notADriveFileSql } from '../lib/drive-file-guards.js';

export const scheduledRoutes = new Hono();

const scheduleSchema = z.object({
  space_id: z.string().trim().min(1),
  content: z.string().trim().min(1),
  scheduled_for: z.string().min(1), // ISO date string
});

// POST /api/scheduled-messages — create scheduled message
scheduledRoutes.post('/', async (c) => {
  const user = c.get('user');
  const body = await c.req.json();
  if (isMessageTooLong(body?.content)) return c.json(MESSAGE_TOO_LONG_RESPONSE, 400);
  const parsed = scheduleSchema.safeParse(body);
  if (!parsed.success) return c.json({ error: 'Invalid input', code: 'VALIDATION_ERROR' }, 400);

  const scheduledFor = new Date(parsed.data.scheduled_for);
  if (isNaN(scheduledFor.getTime()) || scheduledFor <= new Date()) {
    return c.json({ error: 'scheduled_for must be a valid future date', code: 'VALIDATION_ERROR' }, 400);
  }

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
  if (attachmentIds.length > 0) {
    const availableFiles = await db.select({ id: files.id })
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
      return c.json({ error: 'One or more attachments are unavailable', code: 'ATTACHMENT_NOT_FOUND' }, 404);
    }
  }

  let scheduled: typeof scheduledMessages.$inferSelect | null;
  try {
  scheduled = await againAfterDeadlock(() => db.transaction(async (tx) => {
    // Hold the caller's membership row until this transaction commits. A
    // removal that is in flight either finishes first (no row: refused) or
    // waits for this message and then cancels it (routes/spaces.ts). One that
    // holds the caller's account already can end this one: it runs again.
    const membership = await tx.execute(sql`
      SELECT 1 FROM ${spaceMembers}
      INNER JOIN ${spaces} ON ${spaces.id} = ${spaceMembers.space_id}
      WHERE ${spaceMembers.space_id} = ${parsed.data.space_id} AND ${spaceMembers.user_id} = ${user.id}
        AND ${spaces.org_id} = ${user.org_id}
      FOR SHARE OF ${spaceMembers}`);
    const held = (membership as { rows?: unknown[] }).rows ?? (Array.isArray(membership) ? membership : []);
    if (held.length === 0) return null;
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
  }));
  } catch (error) {
    if (error instanceof WorkspaceLimitError) return limitResponse(c, error);
    throw error;
  }

  if (!scheduled) return c.json({ error: 'Not a member of this space', code: 'FORBIDDEN' }, 403);
  return c.json(scheduled, 201);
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
