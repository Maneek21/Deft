import { logNumber } from '../../lib/log-metadata.js';
/**
 * Handler: reminder-fire — scheduled-jobs queue handler that fires a single
 * reminder row. Replaces the in-process `setTimeout` path in routes/reminders.ts
 * so sub-24h (and longer) reminders survive API restarts.
 *
 * On boot, `rehydratePendingReminders` scans for reminders with remind_at in
 * the future + is_sent=false and re-enqueues each as a delayed job so anything
 * scheduled before the restart fires as expected.
 *
 * Block 0 Task 0.4 of OpenClaw Unlock plan.
 */
import { and, eq, sql } from 'drizzle-orm';
import { db } from '../../lib/db.js';
import { reminders } from '@deft/db/schema';
import { emitToUser } from '../../socket.js';
import { QUEUE_NAMES } from '../../lib/queues.js';
import { queueWakeNotify } from '../../lib/queue-wake-sql.js';
import type { JobData } from '../types.js';
import { createNotificationIfAllowed } from '../../lib/notification-policy.js';
import { loadVisibleReminderSource } from '../../lib/reminder-source.js';
import { resolveViewerTimezone, whenText } from '../../lib/task-dates.js';

export type ReminderFirePayload = { reminderId: string };

/** A reminder that comes later than this says when it was due. The server was away then, for example. */
const LATE_AFTER_MS = 10 * 60_000;
const REHYDRATE_CHUNK_SIZE = 200;

export async function reminderFireHandler(job: JobData): Promise<void> {
  const { reminderId } = (job.data as ReminderFirePayload) ?? {};
  if (!reminderId) return;

  const [reminder] = await db
    .select()
    .from(reminders)
    .where(eq(reminders.id, reminderId))
    .limit(1);
  if (!reminder) {
    // cancelled / deleted before fire
    return;
  }
  if (reminder.is_sent) {
    // already fired (idempotent no-op)
    return;
  }

  let title = reminder.message.slice(0, 200);
  let link: string | undefined;
  if (reminder.source_message_id) {
    const source = await loadVisibleReminderSource({
      sourceMessageId: reminder.source_message_id,
      orgId: reminder.org_id,
      userId: reminder.user_id,
    });
    if (!source) {
      // Access was revoked or the source was deleted after scheduling. Consume
      // the reminder without surfacing its historical cached text.
      await db
        .update(reminders)
        .set({ is_sent: true, message: 'Message reminder' })
        .where(and(
          eq(reminders.id, reminderId),
          eq(reminders.org_id, reminder.org_id),
          eq(reminders.user_id, reminder.user_id),
          eq(reminders.is_sent, false),
        ));
      return;
    }
    // Notifications outlive source-space membership. Keep the durable
    // notification generic and let the destination route enforce access.
    title = 'Message reminder';
    link = `/chat?space=${encodeURIComponent(source.spaceId)}&message=${encodeURIComponent(source.messageId)}`
      + (source.parentId ? `&thread=${encodeURIComponent(source.parentId)}` : '');
  }

  const late = Date.now() - reminder.remind_at.getTime() > LATE_AFTER_MS;
  const body = late
    ? `Was due ${whenText(reminder.remind_at, await resolveViewerTimezone({ userId: reminder.user_id, orgId: reminder.org_id }))}`
    : undefined;

  // The person asked for this one, so no notice setting drops it: the Calendar switch rules meeting notices, and Do Not
  // Disturb and quiet hours hold back only the pop-up and the browser alert (lib/do-not-disturb.ts, lib/web-push.ts).
  const notif = await createNotificationIfAllowed({
    org_id: reminder.org_id,
    user_id: reminder.user_id,
    type: 'reminder',
    title,
    body,
    link,
    metadata: { reminder_id: reminder.id },
  }, { channel: 'calendar', bypassUserPreferences: true, onConflictDoNothing: true });

  // Mark the reminder fired.
  await db
    .update(reminders)
    .set({ is_sent: true })
    .where(and(
      eq(reminders.id, reminderId),
      eq(reminders.org_id, reminder.org_id),
      eq(reminders.user_id, reminder.user_id),
      eq(reminders.is_sent, false),
    ));

  if (notif) {
    emitToUser(notif.org_id, reminder.user_id, 'notification:new', notif);
  }
}

