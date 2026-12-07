import { boolean, index, integer, pgTable, text, timestamp, unique } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';

/** Files in drives and their versions (upgrade 0.3.0-preview.160). Created
 * by that upgrade on both fresh installs and upgrades, so they are exported
 * as `@deft/db/drive-files` rather than from schema.ts. The upgrade also
 * holds what this mirror leaves out: the org-qualified keys to drives,
 * doc_folders (same drive) and files, and the CHECKs. A drive file has no
 * access of its own: its drive's role decides (apps/api/src/lib/drive-files.ts). */

const id = () => text('id').primaryKey().$defaultFn(() => crypto.randomUUID());
const createdAt = () => timestamp('created_at').defaultNow().notNull();

/** A file at a drive's root or in one of its folders. `current_file_id` is
 * the files row of its newest version. Deleted: in the drive's trash. */
export const driveFiles = pgTable('drive_files', {
  id: id(),
  org_id: text('org_id').notNull(),
  drive_id: text('drive_id').notNull(),
  folder_id: text('folder_id'),
  name: text('name').notNull(),
  current_file_id: text('current_file_id').notNull(),
  version_count: integer('version_count').default(1).notNull(),
  created_by: text('created_by'),
  updated_by: text('updated_by'),
  is_deleted: boolean('is_deleted').default(false).notNull(),
  deleted_at: timestamp('deleted_at'),
  deleted_by: text('deleted_by'),
  created_at: createdAt(),
  updated_at: timestamp('updated_at').defaultNow().notNull().$onUpdate(() => new Date()),
}, (t) => [
  unique('drive_files_org_id_id_key').on(t.org_id, t.id),
  index('drive_files_org_drive_live_idx').on(t.org_id, t.drive_id).where(sql`NOT is_deleted`),
  index('drive_files_org_drive_trash_idx').on(t.org_id, t.drive_id, t.deleted_at).where(sql`is_deleted`),
  index('drive_files_current_file_idx').on(t.current_file_id),
]);

/** One version of a drive file: its bytes (a files row of this version only) and its number from 1. Never updated. */
export const driveFileVersions = pgTable('drive_file_versions', {
  id: id(),
  org_id: text('org_id').notNull(),
  drive_file_id: text('drive_file_id').notNull(),
  file_id: text('file_id').notNull(),
  version_number: integer('version_number').notNull(),
  created_by: text('created_by'),
  created_at: createdAt(),
}, (t) => [
  unique('drive_file_versions_number_key').on(t.drive_file_id, t.version_number),
  unique('drive_file_versions_file_key').on(t.org_id, t.file_id),
  index('drive_file_versions_file_idx').on(t.file_id),
]);

/** A person's star on a drive file (upgrade 0.3.0-preview.163). It gives no
 * access: a starred file is listed only while its drive lets them view it.
 * The upgrade holds the org-qualified file key (deleted with the file) and
 * the workspace check on `user_id`. */
export const driveFileFavorites = pgTable('drive_file_favorites', {
  id: id(),
  org_id: text('org_id').notNull(),
  user_id: text('user_id').notNull(),
  drive_file_id: text('drive_file_id').notNull(),
  created_at: createdAt(),
}, (t) => [
  unique('drive_file_favorites_user_file_key').on(t.user_id, t.drive_file_id),
]);

export type DriveFileRow = typeof driveFiles.$inferSelect;
export type DriveFileVersionRow = typeof driveFileVersions.$inferSelect;
export type DriveFileFavoriteRow = typeof driveFileFavorites.$inferSelect;
