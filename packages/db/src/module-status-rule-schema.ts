import { boolean, index, pgTable, text, timestamp } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';

/** Status rules for app records: when a record's `trigger_field_key` changes
 * to `to_value`, set `target_field_key` to the assignee (`assign_to`) or to
 * today's date (`set_date_today`). Managed by workspace owners and admins and
 * applied inside the record update that triggered them
 * (apps/api/src/lib/module-status-rules.ts). Created by upgrade
 * 0.3.0-preview.165 on both fresh installs and upgrades, so it is exported as
 * `@deft/db/module-status-rules` rather than from schema.ts. The upgrade also
 * holds the foreign keys: (`org_id`, `installation_id`) to module_installations
 * (cascade) and (`org_id`, `assignee_user_id`) to org_members (set
 * `assignee_user_id` null), plus the action and soft-delete checks. */
export const moduleStatusRules = pgTable('module_status_rules', {
  id: text('id').primaryKey().$defaultFn(() => crypto.randomUUID()),
  org_id: text('org_id').notNull(),
  installation_id: text('installation_id').notNull(),
  collection_key: text('collection_key').notNull(),
  trigger_field_key: text('trigger_field_key').notNull(),
  to_value: text('to_value').notNull(),
  action: text('action').$type<'assign_to' | 'set_date_today'>().notNull(),
  target_field_key: text('target_field_key').notNull(),
  assignee_user_id: text('assignee_user_id'),
  only_if_empty: boolean('only_if_empty').default(false).notNull(),
  is_enabled: boolean('is_enabled').default(true).notNull(),
  is_deleted: boolean('is_deleted').default(false).notNull(),
  deleted_at: timestamp('deleted_at'),
  created_at: timestamp('created_at').defaultNow().notNull(),
  updated_at: timestamp('updated_at').defaultNow().notNull().$onUpdate(() => new Date()),
}, (t) => [
  index('module_status_rules_collection_idx')
    .on(t.org_id, t.installation_id, t.collection_key)
    .where(sql`${t.is_deleted} = false`),
]);
