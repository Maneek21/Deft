import { boolean, date, integer, pgTable, primaryKey, text, timestamp } from 'drizzle-orm/pg-core';

/** Reminders for a date field of an installed app, and whom each told (upgrade
 * 0.3.0-preview.174.2). Created by that upgrade on both fresh installs and
 * upgrades, so the tables are exported as `@deft/db/app-date-reminders`
 * rather than from schema.ts. The upgrade also holds what this mirror leaves
 * out: the foreign keys, the CHECKs, the indexes and the workspace check on
 * the people. See apps/api/src/lib/app-date-reminders.ts. */
export const appDateReminders = pgTable('app_date_reminders', {
  id: text('id').primaryKey().$defaultFn(() => crypto.randomUUID()),
  org_id: text('org_id').notNull(),
  installation_id: text('installation_id').notNull(),
  collection_key: text('collection_key').notNull(),
  date_field: text('date_field').notNull(),
  days_before: integer('days_before').notNull(),
  /** A person field of the record. Null: `recipient_user_id` is the person. */
  recipient_field: text('recipient_field'),
  recipient_user_id: text('recipient_user_id'),
  /** Who is told when there is nobody else. Null once their account is deleted. */
  stand_in_user_id: text('stand_in_user_id'),
  /** "Not when this choice field is ...": both or neither. */
  skip_field: text('skip_field'),
  skip_value: text('skip_value'),
  is_on: boolean('is_on').notNull().default(true),
  /** When it was last saved or switched on. No reminder for a 9:00 before it, or for a date before its day. */
  starts_at: timestamp('starts_at').defaultNow().notNull(),
  /** Its last finished look. No reminder for a 9:00 before it. */
  looked_at: timestamp('looked_at'),
  created_by: text('created_by'),
  updated_by: text('updated_by'),
  created_at: timestamp('created_at').defaultNow().notNull(),
  updated_at: timestamp('updated_at').defaultNow().notNull().$onUpdate(() => new Date()),
});

export const appDateReminderMarks = pgTable('app_date_reminder_marks', {
  org_id: text('org_id').notNull(),
  installation_id: text('installation_id').notNull(),
  reminder_id: text('reminder_id').notNull(),
  record_id: text('record_id').notNull(),
  record_date: date('record_date', { mode: 'string' }).notNull(),
  user_id: text('user_id').notNull(),
  /** The day it was where the person is. */
  told_on: date('told_on', { mode: 'string' }).notNull(),
  created_at: timestamp('created_at').defaultNow().notNull(),
}, (t) => [primaryKey({ columns: [t.reminder_id, t.record_id, t.record_date, t.user_id] })]);

export type AppDateReminderRow = typeof appDateReminders.$inferSelect;
