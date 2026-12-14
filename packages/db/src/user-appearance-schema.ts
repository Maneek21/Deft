import { integer, pgTable, text, timestamp } from 'drizzle-orm/pg-core';

/** A person's chosen mode and highlight. It belongs to the account (the
 * `users` row), like two-step verification, so it carries `user_id` and no
 * `org_id`. Created by upgrade 0.3.0-preview.170 on both fresh installs and
 * upgrades, so it is exported as `@deft/db/user-appearance` rather than from
 * schema.ts.
 *
 * `mode` and `accent` are null until chosen. The database holds no list of
 * allowed values: they are checked when written and again when read. Every
 * save adds one to `rev`, so a save that names an old `rev` can be refused. */
export const userAppearance = pgTable('user_appearance', {
  user_id: text('user_id').primaryKey(),
  mode: text('mode'),
  accent: text('accent'),
  rev: integer('rev').default(1).notNull(),
  created_at: timestamp('created_at').defaultNow().notNull(),
  updated_at: timestamp('updated_at').defaultNow().notNull().$onUpdate(() => new Date()),
});
