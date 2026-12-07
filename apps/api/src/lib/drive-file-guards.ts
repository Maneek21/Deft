// A drive file's bytes are a `files` row on no message, task or document,
// uploaded by someone: exactly what the older claim paths take for a
// person's own unattached upload. Every one of them (posting or scheduling
// a message with it, an agent's image in a document, deleting an unattached
// upload, the staged sweeper) adds this condition, so a version of a drive
// file is never pulled into a chat, a task or a document, nor deleted
// outside the drive's own trash (lib/drive-files.ts). Its drive alone
// decides who reads it (lib/attachment-access.ts).
import { sql, type SQL, type Column } from 'drizzle-orm';

/** True for a files row (`fileId` in `orgId`, values or columns) that is no drive file's version. */
export function notADriveFileSql(fileId: SQL | Column, orgId: SQL | Column): SQL {
  return sql`NOT EXISTS (SELECT 1 FROM drive_file_versions drive_version
    WHERE drive_version.org_id = ${orgId} AND drive_version.file_id = ${fileId})`;
}
