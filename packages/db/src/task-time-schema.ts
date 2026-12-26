import { boolean, date, index, integer, pgTable, text, timestamp } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';

/** Hours people write down on tasks (upgrade 0.3.0-preview.172.13). Created by
 * that upgrade on both fresh installs and upgrades, so the table is exported as
 * `@deft/db/task-time` rather than from schema.ts. The upgrade also holds what
 * this mirror leaves out: the foreign keys, the CHECKs, and the trigger that
 * keeps the task and the person in the entry's workspace.
 * See apps/api/src/lib/task-time.ts for who may see an entry. */
export const taskTimeEntries = pgTable('task_time_entries', {
  id: text('id').primaryKey().$defaultFn(() => crypto.randomUUID()),
  org_id: text('org_id').notNull(),
  task_id: text('task_id').notNull(),
  user_id: text('user_id').notNull(),
  /** A calendar date where the person was (`YYYY-MM-DD`). */
  day: date('day', { mode: 'string' }).notNull(),
  minutes: integer('minutes').notNull(),
  note: text('note'),
  is_deleted: boolean('is_deleted').default(false).notNull(),
  created_at: timestamp('created_at').defaultNow().notNull(),
  updated_at: timestamp('updated_at').defaultNow().notNull().$onUpdate(() => new Date()),
}, (t) => [
  index('task_time_entries_org_day_idx').on(t.org_id, t.day.desc(), t.created_at.desc(), t.id.desc()).where(sql`is_deleted = false`),
  index('task_time_entries_org_user_day_idx').on(t.org_id, t.user_id, t.day.desc()).where(sql`is_deleted = false`),
  index('task_time_entries_task_idx').on(t.task_id),
]);

export type TaskTimeEntryRow = typeof taskTimeEntries.$inferSelect;
