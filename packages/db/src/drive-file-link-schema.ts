import { boolean, index, integer, pgTable, text, timestamp, unique } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';

/** Download links for files in drives, and the workspace's switch for them
 * (upgrade 0.3.0-preview.172.9). Created by that upgrade on both fresh
 * installs and upgrades, so they are exported as `@deft/db/drive-file-links`
 * rather than from schema.ts. The upgrade also holds what this mirror leaves
 * out: the org-qualified file and version keys (a link goes with its file),
 * the CHECKs, and the triggers that keep people in the workspace and the
 * version one of the file's own. See apps/api/src/lib/drive-file-links.ts. */
export const driveFileLinks = pgTable('drive_file_links', {
  id: text('id').primaryKey().$defaultFn(() => crypto.randomUUID()),
  org_id: text('org_id').notNull(),
  drive_file_id: text('drive_file_id').notNull(),
  /** The files row of the one version the link gives. */
  file_id: text('file_id').notNull(),
  token_hash: text('token_hash').notNull(),
  token_encrypted: text('token_encrypted'),
  created_by: text('created_by').notNull(),
  expires_at: timestamp('expires_at').notNull(),
  download_count: integer('download_count').default(0).notNull(),
  last_downloaded_at: timestamp('last_downloaded_at'),
  turned_off_at: timestamp('turned_off_at'),
  turned_off_by: text('turned_off_by'),
  /** Set when its maker left: the drive its file was in then. Null while the link hangs on its maker. */
  kept_in_drive_id: text('kept_in_drive_id'),
  created_at: timestamp('created_at').defaultNow().notNull(),
  updated_at: timestamp('updated_at').defaultNow().notNull().$onUpdate(() => new Date()),
}, (t) => [
  unique('drive_file_links_token_hash_key').on(t.token_hash),
  index('drive_file_links_file_idx').on(t.org_id, t.drive_file_id),
  index('drive_file_links_version_idx').on(t.org_id, t.file_id),
  index('drive_file_links_org_created_idx').on(t.org_id, t.created_at.desc(), t.id.desc()).where(sql`turned_off_at IS NULL`),
]);

/** Whether a workspace's download links work. No row: they do. */
export const driveFileLinkSettings = pgTable('drive_file_link_settings', {
  org_id: text('org_id').primaryKey(),
  enabled: boolean('enabled').notNull(),
  updated_by: text('updated_by').notNull(),
  updated_at: timestamp('updated_at').defaultNow().notNull().$onUpdate(() => new Date()),
  created_at: timestamp('created_at').defaultNow().notNull(),
});
