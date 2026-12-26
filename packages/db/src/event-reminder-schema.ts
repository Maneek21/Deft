import { integer, pgTable, text, timestamp } from 'drizzle-orm/pg-core';

/** Each person's own reminder on an event (upgrade 0.3.0-preview.172.15).
 * Created by that upgrade on both fresh installs and upgrades, so the table is
 * exported as `@deft/db/event-reminders` rather than from schema.ts. The
 * upgrade also holds what this mirror leaves out: the foreign keys, the
 * CHECKs, the unique indexes and the workspace check on the event, calendar
 * and person. See apps/api/src/lib/event-reminders.ts. */
export const eventReminders = pgTable('event_reminders', {
  id: text('id').primaryKey().$defaultFn(() => crypto.randomUUID()),
  org_id: text('org_id').notNull(),
  user_id: text('user_id').notNull(),
  /** Null for an event of a subscribed calendar. */
  event_id: text('event_id'),
  /** With `ics_uid`: every date of one event of a subscribed calendar. */
  ics_subscription_id: text('ics_subscription_id'),
  ics_uid: text('ics_uid'),
  minutes_before: integer('minutes_before').notNull(),
  /** The next reminder, and the start it is for as the event has it (an all-day event: midnight UTC). Null when none is left. */
  remind_at: timestamp('remind_at'),
  event_start: timestamp('event_start'),
  created_at: timestamp('created_at').defaultNow().notNull(),
  updated_at: timestamp('updated_at').defaultNow().notNull().$onUpdate(() => new Date()),
});

export type EventReminderRow = typeof eventReminders.$inferSelect;
