// Document import orchestrator (Markdown, HTML, Word .docx, and a .zip of them,
// such as a Notion export or files downloaded from Google Drive)
// for Lane IMPEX.
//
// Security, memory, and DB invariants (folded from 3-seat design council):
// - Temp staging lives on the uploads volume (`<uploads>/.import-tmp/<uuid>`),
//   never RAM-backed `/tmp`, reserved through `reserveStorage`, deleted in
//   `finally`, and swept when the API starts normally (`sweepStaleImportTempDirs`).
// - Pre-checks active membership and target drive edit access (before folder
//   check) BEFORE reading a single byte of the upload stream, without eagerly
//   creating My drive.
// - Streams request body directly to disk with chunk-idle (15s) and overall
//   (90s) deadlines, request abort propagation, and hard byte caps inside the
//   upload slot, releasing the upload slot before acquiring the shared
//   processing slot.
// - All untrusted parsing, ZIP validation, mammoth conversion, HTML/JSON
//   sanitization, Notion link rewriting, and 2 MiB Yjs splitting execute inside
//   the memory- and time-bounded `worker_threads` Worker (`runImportWorker`).
// - The content of every document is built and its pictures are stored first;
//   then one transaction, which locks the person and the drive once and only
//   writes, commits the whole import: its folders and, for every
//   document (and split part), its `files`, `documents`, `document_attachments`
//   (`in_current: true`), initial `'import'` `document_versions`, and
//   `audit_log`, with fresh file IDs and fresh storage keys (deletion
//   isolation). An import that is cancelled, fails or dies halfway adds
//   nothing; the pictures it had stored are deleted, at the next normal start if
//   the server stopped (`BLOB_LIST`).
// - The same zip imported by the same person into the same drive again is
//   refused with ALREADY_IMPORTED until they ask for a second copy.
// - `deft-file:<id>` round-trip copies are restricted strictly to same-org
//   document attachments readable via `documentAttachmentReadableForPersonSql`
//   with `processing_status = 'ready'`, SHA-256 verification, and raster checks
//   (closing confused-deputy DM/task exfiltration).
// - Batches `emitDocumentEvent` and `emitDocumentUpdated` once at the end.
import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { access, appendFile, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';
import { setImmediate as otherWork } from 'node:timers/promises';
import { and, count, eq, inArray, max, sql } from 'drizzle-orm';
import { docFolders, documentAttachments, documents } from '@deft/db/documents';
import { auditLog, files } from '@deft/db/schema';
import { MAX_ATTACHMENT_BYTES } from './attachment-processor.js';
import { db, type DbTransaction } from './db.js';
import { driveRoleFor, roleAtLeast } from './document-access.js';
import { emitDocumentUpdated } from './document-access-events.js';
import { documentAttachmentReadableForPersonSql } from './document-attachment-access.js';
import { emitDocumentEvent } from './document-events.js';
import { IMAGE_PLACEHOLDER } from './document-images.js';
import type { ImportFileNote, SkippedImportFile } from './document-import-skips.js';
import { isPausedStart } from './paused-start.js';
import {
  sanitizeImportVersionName,
  type JSONContent,
} from './document-import-sanitize.js';
import {
  WORKER_IMPORT_LIMITS,
  type DetectedImportFormat,
  type WorkerImportPlan,
  type WorkerPreparedImage,
} from './document-import-worker.js';
import { ImportWorkerError, runImportWorkerLeavingOutStuckFiles } from './document-import-worker-runner.js';
import { ExportSessionRevokedError } from './document-export.js';
import { createFirstVersionsInTx } from './document-versions.js';
import {
  documentInserterInTx,
  DocumentRefusal,
  initialContent,
  insertFolderInTx,
  lockDriveForImportInTx,
} from './documents.js';
import { ensurePersonalDrive, PrincipalCannotHoldAccessError } from './drives.js';
import { localFileStore } from './file-store.js';
import {
  acquireImpexUploadSlot,
  withImpexProcessingSlot,
} from './impex-admission.js';
import { inspectRasterImage, type RasterMimeType } from './impex-image.js';
import { checkArchiveMagic } from './impex-zip.js';
import { getActiveOrgMembership } from './org-membership.js';
import { getOrgTimezone } from './task-dates.js';
import {
  isDiskFullError,
  reserveStorage,
  storageFullError,
  storageLimitApplies,
} from './workspace-limits.js';

export const IMPORT_LIMITS = {
  maxUploadBytes: MAX_ATTACHMENT_BYTES, // 50 MB for .zip / .docx
  maxTextUploadBytes: WORKER_IMPORT_LIMITS.maxDirectTextBytes, // 5 MB for direct .md / .html
  uploadIdleTimeoutMs: 15_000,
  uploadTotalTimeoutMs: 90_000,
} as const;

const IMPORT_TMP_ROOT = () => join(localFileStore.rootDir, '.import-tmp');

/** In an import's staging directory: each picture it is about to store, one JSON line each. */
const BLOB_LIST = 'stored-pictures.jsonl';

/** Deletes the stored pictures of an import that no `files` row names: it was never committed. */
async function deleteUnrecordedBlobs(orgId: string, storageKeys: string[]): Promise<void> {
  if (storageKeys.length === 0) return;
  const recorded = new Set((await db.select({ key: files.storage_key }).from(files)
    .where(and(eq(files.org_id, orgId), inArray(files.storage_key, storageKeys)))).map((row) => row.key));
  for (const key of storageKeys) {
    if (!recorded.has(key)) await localFileStore.delete(key).catch(() => undefined);
  }
}

/** An import holds this from its last look at its list of pictures to its commit. */
const lockStoredPictures = (tx: DbTransaction, importName: string) => tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`document-import-pictures:${importName}`}, 0))`);
/** Added to the name of a staging directory that a starting server has taken. */
const TAKEN = '.taken';

/**
 * Removes what an import left on disk when the server stopped in the middle:
 * its staging directory and its stored pictures. The import may also still
 * run, on the server this one replaces. So the directory, with the list of
 * pictures in it, is taken away first: an import that has not looked at its
 * list for the last time then ends (persistImportPlan). One that has is waited
 * for, and its pictures are recorded by then.
 *
 * A start for reading only removes nothing; the next normal start does it.
 */
export async function sweepStaleImportTempDirs(): Promise<void> {
  if (isPausedStart()) return;
  const root = IMPORT_TMP_ROOT();
  const entries = await readdir(root).catch(() => []); // No directory yet on a fresh install.
  await Promise.all(entries.map(async (entry) => {
    try {
      const importName = basename(entry, TAKEN);
      const taken = `${importName}${TAKEN}`;
      if (entry !== taken) await rename(join(root, entry), join(root, taken));
      const list = await readFile(join(root, taken, BLOB_LIST), 'utf8').catch(() => '');
      const keysByOrg = new Map<string, string[]>();
      for (const line of list.split('\n')) {
        // The last line may have been cut off; its picture was not stored yet.
        if (!line.endsWith('}')) continue;
        const { org_id: orgId, key } = JSON.parse(line) as { org_id: string; key: string };
        keysByOrg.set(orgId, [...(keysByOrg.get(orgId) ?? []), key]);
      }
      if (keysByOrg.size > 0) await db.transaction((tx) => lockStoredPictures(tx, importName));
      for (const [orgId, keys] of keysByOrg) await deleteUnrecordedBlobs(orgId, keys);
      await rm(join(root, taken), { recursive: true, force: true });
    } catch {
      // Left for the next start.
    }
  }));
}

export type ImportedDocumentSummary = {
  id: string;
  title: string;
  drive_id: string;
  folder_id: string | null;
  parent_document_id: string | null;
  version_id: string;
};

export type ImportReport = {
  format: DetectedImportFormat;
  partial: boolean;
  drive_id: string;
  container_folder_id: string | null;
  documents: ImportedDocumentSummary[];
  folders_created: number;
  images_imported: number;
  skipped_csvs: string[];
  skipped_other_files: string[];
  /** Every file of a zip that became no doc and no picture in one, with the reason in words. */
  skipped: SkippedImportFile[];
  /** What was left out of a file that did become a doc. */
  notes: ImportFileNote[];
  dropped_unsafe_count: number;
  dropped_remote_images: number;
  split_documents_count: number;
  warnings: string[];
};

export type ImportDocumentStreamInput = {
  orgId: string;
  userId: string;
  driveId?: string | null;
  folderId?: string | null;
  filename: string;
  formatHint?: DetectedImportFormat | null;
  contentLength?: number | null;
  body: ReadableStream<Uint8Array> | null;
  signal?: AbortSignal;
  /** Import a zip that this person already imported into this drive, as a second copy. */
  importAgain?: boolean;
  /** Re-verifies the initiating web session after conversion and before the commit, there on the transaction's own connection. */
  reverifySession?: (reader?: DbTransaction) => Promise<boolean>;
  /** Internal test seam: override live doc cap for split testing. */
  maxDocBytes?: number;
};

function maxBytesForUpload(filename: string, formatHint?: DetectedImportFormat | null): number {
  const ext = extname(filename).toLowerCase();
  if (formatHint === 'markdown' || formatHint === 'html' || ext === '.md' || ext === '.markdown' || ext === '.html' || ext === '.htm') {
    return IMPORT_LIMITS.maxTextUploadBytes;
  }
  return IMPORT_LIMITS.maxUploadBytes;
}

/**
 * Validates access BEFORE reading a single byte of the upload body (Neon Rec #4).
 * Never calls `ensurePersonalDrive` here so failed/aborted uploads leave no side effects.
 */
async function precheckImportAccess(
  orgId: string,
  userId: string,
  driveId: string | null,
  folderId: string | null,
): Promise<void> {
  const active = await getActiveOrgMembership(orgId, userId);
  if (!active) {
    throw new DocumentRefusal(403, 'ORG_MEMBERSHIP_INACTIVE', 'You are no longer an active member of this workspace');
  }
  if (!driveId) {
    if (folderId) {
      throw new DocumentRefusal(400, 'VALIDATION_ERROR', 'Choose a drive when specifying a folder');
    }
    return;
  }
  const role = await driveRoleFor(userId, orgId, driveId);
  if (!role) {
    throw new DocumentRefusal(404, 'NOT_FOUND', 'Drive not found');
  }
  if (!roleAtLeast(role, 'edit')) {
    throw new DocumentRefusal(403, 'FORBIDDEN_ROLE', 'You need edit access to this drive');
  }
  if (folderId) {
    const [folder] = await db.select({ id: docFolders.id })
      .from(docFolders)
      .where(and(
        eq(docFolders.id, folderId),
        eq(docFolders.org_id, orgId),
        eq(docFolders.drive_id, driveId),
        eq(docFolders.is_deleted, false),
      ))
      .limit(1);
    if (!folder) {
      throw new DocumentRefusal(400, 'FOLDER_NOT_IN_DRIVE', 'That folder isn’t in this drive');
    }
  }
}

/**
 * Streams `body` into `destPath` inside the uploads volume with storage
 * reservation, idle timeout, total deadline, abort propagation, and hard byte cap.
 * Returns a `releaseStorage` handle that the caller MUST release after `tempDir`
 * is removed so disk accounting covers the file's entire lifetime on disk.
 */
async function streamBodyToTempFile(
  body: ReadableStream<Uint8Array>,
  destPath: string,
  maxBytes: number,
  declaredLength: number | null,
  signal?: AbortSignal,
): Promise<{ totalBytes: number; sha256: string; releaseStorage: () => void }> {
  if (declaredLength !== null && Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    throw new DocumentRefusal(413, 'PAYLOAD_TOO_LARGE', `File exceeds the ${Math.round(maxBytes / (1024 * 1024))} MB limit`);
  }
  const reserveBytes = declaredLength !== null && Number.isFinite(declaredLength) && declaredLength > 0
    ? Math.min(declaredLength, maxBytes)
    : maxBytes;
  const releaseStorage = await reserveStorage(localFileStore.rootDir, reserveBytes);

  const out = createWriteStream(destPath, { flags: 'wx' });
  let writeError: Error | null = null;
  out.on('error', (err) => { writeError = err; });

  const reader = body.getReader();
  const startedAt = Date.now();
  let totalBytes = 0;
  const hash = createHash('sha256');

  try {
    while (true) {
      if (signal?.aborted) {
        throw new ImportWorkerError(408, 'IMPORT_ABORTED', 'The upload was cancelled');
      }
      const elapsed = Date.now() - startedAt;
      const remainingTotal = IMPORT_LIMITS.uploadTotalTimeoutMs - elapsed;
      if (remainingTotal <= 0) {
        throw new ImportWorkerError(408, 'UPLOAD_TIMEOUT', 'Upload timed out');
      }
      const readWait = Math.min(IMPORT_LIMITS.uploadIdleTimeoutMs, remainingTotal);
      let timer: ReturnType<typeof setTimeout> | null = null;
      const chunkResult = await Promise.race([
        reader.read(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new ImportWorkerError(408, 'UPLOAD_TIMEOUT', 'Upload timed out')), readWait);
        }),
      ]).finally(() => {
        if (timer) clearTimeout(timer);
      });

      if (chunkResult.done) break;
      const chunk = chunkResult.value;
      if (!chunk || chunk.byteLength === 0) continue;

      totalBytes += chunk.byteLength;
      if (totalBytes > maxBytes) {
        throw new DocumentRefusal(413, 'PAYLOAD_TOO_LARGE', `File exceeds the ${Math.round(maxBytes / (1024 * 1024))} MB limit`);
      }
      if (writeError) throw writeError;
      hash.update(chunk);

      const canContinue = out.write(chunk);
      if (!canContinue) {
        await new Promise<void>((resolve, reject) => {
          const onDrain = () => { cleanup(); resolve(); };
          const onErr = (err: Error) => { cleanup(); reject(err); };
          const cleanup = () => {
            out.off('drain', onDrain);
            out.off('error', onErr);
          };
          out.once('drain', onDrain);
          out.once('error', onErr);
        });
      }
    }

    await new Promise<void>((resolve, reject) => {
      if (writeError) { reject(writeError); return; }
      out.end(() => (writeError ? reject(writeError) : resolve()));
    });

    if (totalBytes === 0) {
      throw new DocumentRefusal(400, 'EMPTY_IMPORT', 'Uploaded file is empty');
    }
    return { totalBytes, sha256: hash.digest('hex'), releaseStorage };
  } catch (err) {
    out.destroy();
    await reader.cancel().catch(() => undefined);
    releaseStorage();
    if (isDiskFullError(err) && storageLimitApplies()) {
      throw storageFullError(null);
    }
    throw err;
  }
}

type VerifiedDeftCopy = {
  sourceFileId: string;
  bytes: Buffer;
  filename: string;
  mimeType: RasterMimeType;
  contentSha256: string;
};

/**
 * Loads verified raster bytes for Markdown `deft-file:<id>` round-trip copying.
 * Strictly restricted to same-org DOCUMENT attachments readable by `userId`
 * (never DM/task attachments — closes Neon B5 confused-deputy exfiltration).
 */
async function loadVerifiedDeftFileCopies(
  orgId: string,
  userId: string,
  deftFileIds: string[],
  existingImageCount: number,
  existingImageBytes: number,
  signal?: AbortSignal,
): Promise<Map<string, VerifiedDeftCopy>> {
  const result = new Map<string, VerifiedDeftCopy>();
  const uniqueIds = [...new Set(deftFileIds)].slice(0, Math.max(0, WORKER_IMPORT_LIMITS.maxImageCount - existingImageCount));
  if (uniqueIds.length === 0) return result;

  const link = {
    documentId: sql`${documentAttachments.document_id}`,
    inCurrent: sql`${documentAttachments.in_current}`,
    addedBy: sql`${documentAttachments.added_by}`,
  };
  const rows = await db.selectDistinctOn([files.id], {
    id: files.id,
    filename: files.filename,
    storage_key: files.storage_key,
    size_bytes: files.size_bytes,
    content_sha256: files.content_sha256,
  })
    .from(documentAttachments)
    .innerJoin(files, and(eq(files.id, documentAttachments.file_id), eq(files.org_id, documentAttachments.org_id)))
    .where(and(
      eq(documentAttachments.org_id, orgId),
      inArray(files.id, uniqueIds),
      eq(files.processing_status, 'ready'),
      documentAttachmentReadableForPersonSql(userId, orgId, link),
    ));

  let totalBytes = existingImageBytes;
  for (const row of rows) {
    if (row.size_bytes <= 0 || row.size_bytes > WORKER_IMPORT_LIMITS.maxImageBytes) continue;
    if (totalBytes + row.size_bytes > WORKER_IMPORT_LIMITS.maxTotalImageBytes) break;
    let bytes: Buffer;
    try {
      bytes = await localFileStore.get(row.storage_key, { signal, maxBytes: WORKER_IMPORT_LIMITS.maxImageBytes });
    } catch {
      continue;
    }
    if (bytes.byteLength !== row.size_bytes) continue;
    if (row.content_sha256) {
      const actualSha = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
      if (actualSha !== row.content_sha256) continue;
    }
    const inspected = inspectRasterImage(row.filename, bytes);
    if (!inspected) continue;
    const baseStem = basename(row.filename, extname(row.filename)).replace(/[^\w.\-]/g, '_').slice(0, 100) || 'image';
    result.set(row.id, {
      sourceFileId: row.id,
      bytes,
      filename: `${baseStem}${inspected.extension}`,
      mimeType: inspected.mimeType,
      contentSha256: inspected.contentSha256,
    });
    totalBytes += bytes.byteLength;
  }
  return result;
}

/** Replaces `import:<token>` and `deft-ref:<id>` image references with persisted `fileId`s, or safe placeholders if unresolved. */
function rewriteDocumentImageIds(
  json: JSONContent,
  tokenToFileId: ReadonlyMap<string, string>,
  deftRefToFileId: ReadonlyMap<string, string>,
): { json: JSONContent; linkedFileIds: string[] } {
  const linked = new Set<string>();
  const visit = (node: JSONContent): JSONContent => {
    if (node.type === 'image') {
      const raw = typeof node.attrs?.fileId === 'string' ? node.attrs.fileId : '';
      let resolved: string | undefined;
      if (raw.startsWith('import:')) resolved = tokenToFileId.get(raw.slice('import:'.length));
      else if (raw.startsWith('deft-ref:')) resolved = deftRefToFileId.get(raw.slice('deft-ref:'.length));
      if (resolved) {
        linked.add(resolved);
        return { ...node, attrs: { ...node.attrs, src: null, fileId: resolved } };
      }
      const alt = typeof node.attrs?.alt === 'string' ? node.attrs.alt.trim() : '';
      return {
        type: 'paragraph',
        content: [{ type: 'text', text: alt ? `${IMAGE_PLACEHOLDER}: ${alt}` : IMAGE_PLACEHOLDER }],
      };
    }
    if (Array.isArray(node.content)) {
      return { ...node, content: node.content.map(visit) };
    }
    return node;
  };
  return { json: visit(json), linkedFileIds: [...linked] };
}

/** The docs of this zip that `userId` imported into the drive and that are still there: from the drive's docs to the audit entries of each. */
export function importsOfZipQuery(orgId: string, userId: string, driveId: string, archiveSha256: string) {
  return db.select({ docs: count(), at: max(auditLog.created_at) })
    .from(documents)
    .innerJoin(auditLog, and(eq(auditLog.entity_type, 'document'), eq(auditLog.entity_id, documents.id), eq(auditLog.org_id, documents.org_id)))
    .where(and(
      eq(documents.org_id, orgId),
      eq(documents.drive_id, driveId),
      eq(documents.is_deleted, false),
      eq(auditLog.actor_type, 'user'),
      eq(auditLog.actor_id, userId),
      eq(auditLog.action, 'document.imported'),
      sql`${auditLog.metadata}->>'archive_sha256' = ${archiveSha256}`,
    ));
}

/**
 * Refuses a zip that `userId` already imported into this drive while docs of
 * it are still there (not in the trash): a second try would copy them all.
 */
async function refuseRepeatedZip(orgId: string, userId: string, driveId: string, archiveSha256: string): Promise<void> {
  const [earlier] = await importsOfZipQuery(orgId, userId, driveId, archiveSha256);
  if (!earlier?.docs || !earlier.at) return;
  const day = new Intl.DateTimeFormat('en-GB', { dateStyle: 'long', timeZone: await getOrgTimezone(orgId) }).format(earlier.at);
  throw new DocumentRefusal(
    409,
    'ALREADY_IMPORTED',
    `You already imported this zip into this drive on ${day}. ${earlier.docs === 1 ? '1 doc from it is' : `${earlier.docs} docs from it are`} still here. Nothing was added now.`,
  );
}

/** Documents of an import that go into the database in one step: while they do, others who save in the drive wait. */
const DOCUMENTS_AT_ONCE = 25;
/** Of longer ones fewer go at once, so that their content does not add up in memory. */
const CONTENT_BYTES_AT_ONCE = 1024 * 1024;
/** Rows about pictures in one statement, which takes a limited number of values. */
const PICTURE_ROWS_AT_ONCE = 500;

/** `documents` in their order, in groups for one step each. */
export function documentsAtOnce<T extends { id: string }>(documents: readonly T[], contentBytes: ReadonlyMap<string, number>): T[][] {
  const groups: T[][] = [];
  let bytes = 0;
  for (const document of documents) {
    const own = contentBytes.get(document.id) ?? 0;
    const group = groups.at(-1);
    if (group && group.length < DOCUMENTS_AT_ONCE && bytes + own <= CONTENT_BYTES_AT_ONCE) {
      group.push(document);
      bytes += own;
    } else {
      groups.push([document]);
      bytes = own;
    }
  }
  return groups;
}

/** Persist a validated worker plan into Postgres and `localFileStore`: all of it, or nothing. */
async function persistImportPlan(
  orgId: string,
  userId: string,
  requestedDriveId: string | null,
  requestedFolderId: string | null,
  plan: WorkerImportPlan,
  opts: {
    tempDir: string;
    /** The uploaded zip's hash, kept with each document so that a second import of it is noticed. */
    archiveSha256: string | null;
    importAgain: boolean;
    signal?: AbortSignal;
    reverifySession?: (reader?: DbTransaction) => Promise<boolean>;
  },
): Promise<ImportReport> {
  const { signal, archiveSha256 } = opts;
  // In the transaction, on its connection: waiting for a second one can last as long as others wait for this one's locks.
  const assertStillWanted = async (reader?: DbTransaction) => {
    if (signal?.aborted) throw new ImportWorkerError(408, 'IMPORT_ABORTED', 'The import was cancelled');
    if (opts.reverifySession && !(await opts.reverifySession(reader))) throw new ExportSessionRevokedError();
  };
  // Re-verify session authority after conversion before mutating any workspace state.
  await assertStillWanted();
  await precheckImportAccess(orgId, userId, requestedDriveId, requestedFolderId);

  // Resolve target drive once (ensuring personal drive only now that upload & parsing succeeded).
  let driveId = requestedDriveId;
  if (!driveId) {
    try {
      driveId = (await ensurePersonalDrive(orgId, userId)).id;
    } catch (err) {
      if (err instanceof PrincipalCannotHoldAccessError) {
        throw new DocumentRefusal(403, 'ORG_MEMBERSHIP_INACTIVE', 'Not an active member of this workspace');
      }
      throw err;
    }
  }

  // With a drive named, this was asked before the conversion; My drive is known only here.
  if (archiveSha256 && !opts.importAgain && !requestedDriveId) await refuseRepeatedZip(orgId, userId, driveId, archiveSha256);

  const imageMetaByToken = new Map<string, WorkerPreparedImage>(plan.images.map((img) => [img.token, img]));
  const allDeftRefs = plan.documents.flatMap((d) => d.deftFileRefs);
  const existingImageBytes = plan.images.reduce((sum, img) => sum + img.sizeBytes, 0);
  const deftFileCopies = await loadVerifiedDeftFileCopies(
    orgId,
    userId,
    allDeftRefs,
    plan.images.length,
    existingImageBytes,
    signal,
  );

  // Every document gets its own copy of each picture (a fresh file and storage key = deletion isolation).
  type PictureCopy = {
    fileId: string;
    storageKey: string;
    filename: string;
    mimeType: RasterMimeType;
    sizeBytes: number;
    contentSha256: string;
    read: () => Promise<Buffer>;
  };
  const pictureCopy = (picture: Omit<PictureCopy, 'fileId' | 'storageKey'>): PictureCopy => (
    { ...picture, fileId: randomUUID(), storageKey: `${randomUUID()}-${picture.filename.replace(/[^\w.\-]/g, '_')}` });
  const picturesByDocument = new Map<string, PictureCopy[]>();
  const linkedFileIdsByDocument = new Map<string, string[]>();
  const contentBytesByDocument = new Map<string, number>();
  let pictureBytes = 0;

  for (const docSpec of plan.documents) {
    if (signal?.aborted) await assertStillWanted();
    const pictures: PictureCopy[] = [];
    const tokenToFileId = new Map<string, string>();
    const deftRefToFileId = new Map<string, string>();
    for (const token of docSpec.imageTokens) {
      const meta = imageMetaByToken.get(token);
      if (!meta) continue;
      const copy = pictureCopy({ ...meta, read: () => readFile(meta.tempFilePath) });
      pictures.push(copy);
      tokenToFileId.set(token, copy.fileId);
    }
    for (const deftRef of docSpec.deftFileRefs) {
      const source = deftFileCopies.get(deftRef);
      if (!source) continue;
      const copy = pictureCopy({ ...source, sizeBytes: source.bytes.byteLength, read: async () => source.bytes });
      pictures.push(copy);
      deftRefToFileId.set(deftRef, copy.fileId);
    }
    pictureBytes += pictures.reduce((sum, picture) => sum + picture.sizeBytes, 0);
    if (pictureBytes > WORKER_IMPORT_LIMITS.maxTotalImageBytes) {
      throw new DocumentRefusal(
        413,
        'PAYLOAD_TOO_LARGE',
        `The pictures of this import need more than ${WORKER_IMPORT_LIMITS.maxTotalImageBytes / (1024 * 1024)} MB. A picture counts once for each doc it is in. Nothing was imported. Split the zip into smaller ones.`,
      );
    }
    picturesByDocument.set(docSpec.id, pictures);

    // The content is built here, one document at a time with room for other work in between, and waits on disk:
    // the transaction then holds the drive for its writes alone.
    const { json, linkedFileIds } = rewriteDocumentImageIds(JSON.parse(await readFile(docSpec.jsonPath, 'utf8')) as JSONContent, tokenToFileId, deftRefToFileId);
    linkedFileIdsByDocument.set(docSpec.id, linkedFileIds);
    const content = JSON.stringify(initialContent(json));
    contentBytesByDocument.set(docSpec.id, Buffer.byteLength(content, 'utf8'));
    await writeFile(docSpec.jsonPath, content, 'utf8');
    await otherWork();
  }

  const storedKeys: string[] = [];
  const blobListPath = join(opts.tempDir, BLOB_LIST);

  let saved: { containerFolderId: string | null; foldersCreated: number; docs: ImportedDocumentSummary[]; imagesImported: number };
  try {
    for (const picture of [...picturesByDocument.values()].flat()) {
      if (signal?.aborted) await assertStillWanted();
      await appendFile(blobListPath, `${JSON.stringify({ org_id: orgId, key: picture.storageKey })}\n`);
      storedKeys.push(picture.storageKey);
      await localFileStore.put(picture.storageKey, await picture.read());
    }
    const PRELOAD_CONTENT_BYTES_LIMIT = 8 * 1024 * 1024;
    const preloadedContent = new Map<string, ReturnType<typeof initialContent>>();
    let preloadedBytes = 0;
    for (const docSpec of plan.documents) {
      const size = contentBytesByDocument.get(docSpec.id) ?? 0;
      if (preloadedBytes + size > PRELOAD_CONTENT_BYTES_LIMIT) break;
      if (signal?.aborted) await assertStillWanted();
      preloadedContent.set(docSpec.id, JSON.parse(await readFile(docSpec.jsonPath, 'utf8')) as ReturnType<typeof initialContent>);
      preloadedBytes += size;
    }
    await assertStillWanted();

    saved = await db.transaction(async (tx) => {
      await lockDriveForImportInTx(tx, { orgId, userId, driveId, folderId: requestedFolderId });
      // The container folder of a zip with more than one document, then its sub-folders, parents first.
      let containerFolderId: string | null = null;
      let foldersCreated = 0;
      const folderIdByKey = new Map<string, string>();
      if (plan.containerFolderName) {
        const container = await insertFolderInTx(tx, {
          orgId,
          userId,
          driveId,
          parentFolderId: requestedFolderId,
          name: plan.containerFolderName,
        });
        containerFolderId = container.id;
        foldersCreated += 1;
      }
      const rootFolderId = containerFolderId ?? requestedFolderId;
      for (const folder of plan.folders) {
        const parentId = folder.parentKey ? (folderIdByKey.get(folder.parentKey) ?? rootFolderId) : rootFolderId;
        const created = await insertFolderInTx(tx, { orgId, userId, driveId, parentFolderId: parentId, name: folder.name });
        folderIdByKey.set(folder.key, created.id);
        foldersCreated += 1;
      }

      const insertDocuments = documentInserterInTx(tx, { orgId, userId, driveId, existingFolderId: requestedFolderId });
      const docs: ImportedDocumentSummary[] = [];
      const auditEntries: Array<typeof auditLog.$inferInsert> = [];
      let imagesImported = 0;
      for (const group of documentsAtOnce(plan.documents, contentBytesByDocument)) {
        if (signal?.aborted) throw new ImportWorkerError(408, 'IMPORT_ABORTED', 'The import was cancelled');
        const groupDocs = await Promise.all(group.map(async (docSpec) => {
          const parentDocumentId = docSpec.parentDocId;
          const content = preloadedContent.get(docSpec.id)
            ?? (JSON.parse(await readFile(docSpec.jsonPath, 'utf8')) as ReturnType<typeof initialContent>);
          preloadedContent.delete(docSpec.id);
          return {
            docSpec,
            id: docSpec.id,
            title: docSpec.title,
            parentDocumentId,
            folderId: parentDocumentId
              ? null
              : (docSpec.folderKey ? (folderIdByKey.get(docSpec.folderKey) ?? rootFolderId) : rootFolderId),
            content,
          };
        }));
        await insertDocuments(groupDocs);

        const pictures = group.flatMap((docSpec) => picturesByDocument.get(docSpec.id) ?? []);
        for (let from = 0; from < pictures.length; from += PICTURE_ROWS_AT_ONCE) {
          await tx.insert(files).values(pictures.slice(from, from + PICTURE_ROWS_AT_ONCE).map((picture) => ({
            id: picture.fileId,
            org_id: orgId,
            uploaded_by: userId,
            filename: picture.filename,
            mime_type: picture.mimeType,
            size_bytes: picture.sizeBytes,
            storage_key: picture.storageKey,
            detected_mime_type: picture.mimeType,
            attachment_kind: 'image' as const,
            content_sha256: picture.contentSha256,
            processing_status: 'ready' as const,
            processing_error: null,
            processed_at: new Date(),
            staged_expires_at: null,
            task_id: null,
            message_id: null,
          })));
        }
        const links = group.flatMap((docSpec) => (linkedFileIdsByDocument.get(docSpec.id) ?? []).map((fileId) => ({
          org_id: orgId,
          document_id: docSpec.id,
          file_id: fileId,
          in_current: true,
          added_by: userId,
        })));
        for (let from = 0; from < links.length; from += PICTURE_ROWS_AT_ONCE) {
          await tx.insert(documentAttachments).values(links.slice(from, from + PICTURE_ROWS_AT_ONCE)).onConflictDoNothing();
        }

        const versionIds = await createFirstVersionsInTx(tx, groupDocs.map(({ docSpec, id, title, content }) => ({
          orgId,
          documentId: id,
          kind: 'import',
          name: sanitizeImportVersionName(docSpec.sourceName),
          title,
          createdBy: userId,
          json: content.content_json,
        })));

        for (const { docSpec, id, title, folderId, parentDocumentId } of groupDocs) {
          const versionId = versionIds.get(id)!;
          const imageCount = linkedFileIdsByDocument.get(id)?.length ?? 0;
          auditEntries.push({
            org_id: orgId,
            actor_type: 'user',
            actor_id: userId,
            action: 'document.imported',
            entity_type: 'document',
            entity_id: id,
            before_state: null,
            after_state: {
              format: plan.format,
              drive_id: driveId,
              folder_id: folderId,
              parent_document_id: parentDocumentId,
              version_id: versionId,
            },
            metadata: {
              format: plan.format,
              image_count: imageCount,
              ...(archiveSha256 ? { archive_sha256: archiveSha256 } : {}),
              part_index: docSpec.partIndex,
              total_parts: docSpec.totalParts,
            },
          });
          docs.push({ id, title, drive_id: driveId, folder_id: folderId, parent_document_id: parentDocumentId, version_id: versionId });
          imagesImported += imageCount;
        }
      }
      await tx.insert(auditLog).values(auditEntries);

      // Another server that started meanwhile has taken this import's list to remove its pictures (sweepStaleImportTempDirs).
      if (storedKeys.length > 0) {
        await lockStoredPictures(tx, basename(opts.tempDir));
        await access(blobListPath);
      }
      await assertStillWanted(tx);
      return { containerFolderId, foldersCreated, docs, imagesImported };
    });
  } catch (err) {
    await deleteUnrecordedBlobs(orgId, storedKeys).catch(() => undefined);
    throw err;
  }

  // Batched post-commit lifecycle and socket updates (Neon B7.4).
  if (saved.docs.length > 0) {
    const ids = saved.docs.map((d) => d.id);
    emitDocumentEvent({
      type: 'created',
      orgId,
      documentIds: ids,
      toDriveId: driveId,
      actorId: userId,
    });
    await emitDocumentUpdated(orgId, ids);
  }

  return {
    format: plan.format,
    partial: false,
    drive_id: driveId,
    container_folder_id: saved.containerFolderId,
    documents: saved.docs,
    folders_created: saved.foldersCreated,
    images_imported: saved.imagesImported,
    skipped_csvs: plan.report.skippedCsvs,
    skipped_other_files: plan.report.skippedOtherFiles,
    skipped: plan.report.skipped,
    notes: plan.report.notes,
    dropped_unsafe_count: plan.report.droppedUnsafeCount,
    dropped_remote_images: plan.report.droppedRemoteImages,
    split_documents_count: plan.report.splitDocumentsCount,
    warnings: plan.report.warnings,
  };
}

/** End-to-end streaming document import handler. */
export async function importDocumentFromStream(input: ImportDocumentStreamInput): Promise<ImportReport> {
  const driveId = input.driveId ?? null;
  const folderId = input.folderId ?? null;
  await precheckImportAccess(input.orgId, input.userId, driveId, folderId);

  if (!input.body) {
    throw new DocumentRefusal(400, 'EMPTY_IMPORT', 'No file content was provided');
  }

  const maxUploadBytes = maxBytesForUpload(input.filename, input.formatHint);
  const tempDir = join(IMPORT_TMP_ROOT(), randomUUID());
  const inputPath = join(tempDir, 'upload.bin');
  let releaseUploadStorage: (() => void) | null = null;
  let releaseStagingStorage: (() => void) | null = null;

  try {
    await mkdir(tempDir, { recursive: true });
    let compressedBytes: number;
    let sha256: string;
    const releaseUpload = acquireImpexUploadSlot(input.userId);
    try {
      const streamed = await streamBodyToTempFile(
        input.body,
        inputPath,
        maxUploadBytes,
        input.contentLength ?? null,
        input.signal,
      );
      compressedBytes = streamed.totalBytes;
      sha256 = streamed.sha256;
      releaseUploadStorage = streamed.releaseStorage;
    } finally {
      releaseUpload();
    }

    // Reserve a bounded conversion-staging budget from actual file magic before starting the worker,
    // and hold the shared weight-2 processing slot across BOTH conversion and persistence so heavy
    // imports can never overlap with another conversion/export on the 1 GB container.
    const magic = await checkArchiveMagic(inputPath);
    const stagingBudgetBytes = magic === 'zip'
      ? WORKER_IMPORT_LIMITS.maxArchiveStagingBytes
      : WORKER_IMPORT_LIMITS.maxTextStagingBytes;
    releaseStagingStorage = await reserveStorage(localFileStore.rootDir, stagingBudgetBytes);

    return await withImpexProcessingSlot(2, async () => {
      const importAgain = input.importAgain ?? false;
      // A single Word file is a zip inside too, and is never told apart from an earlier one.
      const isWordFile = input.formatHint === 'docx' || extname(input.filename).toLowerCase() === '.docx';
      if (magic === 'zip' && !isWordFile && driveId && !importAgain) await refuseRepeatedZip(input.orgId, input.userId, driveId, sha256);
      let plan: WorkerImportPlan;
      try {
        plan = await runImportWorkerLeavingOutStuckFiles(
          {
            tempDir,
            inputPath,
            filename: input.filename,
            formatHint: input.formatHint ?? null,
            compressedBytes,
            maxDocBytes: input.maxDocBytes,
            maxStagingBytes: stagingBudgetBytes,
          },
          { signal: input.signal },
        );
      } catch (err) {
        if (
          (err instanceof ImportWorkerError && err.code === 'WORKSPACE_STORAGE_FULL')
          || (isDiskFullError(err) && storageLimitApplies())
        ) {
          throw storageFullError(null);
        }
        throw err;
      }

      return await persistImportPlan(
        input.orgId,
        input.userId,
        driveId,
        folderId,
        plan,
        {
          tempDir,
          archiveSha256: plan.format === 'notion_zip' ? sha256 : null,
          importAgain,
          signal: input.signal,
          reverifySession: input.reverifySession,
        },
      );
    });
  } catch (err) {
    if (isDiskFullError(err) && storageLimitApplies()) {
      throw storageFullError(null);
    }
    throw err;
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    releaseStagingStorage?.();
    releaseUploadStorage?.();
  }
}