/**
 * Rehydrate pending reminders on server start. Scans for is_sent=false rows
 * and batch-enqueues (or re-arms failed) jobs in chunked SQL statements.
 * Stable queue dedupe keys make this safe to repeat on every boot, including
 * for reminders more than 30 days away.
 */
export async function rehydratePendingReminders(): Promise<number> {
  const now = Date.now();
  const pending = await db
    .select({
      id: reminders.id,
      org_id: reminders.org_id,
      remind_at: reminders.remind_at,
    })
    .from(reminders)
    .where(eq(reminders.is_sent, false));

  for (let i = 0; i < pending.length; i += REHYDRATE_CHUNK_SIZE) {
    const chunk = pending.slice(i, i + REHYDRATE_CHUNK_SIZE);
    const insertRows = chunk.map((r) => {
      const delay = Math.max(0, r.remind_at.getTime() - now);
      return sql`(${crypto.randomUUID()}, ${r.org_id}, ${QUEUE_NAMES.SCHEDULED_JOBS}, 'reminder-fire', ${JSON.stringify({ reminderId: r.id })}::jsonb, 'pending', 3, now() + (${delay} * interval '1 millisecond'), ${`reminder:${r.id}`})`;
    });
    await db.execute(sql`
      WITH queued AS (
        INSERT INTO job_queue (
          id, org_id, queue, name, data, status, max_attempts, run_at, dedupe_key
        ) VALUES ${sql.join(insertRows, sql`, `)}
        ON CONFLICT DO NOTHING
        RETURNING queue, run_at
      ), earliest AS (
        SELECT queue, min(run_at) AS run_at FROM queued GROUP BY queue
      )
      SELECT ${queueWakeNotify(sql`earliest.queue`, sql`earliest.run_at`)} AS woke FROM earliest
    `);

    const rearmRows = chunk.map((r) => {
      const delay = Math.max(0, r.remind_at.getTime() - now);
      return sql`(${r.org_id}::text, ${`reminder:${r.id}`}::text, ${JSON.stringify({ reminderId: r.id })}::jsonb, ${delay}::double precision)`;
    });
    await db.execute(sql`
      WITH rearmed AS (
        UPDATE job_queue jq
        SET status = 'pending',
            data = v.data,
            attempts = 0,
            max_attempts = 3,
            run_at = now() + (v.delay_ms * interval '1 millisecond'),
            started_at = NULL,
            completed_at = NULL,
            error = NULL,
            locked_by = NULL,
            lock_token = NULL,
            lock_expires_at = NULL
        FROM (VALUES ${sql.join(rearmRows, sql`, `)}) AS v(org_id, dedupe_key, data, delay_ms)
        WHERE jq.org_id IS NOT DISTINCT FROM v.org_id
          AND jq.queue = ${QUEUE_NAMES.SCHEDULED_JOBS}
          AND jq.name = 'reminder-fire'
          AND jq.dedupe_key = v.dedupe_key
          AND jq.status = 'failed'
        RETURNING jq.queue, jq.run_at
      ), earliest AS (
        SELECT queue, min(run_at) AS run_at FROM rearmed GROUP BY queue
      )
      SELECT ${queueWakeNotify(sql`earliest.queue`, sql`earliest.run_at`)} AS woke FROM earliest
    `);
  }

  if (pending.length > 0) {
    console.log(`[reminder-fire] rehydrated ${logNumber(pending.length)} pending reminder(s) on boot`
    );
  }
  return pending.length;
}
