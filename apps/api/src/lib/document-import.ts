// Document import orchestrator (Markdown, HTML, Word .docx, Notion .zip)
// for Lane IMPEX.
//
// Security, memory, and DB invariants (folded from 3-seat design council):
// - Temp staging lives on the uploads volume (`<uploads>/.import-tmp/<uuid>`),
//   never RAM-backed `/tmp`, reserved through `reserveStorage`, deleted in
//   `finally`, and swept on API boot (`sweepStaleImportTempDirs`).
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
// - Every imported document (and split part) commits its `files`, `documents`,
//   `document_attachments` (`in_current: true`), initial `'import'`
//   `document_versions`, and `audit_log` atomically in one transaction with
//   fresh file IDs and fresh storage keys (deletion isolation) and full blob
//   cleanup on rollback.
// - `deft-file:<id>` round-trip copies are restricted strictly to same-org
//   document attachments readable via `documentAttachmentReadableForPersonSql`
//   with `processing_status = 'ready'`, SHA-256 verification, and raster checks
//   (closing confused-deputy DM/task exfiltration).
// - Batches `emitDocumentEvent` and `emitDocumentUpdated` once at the end.
import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, readdir, readFile, rm } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { docFolders, documentAttachments } from '@deft/db/documents';
import { auditLog, files } from '@deft/db/schema';
import { MAX_ATTACHMENT_BYTES } from './attachment-processor.js';
import { db } from './db.js';
import { driveRoleFor, roleAtLeast } from './document-access.js';
import { emitDocumentUpdated } from './document-access-events.js';
import { documentAttachmentReadableForPersonSql } from './document-attachment-access.js';
import { emitDocumentEvent } from './document-events.js';
import { IMAGE_PLACEHOLDER } from './document-images.js';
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
import { ImportWorkerError, runImportWorker } from './document-import-worker-runner.js';
import { ExportSessionRevokedError } from './document-export.js';
import { createVersionInTx } from './document-versions.js';
import {
  createDocumentInTx,
  createFolder,
  DocumentRefusal,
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
import {
  isDiskFullError,
  reserveStorage,
  storageFullError,
  storageLimitApplies,
  WorkspaceLimitError,
} from './workspace-limits.js';

export const IMPORT_LIMITS = {
  maxUploadBytes: MAX_ATTACHMENT_BYTES, // 50 MB for .zip / .docx
  maxTextUploadBytes: WORKER_IMPORT_LIMITS.maxDirectTextBytes, // 5 MB for direct .md / .html
  uploadIdleTimeoutMs: 15_000,
  uploadTotalTimeoutMs: 90_000,
} as const;

const IMPORT_TMP_ROOT = () => join(localFileStore.rootDir, '.import-tmp');

/** Sweeps any crash-leftover import staging directories on startup (Opus H6, Sol #6). */
export async function sweepStaleImportTempDirs(): Promise<void> {
  const root = IMPORT_TMP_ROOT();
  try {
    const entries = await readdir(root);
    await Promise.all(
      entries.map((entry) => rm(join(root, entry), { recursive: true, force: true }).catch(() => undefined)),
    );
  } catch {
    // Directory doesn't exist yet on fresh install.
  }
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
  /** Re-verifies the initiating web session after conversion and before each document commit. */
  reverifySession?: () => Promise<boolean>;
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
): Promise<{ totalBytes: number; releaseStorage: () => void }> {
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
    return { totalBytes, releaseStorage };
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

/** Persist a validated worker plan into Postgres and `localFileStore`. */
async function persistImportPlan(
  orgId: string,
  userId: string,
  requestedDriveId: string | null,
  requestedFolderId: string | null,
  plan: WorkerImportPlan,
  signal?: AbortSignal,
  reverifySession?: () => Promise<boolean>,
): Promise<ImportReport> {
  // Re-verify session authority after conversion before mutating any workspace state.
  if (signal?.aborted) {
    throw new ImportWorkerError(408, 'IMPORT_ABORTED', 'The import was cancelled');
  }
  if (reverifySession && !(await reverifySession())) {
    throw new ExportSessionRevokedError();
  }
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

  // Create optional container folder (for multi-doc Notion ZIPs) and sub-folders first.
  let containerFolderId: string | null = null;
  let foldersCreated = 0;
  const folderIdByKey = new Map<string, string>();

  if (plan.containerFolderName) {
    const container = await createFolder({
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
    const created = await createFolder({
      orgId,
      userId,
      driveId,
      parentFolderId: parentId,
      name: folder.name,
    });
    folderIdByKey.set(folder.key, created.id);
    foldersCreated += 1;
  }

  const createdDocs: ImportedDocumentSummary[] = [];
  const warnings = [...plan.report.warnings];
  let imagesImported = 0;
  let partial = false;

  for (const docSpec of plan.documents) {
    if (signal?.aborted) {
      if (createdDocs.length === 0) {
        throw new ImportWorkerError(408, 'IMPORT_ABORTED', 'The import was cancelled');
      }
      partial = true;
      warnings.push('Import stopped early because the request was cancelled.');
      break;
    }
    if (reverifySession && !(await reverifySession())) {
      if (createdDocs.length === 0) {
        throw new ExportSessionRevokedError();
      }
      partial = true;
      warnings.push('Import stopped early because your session ended.');
      break;
    }
    const rawJson = JSON.parse(await readFile(docSpec.jsonPath, 'utf8')) as JSONContent;

    // Stage fresh storage blobs for every image referenced by THIS document (fresh storage keys = deletion isolation).
    type StagedBlob = {
      kind: 'import' | 'deft-ref';
      key: string;
      storageKey: string;
      filename: string;
      mimeType: RasterMimeType;
      sizeBytes: number;
      contentSha256: string;
    };
    const stagedBlobs: StagedBlob[] = [];
    const writtenStorageKeys: string[] = [];

    try {
      for (const token of docSpec.imageTokens) {
        const meta = imageMetaByToken.get(token);
        if (!meta) continue;
        const bytes = await readFile(meta.tempFilePath);
        const storageKey = `${randomUUID()}-${meta.filename.replace(/[^\w.\-]/g, '_')}`;
        await localFileStore.put(storageKey, bytes);
        writtenStorageKeys.push(storageKey);
        stagedBlobs.push({
          kind: 'import',
          key: token,
          storageKey,
          filename: meta.filename,
          mimeType: meta.mimeType,
          sizeBytes: bytes.byteLength,
          contentSha256: meta.contentSha256,
        });
      }
      for (const deftRef of docSpec.deftFileRefs) {
        const copy = deftFileCopies.get(deftRef);
        if (!copy) continue;
        const storageKey = `${randomUUID()}-${copy.filename.replace(/[^\w.\-]/g, '_')}`;
        await localFileStore.put(storageKey, copy.bytes);
        writtenStorageKeys.push(storageKey);
        stagedBlobs.push({
          kind: 'deft-ref',
          key: deftRef,
          storageKey,
          filename: copy.filename,
          mimeType: copy.mimeType,
          sizeBytes: copy.bytes.byteLength,
          contentSha256: copy.contentSha256,
        });
      }

      const targetParentDocId = docSpec.parentDocId;
      const targetFolderId = targetParentDocId
        ? null
        : (docSpec.folderKey ? (folderIdByKey.get(docSpec.folderKey) ?? rootFolderId) : rootFolderId);

      // Atomic per-document transaction: files + document + document_attachments + import version + audit_log.
      const saved = await db.transaction(async (tx) => {
        const tokenToFileId = new Map<string, string>();
        const deftRefToFileId = new Map<string, string>();
        for (const blob of stagedBlobs) {
          const [fileRow] = await tx.insert(files).values({
            org_id: orgId,
            uploaded_by: userId,
            filename: blob.filename,
            mime_type: blob.mimeType,
            size_bytes: blob.sizeBytes,
            storage_key: blob.storageKey,
            detected_mime_type: blob.mimeType,
            attachment_kind: 'image',
            content_sha256: blob.contentSha256,
            processing_status: 'ready',
            processing_error: null,
            processed_at: new Date(),
            staged_expires_at: null,
            task_id: null,
            message_id: null,
          }).returning({ id: files.id });
          if (!fileRow) throw new Error('File insert returned no row');
          if (blob.kind === 'import') tokenToFileId.set(blob.key, fileRow.id);
          else deftRefToFileId.set(blob.key, fileRow.id);
        }

        const { json: finalJson, linkedFileIds } = rewriteDocumentImageIds(rawJson, tokenToFileId, deftRefToFileId);
        const { document } = await createDocumentInTx(tx, {
          id: docSpec.id,
          orgId,
          userId,
          driveId,
          folderId: targetFolderId,
          parentDocumentId: targetParentDocId,
          title: docSpec.title,
          json: finalJson,
        });

        for (const fileId of linkedFileIds) {
          await tx.insert(documentAttachments).values({
            org_id: orgId,
            document_id: document.id,
            file_id: fileId,
            in_current: true,
            added_by: userId,
          }).onConflictDoNothing();
        }

        const versionName = sanitizeImportVersionName(docSpec.sourceName);
        const version = await createVersionInTx(tx, {
          orgId,
          documentId: document.id,
          kind: 'import',
          name: versionName,
          title: document.title,
          createdBy: userId,
          json: document.content_json as JSONContent,
        });

        await tx.insert(auditLog).values({
          org_id: orgId,
          actor_type: 'user',
          actor_id: userId,
          action: 'document.imported',
          entity_type: 'document',
          entity_id: document.id,
          before_state: null,
          after_state: {
            format: plan.format,
            drive_id: document.drive_id,
            folder_id: document.folder_id,
            parent_document_id: document.parent_document_id,
            version_id: version.id,
          },
          metadata: {
            format: plan.format,
            image_count: linkedFileIds.length,
            part_index: docSpec.partIndex,
            total_parts: docSpec.totalParts,
          },
        });

        return { document, versionId: version.id, imageCount: linkedFileIds.length };
      });

      createdDocs.push({
        id: saved.document.id,
        title: saved.document.title,
        drive_id: saved.document.drive_id,
        folder_id: saved.document.folder_id,
        parent_document_id: saved.document.parent_document_id,
        version_id: saved.versionId,
      });
      imagesImported += saved.imageCount;
    } catch (err) {
      // Always delete staged permanent blobs if the DB transaction failed (Sol #5, Neon B7.3).
      for (const storageKey of writtenStorageKeys) {
        await localFileStore.delete(storageKey).catch(() => undefined);
      }
      // If nothing has been committed yet, surface the error directly.
      if (createdDocs.length === 0) throw err;
      // Partial import failure on multi-document Notion import: stop immediately and report committed docs.
      partial = true;
      if (err instanceof WorkspaceLimitError) {
        warnings.push('Import stopped early because workspace storage reached its limit.');
      } else if (err instanceof DocumentRefusal && (err.status === 403 || err.status === 404)) {
        warnings.push('Import stopped early because write access to the target drive changed.');
      } else {
        warnings.push('Import stopped early after an error while saving a document.');
      }
      break;
    }
  }

  // Batched post-commit lifecycle and socket updates (Neon B7.4).
  if (createdDocs.length > 0) {
    const ids = createdDocs.map((d) => d.id);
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
    partial,
    drive_id: driveId,
    container_folder_id: containerFolderId,
    documents: createdDocs,
    folders_created: foldersCreated,
    images_imported: imagesImported,
    skipped_csvs: plan.report.skippedCsvs,
    skipped_other_files: plan.report.skippedOtherFiles,
    dropped_unsafe_count: plan.report.droppedUnsafeCount,
    dropped_remote_images: plan.report.droppedRemoteImages,
    split_documents_count: plan.report.splitDocumentsCount,
    warnings,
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
      let plan: WorkerImportPlan;
      try {
        plan = await runImportWorker(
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
        input.signal,
        input.reverifySession,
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

