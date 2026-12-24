import { index, integer, pgTable, text, timestamp } from 'drizzle-orm/pg-core';

/** A hosted workspace's emails to a person. The row belongs to the account
 * (the `users` row), like two-step verification, so it carries `user_id` and
 * no `org_id`. Created by upgrade 0.3.0-preview.172.1 on both fresh installs
 * and upgrades, so it is exported as `@deft/db/account-mail` rather than from
 * schema.ts. */
export const userMail = pgTable('user_mail', {
  user_id: text('user_id').primaryKey(),
  /** The exact address confirmed. It counts only while it is the account's address. */
  confirmed_email: text('confirmed_email'),
  confirmed_at: timestamp('confirmed_at', { withTimezone: true }),
  /** Set while "Email me about messages I missed" is off. */
  missed_off_at: timestamp('missed_off_at', { withTimezone: true }),
  /** When the person last used the app; compared with message times, so without a zone like them. */
  last_used_at: timestamp('last_used_at'),
  /** The last email about missed messages: when it was asked for, when it was last tried, and when the hosting service answered. */
  missed_asked_at: timestamp('missed_asked_at', { withTimezone: true }),
  missed_tried_at: timestamp('missed_tried_at', { withTimezone: true }),
  missed_answered_at: timestamp('missed_answered_at', { withTimezone: true }),
  created_at: timestamp('created_at').defaultNow().notNull(),
  updated_at: timestamp('updated_at').defaultNow().notNull().$onUpdate(() => new Date()),
});

/** What an emailed one-time link may do. The link itself is never stored. */
export const userMailLinks = pgTable('user_mail_links', {
  id: text('id').primaryKey(),
  org_id: text('org_id').notNull(),
  user_id: text('user_id').notNull(),
  kind: text('kind').$type<'confirm' | 'password_reset'>().notNull(),
  /** The address, password generation and role the link was made for. */
  email: text('email').notNull(),
  password_version: integer('password_version').notNull(),
  role: text('role').notNull(),
  expires_at: timestamp('expires_at', { withTimezone: true }).notNull(),
  used_at: timestamp('used_at', { withTimezone: true }),
  created_at: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => [index('user_mail_links_user_kind_created_idx').on(t.user_id, t.kind, t.created_at)]);
