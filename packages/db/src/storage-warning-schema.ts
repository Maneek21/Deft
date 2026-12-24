import { boolean, pgTable, text, timestamp } from 'drizzle-orm/pg-core';

/** Whether a workspace's files were last seen above the point where its owners
 * and admins are told that storage is nearly used, one row per workspace; no
 * row means never. Created by upgrade 0.3.0-preview.172.3 on both fresh
 * installs and upgrades, so it is exported as `@deft/db/storage-warnings`
 * rather than from schema.ts. See apps/api/src/lib/workspace-limit-notice.ts. */
export const workspaceStorageWarnings = pgTable('workspace_storage_warnings', {
  org_id: text('org_id').primaryKey(),
  is_above: boolean('is_above').notNull(),
  created_at: timestamp('created_at').defaultNow().notNull(),
  updated_at: timestamp('updated_at').defaultNow().notNull().$onUpdate(() => new Date()),
});
