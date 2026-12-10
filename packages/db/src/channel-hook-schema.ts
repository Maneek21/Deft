import { index, pgTable, text, timestamp, unique } from 'drizzle-orm/pg-core';

/** Incoming channel webhooks (upgrade 0.3.0-preview.166). Created by that
 * upgrade on both fresh installs and upgrades, so the table is exported as
 * `@deft/db/channel-hooks` rather than from schema.ts. The upgrade also holds
 * what this mirror leaves out: the org-qualified channel key (deleting the
 * channel removes its hooks), the CHECKs, and the trigger that keeps the
 * creator and revoker in the workspace and the sender a system user outside
 * every workspace. The token itself is never stored; see
 * apps/api/src/lib/channel-hooks.ts. */
export const channelHooks = pgTable('channel_hooks', {
  id: text('id').primaryKey().$defaultFn(() => crypto.randomUUID()),
  org_id: text('org_id').notNull(),
  space_id: text('space_id').notNull(),
  name: text('name').notNull(),
  sender_user_id: text('sender_user_id').notNull(),
  token_hash: text('token_hash').notNull(),
  token_last4: text('token_last4').notNull(),
  created_by: text('created_by').notNull(),
  last_used_at: timestamp('last_used_at'),
  revoked_at: timestamp('revoked_at'),
  revoked_by: text('revoked_by'),
  created_at: timestamp('created_at').defaultNow().notNull(),
  updated_at: timestamp('updated_at').defaultNow().notNull().$onUpdate(() => new Date()),
}, (t) => [
  unique('channel_hooks_token_hash_key').on(t.token_hash),
  unique('channel_hooks_sender_key').on(t.sender_user_id),
  index('channel_hooks_org_space_idx').on(t.org_id, t.space_id),
]);

export type ChannelHookRow = typeof channelHooks.$inferSelect;
