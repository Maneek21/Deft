import { boolean, date, integer, pgTable, text, timestamp } from 'drizzle-orm/pg-core';

/** Whether Defty may search the web in a workspace, one row per workspace; no
 * row means off. Created by upgrade 0.3.0-preview.172.21 on both fresh
 * installs and upgrades, so it is exported as `@deft/db/web-search` rather
 * than from schema.ts. The upgrade also holds the CHECKs. See
 * apps/api/src/lib/web-search.ts. */
export const workspaceWebSearch = pgTable('workspace_web_search', {
  org_id: text('org_id').primaryKey(),
  enabled: boolean('enabled').default(false).notNull(),
  api_key_encrypted: text('api_key_encrypted'),
  /** The last day it searched, in the workspace's time zone, and how often. */
  used_on: date('used_on', { mode: 'string' }),
  used_count: integer('used_count').default(0).notNull(),
  created_at: timestamp('created_at').defaultNow().notNull(),
  updated_at: timestamp('updated_at').defaultNow().notNull().$onUpdate(() => new Date()),
});
