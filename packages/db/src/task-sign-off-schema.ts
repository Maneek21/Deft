import { sql } from 'drizzle-orm';
import { index, pgTable, text, timestamp, uniqueIndex } from 'drizzle-orm/pg-core';

/** Sign-offs of tasks (upgrade 0.3.0-preview.172.11). Created by that upgrade
 * on both fresh installs and upgrades, so the table is exported as
 * `@deft/db/task-sign-offs` rather than from schema.ts. The upgrade also holds
 * what this mirror leaves out: the foreign keys, the CHECKs, and the trigger
 * that keeps the people and the file in the task's workspace. */
export const taskSignOffs = pgTable('task_sign_offs', {
  id: text('id').primaryKey().$defaultFn(() => crypto.randomUUID()),
  org_id: text('org_id').notNull(),
  task_id: text('task_id').notNull(),
  asked_by: text('asked_by').notNull(),
  person_id: text('person_id').notNull(),
  /** The file asked about, and its name then. Without one it is the title and description. */
  file_id: text('file_id'),
  file_name: text('file_name'),
  /** Exactly what was asked about: the id of the file, or a hash of the title and description. */
  version: text('version').notNull(),
  note: text('note'),
  status: text('status').$type<'waiting' | 'signed_off' | 'changes_wanted' | 'taken_back' | 'replaced'>().default('waiting').notNull(),
  /** What should change; only with `changes_wanted`. */
  comment: text('comment'),
  /** When it was answered, taken back or replaced. */
  closed_at: timestamp('closed_at'),
  created_at: timestamp('created_at').defaultNow().notNull(),
  updated_at: timestamp('updated_at').defaultNow().notNull().$onUpdate(() => new Date()),
}, (t) => [
  uniqueIndex('task_sign_offs_one_waiting_idx').on(t.task_id).where(sql`status = 'waiting'`),
  index('task_sign_offs_task_idx').on(t.org_id, t.task_id, t.created_at.desc()),
]);
