/**
 * What a workspace's stored files take, by kind, from the database (Settings,
 * Storage). Only sums leave this module: private drives and rooms exist that
 * an owner or admin may not open, so it reads no name and answers none.
 *
 * Each stored file (a `files` row) is counted once, under the first kind that
 * fits: a drive file's version (in the trash, the newest, or an older one), a
 * file on a message, task, document or note, or other (not attached yet).
 * Clips have their own table; a deleted clip's recording stays on disk and
 * counts too.
 *
 * The sums read every file of the workspace, so they are kept for a minute and
 * requests at the same time share one run. Callers check the role first
 * (routes/storage.ts).
 */
import { sql } from 'drizzle-orm';
import { db } from './db.js';

export const STORAGE_KINDS = ['drive_files', 'older_versions', 'trash', 'attachments', 'clips', 'other'] as const;
export type StorageSums = Record<(typeof STORAGE_KINDS)[number], number>;

const KEEP_MS = 60_000;
const kept = new Map<string, { at: number; sums: Promise<StorageSums> }>();
let runs = 0;

/** Test seams only: how many times the sums ran, and forgetting the kept ones. */
export const storageSumRuns = (): number => runs;
export function _resetStorageSumsForTest(): void { kept.clear(); }

/** One statement, one pass over the files. */
function storageSumsQuery(orgId: string) {
  return sql`
    SELECT CASE
        WHEN version.file_id IS NOT NULL THEN CASE
          WHEN item.is_deleted OR drive.is_deleted THEN 'trash'
          WHEN item.current_file_id = file.id THEN 'drive_files'
          ELSE 'older_versions' END
        WHEN file.message_id IS NOT NULL OR file.task_id IS NOT NULL OR attached.file_id IS NOT NULL THEN 'attachments'
        ELSE 'other' END AS kind,
      sum(file.size_bytes::bigint) AS bytes
    FROM files file
    LEFT JOIN drive_file_versions version ON version.org_id = file.org_id AND version.file_id = file.id
    LEFT JOIN drive_files item ON item.org_id = version.org_id AND item.id = version.drive_file_id
    LEFT JOIN drives drive ON drive.org_id = item.org_id AND drive.id = item.drive_id
    LEFT JOIN (
      SELECT file_id FROM message_attachments WHERE org_id = ${orgId}
      UNION SELECT file_id FROM task_attachments WHERE org_id = ${orgId}
      UNION SELECT file_id FROM document_attachments WHERE org_id = ${orgId}
      UNION SELECT file_id FROM note_files WHERE org_id = ${orgId}
    ) attached ON attached.file_id = file.id
    WHERE file.org_id = ${orgId}
    GROUP BY 1
    UNION ALL
    SELECT 'clips', coalesce(sum(file_size::bigint), 0) FROM clips WHERE org_id = ${orgId}`;
}

async function readSums(orgId: string): Promise<StorageSums> {
  runs += 1;
  const { rows } = await db.execute(storageSumsQuery(orgId));
  const sums = Object.fromEntries(STORAGE_KINDS.map((kind) => [kind, 0])) as StorageSums;
  for (const row of rows as Array<{ kind: keyof StorageSums; bytes: string | number }>) sums[row.kind] = Number(row.bytes);
  return sums;
}

export function storageSums(orgId: string, now = Date.now()): Promise<StorageSums> {
  for (const [id, entry] of kept) if (now - entry.at >= KEEP_MS) kept.delete(id);
  const found = kept.get(orgId);
  if (found) return found.sums;
  const entry = { at: now, sums: readSums(orgId) };
  kept.set(orgId, entry);
  // A failed run is not kept.
  entry.sums.catch(() => { if (kept.get(orgId) === entry) kept.delete(orgId); });
  return entry.sums;
}
