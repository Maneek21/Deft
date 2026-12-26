import { sql } from 'drizzle-orm';
import { index, pgTable, text, timestamp } from 'drizzle-orm/pg-core';

/** Updates on how a project is doing (upgrade 0.3.0-preview.172.12). Created
 * by that upgrade on both fresh installs and upgrades, so the table is
 * exported as `@deft/db/project-updates` rather than from schema.ts. The
 * upgrade also holds what this mirror leaves out: the foreign keys, the
 * CHECKs, and the trigger that keeps the project and the people in the
 * update's workspace. */
export const projectUpdates = pgTable('project_updates', {
  id: text('id').primaryKey().$defaultFn(() => crypto.randomUUID()),
  org_id: text('org_id').notNull(),
  project_id: text('project_id').notNull(),
  author_id: text('author_id').notNull(),
  health: text('health').$type<'on_track' | 'at_risk' | 'off_track'>().notNull(),
  /** Rich text as a task comment stores it; empty when there is none. */
  note: text('note').default('').notNull(),
  edited_at: timestamp('edited_at'),
  deleted_at: timestamp('deleted_at'),
  deleted_by: text('deleted_by'),
  created_at: timestamp('created_at').defaultNow().notNull(),
  updated_at: timestamp('updated_at').defaultNow().notNull().$onUpdate(() => new Date()),
}, (t) => [index('project_updates_project_idx').on(t.org_id, t.project_id, t.created_at.desc(), t.id.desc()).where(sql`${t.deleted_at} IS NULL`)]);

export type ProjectUpdateRow = typeof projectUpdates.$inferSelect;
