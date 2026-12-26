import { pgTable, text, timestamp } from 'drizzle-orm/pg-core';

/**
 * The columns of web_sessions a renewal reads and writes, with the one upgrade
 * 0.3.0-preview.171.3 adds: `refresh_rotated_at`, when refresh_token_hash was
 * last replaced. Null: never, or not since the upgrade.
 *
 * Kept outside schema.ts: the fresh bootstrap pushes that file as schema 117,
 * whose catalog must stay exactly as reviewed. The upgrade adds the column on
 * both fresh installs and upgraded databases.
 */
export const webSessionRenewals = pgTable('web_sessions', {
  id: text('id').primaryKey(),
  user_id: text('user_id').notNull(),
  org_id: text('org_id').notNull(),
  refresh_token_hash: text('refresh_token_hash').notNull(),
  refresh_rotated_at: timestamp('refresh_rotated_at', { withTimezone: true }),
});
