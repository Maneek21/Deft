import { sql } from 'drizzle-orm';
import { bigint, boolean, index, pgTable, text, timestamp, uniqueIndex } from 'drizzle-orm/pg-core';

const at = (name: string) => timestamp(name, { withTimezone: true });

/** A person's own downloads of what they can see, and the workspace's switch
 * for them (upgrade 0.3.0-preview.172.19). Created by that upgrade on both
 * fresh installs and upgrades, so they are exported as
 * `@deft/db/member-exports` rather than from schema.ts. The upgrade also holds
 * what this mirror leaves out: the foreign keys, the CHECKs, and the triggers
 * that keep the person in the workspace. See apps/api/src/lib/member-exports.ts. */
export const memberExports = pgTable('member_exports', {
  id: text('id').primaryKey().$defaultFn(() => crypto.randomUUID()),
  org_id: text('org_id').notNull(),
  user_id: text('user_id').notNull(),
  status: text('status').$type<'waiting' | 'working' | 'ready' | 'failed' | 'deleted'>().default('waiting').notNull(),
  failure: text('failure'),
  deleted_reason: text('deleted_reason'),
  size_bytes: bigint('size_bytes', { mode: 'number' }),
  started_at: at('started_at'),
  ready_at: at('ready_at'),
  expires_at: at('expires_at'),
  /** When the person last got the whole file. */
  downloaded_at: at('downloaded_at'),
  /** When it failed or its file was deleted. */
  ended_at: at('ended_at'),
  created_at: at('created_at').defaultNow().notNull(),
  updated_at: at('updated_at').defaultNow().notNull().$onUpdate(() => new Date()),
}, (t) => [
  uniqueIndex('member_exports_one_working_idx').on(t.status).where(sql`status = 'working'`),
  uniqueIndex('member_exports_one_under_way_idx').on(t.org_id, t.user_id).where(sql`status IN ('waiting', 'working')`),
  index('member_exports_person_created_idx').on(t.org_id, t.user_id, t.created_at.desc()),
  index('member_exports_live_idx').on(t.created_at).where(sql`status IN ('waiting', 'working', 'ready')`),
]);

/** Whether members can download what they can see. No row: they can. */
export const memberExportSettings = pgTable('member_export_settings', {
  org_id: text('org_id').primaryKey(),
  enabled: boolean('enabled').notNull(),
  updated_by: text('updated_by').notNull(),
  created_at: at('created_at').defaultNow().notNull(),
  updated_at: at('updated_at').defaultNow().notNull().$onUpdate(() => new Date()),
});
