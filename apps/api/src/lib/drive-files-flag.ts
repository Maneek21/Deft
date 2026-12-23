// The switch for files in drives (DEFT_DRIVE_FILES_ENABLED), with the same
// semantics as Sheets' DEFT_SHEETS_ENABLED, in every environment (production
// included):
//   - 'false' | '0' -> off (the off switch)
//   - 'true' | '1'  -> on
//   - anything else, or unset -> on
// Files in drives are part of the launch scope, so a server that sets nothing
// has them; set 'false' to switch them off.
// Off: every /api/drive-files route except GET /capabilities answers 404, the
// drive branch of lib/attachment-access.ts lets nobody read a drive file's
// bytes, the drive page shows no files and no Upload, search lists no files,
// and the trash purge doesn't run. Rows and bytes already stored are left as they are.

/** True when files in drives are switched on for this process. */
export function driveFilesEnabled(): boolean {
  const raw = process.env.DEFT_DRIVE_FILES_ENABLED?.trim().toLowerCase();
  if (raw === 'true' || raw === '1') return true;
  if (raw === 'false' || raw === '0') return false;
  return true;
}
