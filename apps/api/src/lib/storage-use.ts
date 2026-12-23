/**
 * What a workspace's stored files take, by kind, from the database (Settings,
 * Storage). Only sums leave this module: private drives and rooms exist that
 * an owner or admin may not open, so it reads no name and answers none.
 *
 * Each stored file (a `files` row) is counted once, under the first kind that
 * fits: a drive file's version (in the trash, the newest, or an older one), a
 * file on a message, task, document or note, or other (not attached yet).
 * Clips have their own table; a deleted clip's recording stays on disk and
 * counts too. So do the zips people made of their own data (member-exports.ts).
 * The copies of documents kept with links outside
 * (lib/document-outside-links.ts) count with "other"; their images are files
 * of the documents and are counted there.
 *
 * The sums read every file of the workspace, so they are kept for a minute and
 * requests at the same time share one run. Callers check the role first
 * (routes/storage.ts).
 */
import { sql } from 'drizzle-orm';
import { db } from './db.js';

export const STORAGE_KINDS = ['drive_files', 'older_versions', 'trash', 'attachments', 'clips', 'downloads', 'other'] as const;
type StorageKind = (typeof STORAGE_KINDS)[number];
export type StorageSums = Record<StorageKind, number>;

const KEEP_MS = 60_000;
const kept = new Map<string, { at: number; sums: Promise<StorageSums> }>();
let runs = 0;

/** Test seams only: how many times the sums ran, and forgetting the kept ones. */
export const storageSumRuns = (): number => runs;
export function _resetStorageSumsForTest(): void { kept.clear(); }

/**
 * One statement, one pass over the files, one row with a column per kind. Each
 * EXISTS becomes a hash of that table's file ids (or an index lookup once the
 * table is too large for one): joining a UNION of the four sorts them on disk
 * first and takes more than twice as long. OFFSET 0 keeps `kind` from being
 * worked out again for each sum.
 */
function storageSumsQuery(orgId: string) {
  const attachedBy = (table: string) => sql`EXISTS (SELECT 1 FROM ${sql.identifier(table)} link WHERE link.org_id = ${orgId} AND link.file_id = file.id)`;
  const sumOf = (kind: StorageKind) => sql`coalesce(sum(size_bytes) FILTER (WHERE kind = ${kind}), 0) AS ${sql.identifier(kind)}`;
  return sql`
    SELECT ${sql.join(STORAGE_KINDS.filter((kind) => kind !== 'clips' && kind !== 'downloads').map(sumOf), sql`, `)},
      (SELECT coalesce(sum(file_size), 0) FROM clips WHERE org_id = ${orgId}) AS clips,
      (SELECT coalesce(sum(size_bytes), 0) FROM member_exports WHERE org_id = ${orgId} AND status = 'ready') AS downloads,
      (SELECT coalesce(sum(copy_bytes), 0) FROM document_outside_links WHERE org_id = ${orgId}) AS document_copies
    FROM (
      SELECT file.size_bytes, CASE
          WHEN version.file_id IS NOT NULL THEN CASE
            WHEN item.is_deleted OR drive.is_deleted THEN 'trash'
            WHEN item.current_file_id = file.id THEN 'drive_files'
            ELSE 'older_versions' END
          WHEN file.message_id IS NOT NULL OR file.task_id IS NOT NULL
            OR ${sql.join(['message_attachments', 'task_attachments', 'document_attachments', 'note_files'].map(attachedBy), sql` OR `)} THEN 'attachments'
          ELSE 'other' END AS kind
      FROM files file
      LEFT JOIN drive_file_versions version ON version.org_id = file.org_id AND version.file_id = file.id
      LEFT JOIN drive_files item ON item.org_id = version.org_id AND item.id = version.drive_file_id
      LEFT JOIN drives drive ON drive.org_id = item.org_id AND drive.id = item.drive_id
      WHERE file.org_id = ${orgId}
      OFFSET 0
    ) stored`;
}

async function readSums(orgId: string): Promise<StorageSums> {
  runs += 1;
  const { rows: [row] } = await db.execute<Record<StorageKind | 'document_copies', string>>(storageSumsQuery(orgId));
  const sums = Object.fromEntries(STORAGE_KINDS.map((kind) => [kind, Number(row![kind])])) as StorageSums;
  return { ...sums, other: sums.other + Number(row!.document_copies) };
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
