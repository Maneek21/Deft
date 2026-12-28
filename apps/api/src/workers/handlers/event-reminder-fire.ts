import { createNotificationIfAllowed } from '../../lib/notification-policy.js';
import { syncNotificationToAttention } from '../../lib/attention.js';
import { queueReminder, rescheduleWorkspaceZone, takeDueReminder, waitingEventReminders } from '../../lib/event-reminders.js';
import { calendarDayInZone, whenText } from '../../lib/task-dates.js';
import { emitToUser } from '../../socket.js';
import type { JobData } from '../types.js';

/** Sends one reminder on an event as any reminder arrives (reminder-fire.ts), also with calendar notices off, and queues the next. */
export async function eventReminderFireHandler(job: JobData): Promise<void> {
  const { eventReminderId, remindAt } = (job.data ?? {}) as { eventReminderId?: unknown; remindAt?: unknown };
  if (typeof eventReminderId !== 'string' || typeof remindAt !== 'string') return;
  const notification = await takeDueReminder(eventReminderId, remindAt, (tx, reminder, date) => createNotificationIfAllowed({
    org_id: reminder.org_id,
    user_id: reminder.user_id,
    type: 'reminder',
    title: (date.event.title?.trim() || 'Calendar event').slice(0, 200),
    body: whenText(date.start, date.timezone, date.allDay),
    link: `/calendar?view=day&date=${calendarDayInZone(date.timezone, 0, date.start)}`,
    // notification_reminder_unique: one notice for each date and choice.
    metadata: { reminder_id: `${reminder.id}:${date.stored.toISOString()}:${reminder.minutes_before}` },
  }, { channel: 'calendar', bypassUserPreferences: true, onConflictDoNothing: true }, tx));
  if (!notification) return;
  await syncNotificationToAttention(notification).catch(() => console.warn('[event-reminder] Attention write failed'));
  emitToUser(notification.org_id, notification.user_id, 'notification:new', notification);
}

/** Moves the reminders on all-day events after the workspace's time zone changed. */
export async function eventReminderZoneHandler(job: JobData): Promise<void> {
  const { orgId } = (job.data ?? {}) as { orgId?: unknown };
  if (typeof orgId === 'string') await rescheduleWorkspaceZone(orgId);
}

/** Queues every waiting reminder again when the server starts. Safe to repeat. */
export async function rehydrateEventReminders(): Promise<void> {
  for (const reminder of await waitingEventReminders()) await queueReminder(reminder);
}
