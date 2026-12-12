// Files in drives in the workspace export (lib/drive-files.ts). A drive
// file's bytes are an ordinary `files` row per version, exported with the
// other attachments (attachments.ts), which asks exportedDriveFileVersionSql
// before any other rule; these datasets name them: each file with its drive,
// folder and name, and each version with its number and files row.
//
// What they hold, as the API shows it (routes/drive-files.ts):
// - the whole workspace: every live file in a live drive, with all its
//   versions;
// - one person: the live files of the drives they can view, with the
//   current version; older versions only on drives they can edit, and never
//   for a guest, whatever their role (G2, as a document's history).
// Nothing in a drive's trash or a deleted drive is in either. A file's
// folder is named only while it is live (else the file is at the drive root,
// as the drive shows it). Who uploaded a file or version only for the whole
// workspace and for an editor who isn't a guest, as the version list shows it.
//
// Like the access check, this module imports no database module: the export
// runs on its own snapshot.
import { sql, type SQL } from 'drizzle-orm';
import { visibleDriveIdSql } from '../document-access-sql.js';
import { isGuestRole } from '../people-visibility-sql.js';
import { col, type Dataset } from './datasets.js';
import { memberId, workspaceAuthor, type ExportContext } from './scope.js';

function guest(ctx: ExportContext): boolean {
  return ctx.scope.kind === 'member' && isGuestRole(ctx.scope.role);
}

/** A live drive file (`ref`, a drive_files id) in a live drive that the export holds, its current version only (`historyRef` false) or any. */
function exportedDriveFileSql(ctx: ExportContext, ref: SQL, history: boolean): SQL {
  const userId = memberId(ctx);
  if (userId && history && guest(ctx)) return sql`false`;
  return sql`EXISTS (SELECT 1 FROM drive_files exported_file
    JOIN drives exported_home ON exported_home.id = exported_file.drive_id AND exported_home.org_id = exported_file.org_id
    WHERE exported_file.id = ${ref} AND exported_file.org_id = ${ctx.orgId} AND exported_file.is_deleted = false
      AND exported_home.is_deleted = false
      ${userId ? sql`AND ${visibleDriveIdSql(userId, ctx.orgId, col('exported_file.drive_id'), history ? 'edit' : 'view')}` : sql``})`;
}

/** True when `fileRef` (a files id) is some drive file's version. */
export function isDriveFileVersionSql(orgId: string, fileRef: SQL): SQL {
  return sql`EXISTS (SELECT 1 FROM drive_file_versions any_version WHERE any_version.org_id = ${orgId} AND any_version.file_id = ${fileRef})`;
}

/**
 * True when `fileRef` (a files id) is a drive file's version the export
 * holds: the current version of a file it holds, or an older one where it
 * holds the file's history. Decided before any other rule, and alone.
 */
export function exportedDriveFileVersionSql(ctx: ExportContext, fileRef: SQL): SQL {
  return sql`EXISTS (SELECT 1 FROM drive_file_versions exported_version
    JOIN drive_files version_file ON version_file.id = exported_version.drive_file_id AND version_file.org_id = exported_version.org_id
    WHERE exported_version.org_id = ${ctx.orgId} AND exported_version.file_id = ${fileRef}
      AND CASE WHEN version_file.current_file_id = exported_version.file_id
        THEN ${exportedDriveFileSql(ctx, col('version_file.id'), false)}
        ELSE ${exportedDriveFileSql(ctx, col('version_file.id'), true)} END)`;
}

/** Who uploaded (`userRef`): for the whole workspace, and for an editor of the drive (`driveRef`) who isn't a guest. */
function uploaderSql(ctx: ExportContext, driveRef: SQL, userRef: SQL): SQL {
  const userId = memberId(ctx);
  if (!userId) return workspaceAuthor(ctx, userRef);
  if (guest(ctx)) return sql`NULL::text`;
  return sql`CASE WHEN ${visibleDriveIdSql(userId, ctx.orgId, driveRef, 'edit')} THEN ${workspaceAuthor(ctx, userRef)} END`;
}

export const DRIVE_FILES: readonly Dataset[] = [
  {
    path: 'data/drive_files.jsonl',
    query: (ctx) => sql`SELECT export_file.id, export_file.drive_id,
        CASE WHEN EXISTS (SELECT 1 FROM doc_folders file_folder WHERE file_folder.id = export_file.folder_id
            AND file_folder.org_id = ${ctx.orgId} AND file_folder.drive_id = export_file.drive_id AND file_folder.is_deleted = false)
          THEN export_file.folder_id END AS folder_id,
        export_file.name, export_file.current_file_id,
        ${uploaderSql(ctx, col('export_file.drive_id'), col('export_file.created_by'))} AS created_by,
        export_file.created_at, export_file.updated_at
      FROM drive_files export_file
      WHERE export_file.org_id = ${ctx.orgId} AND ${exportedDriveFileSql(ctx, col('export_file.id'), false)}
      ORDER BY export_file.drive_id, export_file.name, export_file.id`,
  },
  {
    path: 'data/drive_file_versions.jsonl',
    query: (ctx) => sql`SELECT export_version.id, export_version.drive_file_id, export_version.version_number, export_version.file_id,
        ${uploaderSql(ctx, col('version_owner.drive_id'), col('export_version.created_by'))} AS created_by,
        export_version.created_at
      FROM drive_file_versions export_version
      JOIN drive_files version_owner ON version_owner.id = export_version.drive_file_id AND version_owner.org_id = export_version.org_id
      WHERE export_version.org_id = ${ctx.orgId} AND ${exportedDriveFileVersionSql(ctx, col('export_version.file_id'))}
      ORDER BY export_version.drive_file_id, export_version.version_number`,
  },
];
