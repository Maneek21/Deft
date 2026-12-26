import { and, eq, inArray, isNotNull, isNull, ne, or, sql, type SQL } from 'drizzle-orm';
import { documentAttachments, documents, documentShares, driveMembers, drives } from '@deft/db/documents';
import { driveFiles, driveFileVersions } from '@deft/db/drive-files';
import {
  files,
  messageAttachments,
  messages,
  projects,
  spaceMembers,
  spaces,
  orgMembers,
  webSessions,
  taskWatchers,
  taskAssignees,
  taskAttachments,
  tasks,
} from '@deft/db/schema';
import { db } from './db.js';
import { documentAttachmentReadableForPersonSql } from './document-attachment-access.js';
import { driveFileRoleFor, roleAtLeast, visibleDriveFileIdSql } from './document-access.js';
import { driveFilesEnabled } from './drive-files-flag.js';
import { visibleTaskCondition } from './task-visibility.js';
import { unjoinedPublicSpaceReadableSql } from './space-membership.js';

/**
 * The message exists, is not deleted and the caller is in its space. With
 * `access: 'read'` the caller may instead be a member of the workspace (never
 * a guest) reading a public space before joining it. Attaching a file to a
 * message is a write and keeps the default.
 */
export async function canAccessAttachmentMessage(
  messageId: string,
  orgId: string,
  userId: string,
  access: 'member' | 'read' = 'member',
): Promise<boolean> {
  const [row] = await db.select({ id: messages.id })
    .from(messages)
    .innerJoin(spaces, and(eq(messages.space_id, spaces.id), eq(spaces.org_id, orgId)))
    .leftJoin(spaceMembers, and(
      eq(messages.space_id, spaceMembers.space_id),
      eq(spaceMembers.user_id, userId),
    ))
    .where(and(
      eq(messages.id, messageId),
      eq(messages.org_id, orgId),
      eq(messages.is_deleted, false),
      access === 'read'
        ? or(isNotNull(spaceMembers.id), unjoinedPublicSpaceReadableSql(userId))
        : isNotNull(spaceMembers.id),
    ))
    .limit(1);
  return Boolean(row);
}

export async function canAccessAttachmentTask(
  taskId: string,
  orgId: string,
  userId: string,
  reader: Pick<typeof db, 'select'> = db,
): Promise<boolean> {
  const [row] = await reader.select({ id: tasks.id })
    .from(tasks)
    .innerJoin(projects, and(eq(tasks.project_id, projects.id), eq(projects.org_id, orgId)))
    .where(and(
      eq(tasks.id, taskId),
      eq(tasks.org_id, orgId),
      eq(tasks.is_deleted, false),
      visibleTaskCondition(userId),
    ))
    .limit(1);
  return Boolean(row);
}

/**
 * For a query over document_attachments: the link admits `userId`
 * (document-attachment-access.ts: view while the file is in the document,
 * edit otherwise; a guest only while it is in the document or for a link
 * they added, G2).
 */
function documentImageReadableSql(userId: string, orgId: string): SQL {
  return documentAttachmentReadableForPersonSql(userId, orgId, {
    documentId: sql`${documentAttachments.document_id}`, inCurrent: sql`${documentAttachments.in_current}`,
    addedBy: sql`${documentAttachments.added_by}`,
  });
}

/**
 * A file uploaded into a document (or linked to one by the notes move) is
 * read through its documents (document_attachments) and nothing else: null
 * when no document links it; otherwise true when any one of them admits the
 * caller (documentImageReadableSql), false when none does.
 */
export async function canReadAttachmentThroughDocument(fileId: string, orgId: string, userId: string): Promise<boolean | null> {
  const [row] = await db.select({
    linked: sql<boolean>`count(*) > 0`,
    readable: sql<boolean>`coalesce(bool_or(${documentImageReadableSql(userId, orgId)}), false)`,
  })
    .from(documentAttachments)
    .where(and(eq(documentAttachments.org_id, orgId), eq(documentAttachments.file_id, fileId)));
  if (!row?.linked) return null;
  return row.readable === true;
}

/** The drive file a files row is a version of (drive_file_versions), with its drive and whether it is the current version; null when it is none. */
export async function driveFileOfAttachment(fileId: string, orgId: string, reader: Pick<typeof db, 'select'> = db) {
  const [row] = await reader.select({
    drive_file_id: driveFiles.id, drive_id: driveFiles.drive_id, is_deleted: driveFiles.is_deleted, current_file_id: driveFiles.current_file_id,
  }).from(driveFileVersions)
    .innerJoin(driveFiles, and(eq(driveFiles.org_id, driveFileVersions.org_id), eq(driveFiles.id, driveFileVersions.drive_file_id)))
    .where(and(eq(driveFileVersions.org_id, orgId), eq(driveFileVersions.file_id, fileId)))
    .limit(1);
  return row ? { ...row, current: row.current_file_id === fileId } : null;
}

/**
 * The drive branch (spec 5.5, files in drives): a files row that is a
 * version of a drive file is read through that file's drive, or a chat
 * folder it sits under (visibleDriveFileIdSql, the one access check), and
 * nothing else, the uploader included. Its current version needs view,
 * an older one edit and not a guest (history is edit-only and never a
 * guest's, as a document's: G2). A file in
 * the trash, in a deleted or frozen drive, or while files in drives are
 * switched off is nobody's. A drive file's row that also carries any other
 * link (a message, a task, a document, the legacy columns) fails closed:
 * nothing writes one, so it is never guessed at.
 */
async function canReadDriveFileAttachment(
  file: typeof files.$inferSelect,
  link: NonNullable<Awaited<ReturnType<typeof driveFileOfAttachment>>>,
  orgId: string, userId: string,
): Promise<boolean> {
  if (!(await onlyInItsDrive(file, link, orgId))) return false;
  if (!link.current && await isGuest(orgId, userId)) return false;
  return roleAtLeast(await driveFileRoleFor(userId, orgId, link.drive_file_id), link.current ? 'view' : 'edit');
}

/** The version of a live drive file that nothing else links, while files in drives are switched on. */
async function onlyInItsDrive(
  file: typeof files.$inferSelect, link: NonNullable<Awaited<ReturnType<typeof driveFileOfAttachment>>>, orgId: string,
): Promise<boolean> {
  if (!driveFilesEnabled() || link.is_deleted || file.message_id || file.task_id) return false;
  const other = await db.execute(sql`SELECT 1 FROM message_attachments WHERE message_attachments.org_id = ${orgId} AND message_attachments.file_id = ${file.id}
    UNION ALL SELECT 1 FROM task_attachments WHERE task_attachments.org_id = ${orgId} AND task_attachments.file_id = ${file.id}
    UNION ALL SELECT 1 FROM document_attachments WHERE document_attachments.org_id = ${orgId} AND document_attachments.file_id = ${file.id}
    LIMIT 1`);
  return other.rows.length === 0;
}

/**
 * The bytes of a link outside whose maker left (lib/drive-file-links.ts):
 * there is no person to ask about, so only what the link names is given. The
 * file must be a version of exactly that drive file, live, not blocked, and in
 * the live drive it was in when the maker left (frozen or not).
 */
export async function keptLinkFile(link: { orgId: string; fileId: string; driveFileId: string; driveId: string }) {
  const [file] = await db.select().from(files)
    .where(and(eq(files.org_id, link.orgId), eq(files.id, link.fileId), ne(files.processing_status, 'blocked'))).limit(1);
  const at = file && await driveFileOfAttachment(link.fileId, link.orgId);
  if (!at || at.drive_file_id !== link.driveFileId || at.drive_id !== link.driveId) return null;
  const [drive] = await db.select({ id: drives.id }).from(drives)
    .where(and(eq(drives.org_id, link.orgId), eq(drives.id, link.driveId), eq(drives.is_deleted, false))).limit(1);
  return drive && await onlyInItsDrive(file, at, link.orgId) ? file : null;
}

/**
 * A picture of a kept link's copy (lib/document-outside-links.ts), which the
 * caller has found among the link's own: whether the file is still one of
 * exactly that document's and of nothing but documents, while the document is
 * live in the live drive it was in when the link's maker left.
 */
export async function keptLinkPicture(link: { orgId: string; fileId: string; documentId: string; driveId: string }): Promise<boolean> {
  const [found] = await db.select({ id: files.id }).from(files)
    .innerJoin(documentAttachments, and(eq(documentAttachments.org_id, files.org_id), eq(documentAttachments.file_id, files.id), eq(documentAttachments.document_id, link.documentId)))
    .innerJoin(documents, and(eq(documents.org_id, files.org_id), eq(documents.id, documentAttachments.document_id), eq(documents.is_deleted, false), eq(documents.drive_id, link.driveId)))
    .innerJoin(drives, and(eq(drives.org_id, files.org_id), eq(drives.id, documents.drive_id), eq(drives.is_deleted, false)))
    .where(and(eq(files.org_id, link.orgId), eq(files.id, link.fileId), ne(files.processing_status, 'blocked'), isNull(files.message_id), isNull(files.task_id),
      sql`NOT EXISTS (SELECT 1 FROM message_attachments WHERE message_attachments.org_id = ${link.orgId} AND message_attachments.file_id = ${link.fileId})`,
      sql`NOT EXISTS (SELECT 1 FROM task_attachments WHERE task_attachments.org_id = ${link.orgId} AND task_attachments.file_id = ${link.fileId})`,
      sql`NOT EXISTS (SELECT 1 FROM drive_file_versions WHERE drive_file_versions.org_id = ${link.orgId} AND drive_file_versions.file_id = ${link.fileId})`))
    .limit(1);
  return Boolean(found);
}

/** A guest never reads a drive file's older versions, whatever their role on the drive (as a document's history). */
async function isGuest(orgId: string, userId: string): Promise<boolean> {
  const [member] = await db.select({ role: orgMembers.role }).from(orgMembers)
    .where(and(eq(orgMembers.org_id, orgId), eq(orgMembers.user_id, userId))).limit(1);
  return member?.role === 'guest';
}

/**
 * Resolves the current attachment target before returning metadata. Typed
 * links are authoritative once present; legacy columns remain a read fallback
 * throughout the compatibility window. Multiple typed targets fail closed.
 * A file on no task or message that documents link is decided by those
 * documents alone (canReadAttachmentThroughDocument), its uploader included.
 * A version of a drive file is decided by its drive alone, before any of
 * that (canReadDriveFileAttachment), and only for the drive routes
 * (`options.driveFiles`); for any other caller it is null. Any other file is its uploader's alone. Note images are document images
 * since the notes move (F14 linked each image a note showed to its
 * document); one it couldn't link shows in no document, and note_files
 * grants nothing any more (F15).
 */
export async function getVisibleAttachment(fileId: string, orgId: string, userId: string,
  options: Readonly<{ driveFiles?: boolean }> = {}) {
  const [file] = await db.select()
    .from(files)
    .where(and(eq(files.id, fileId), eq(files.org_id, orgId)))
    .limit(1);
  if (!file) return null;

  // In a drive: its drive decides, and nothing else (canReadDriveFileAttachment).
  // Only the drive routes (routes/drive-files.ts, `driveFiles`) read one:
  // they stream it, log the download and answer it under the drive file's
  // name. Every other caller (GET /api/files/:id, native resources,
  // previews) is answered null.
  const driveLink = await driveFileOfAttachment(fileId, orgId);
  if (driveLink) return options.driveFiles && await canReadDriveFileAttachment(file, driveLink, orgId, userId) ? file : null;

  const [messageLinks, taskLinks] = await Promise.all([
    db.select({ message_id: messageAttachments.message_id })
      .from(messageAttachments)
      .where(and(
        eq(messageAttachments.org_id, orgId),
        eq(messageAttachments.file_id, fileId),
      )),
    db.select({ task_id: taskAttachments.task_id })
      .from(taskAttachments)
      .where(and(
        eq(taskAttachments.org_id, orgId),
        eq(taskAttachments.file_id, fileId),
      )),
  ]);

  if (messageLinks.length + taskLinks.length > 0) {
    if (messageLinks.length + taskLinks.length !== 1) return null;
    if (messageLinks[0]) {
      return await canAccessAttachmentMessage(messageLinks[0].message_id, orgId, userId, 'read') ? file : null;
    }
    return await canAccessAttachmentTask(taskLinks[0]!.task_id, orgId, userId) ? file : null;
  }

  if (file.task_id) {
    return await canAccessAttachmentTask(file.task_id, orgId, userId) ? file : null;
  }
  if (file.message_id) {
    return await canAccessAttachmentMessage(file.message_id, orgId, userId, 'read') ? file : null;
  }
  // In documents: whoever one of them admits, and nobody else.
  const throughDocument = await canReadAttachmentThroughDocument(fileId, orgId, userId);
  if (throughDocument !== null) return throughDocument ? file : null;
  // On no task, message or document: its uploader.
  return file.uploaded_by === userId ? file : null;
}

export class AttachmentDownloadAuthorityError extends Error {
  constructor(readonly code: 'NOT_FOUND' | 'INVALID_TOKEN' | 'FILE_BLOCKED', readonly status: 401 | 404 | 423) {
    super(code === 'INVALID_TOKEN' ? 'Invalid or expired token' : code === 'FILE_BLOCKED' ? 'File is blocked by attachment safety policy' : 'File not found');
  }
}

/** The bytes have already been read without holding authority locks. Serialize
 * the final current parent and exact session decision before handing them off.
 * File UPDATE also fences FK-backed link insertion into an unlinked upload. */
export async function authorizeAttachmentDownload(params: Readonly<{
  org_id: string; user_id: string; sid: string; jwt_expires_at: number;
  file: typeof files.$inferSelect; signal: AbortSignal;
  /** Set by the drive routes only: a drive file's version is refused to every other caller (getVisibleAttachment). */
  driveFiles?: boolean;
}>) {
  const missing = () => new AttachmentDownloadAuthorityError('NOT_FOUND', 404);
  return db.transaction(async tx => {
    await tx.execute(sql`SET LOCAL lock_timeout = '250ms'`);
    await tx.execute(sql`SET LOCAL statement_timeout = '2s'`);
    params.signal.throwIfAborted();
    const [member] = await tx.select({ active: orgMembers.is_active, role: orgMembers.role }).from(orgMembers).where(and(
      eq(orgMembers.org_id, params.org_id), eq(orgMembers.user_id, params.user_id))).for('share');
    if (!member?.active) throw new AttachmentDownloadAuthorityError('INVALID_TOKEN', 401);
    // An upload into a document locks its drive, then the document, then
    // writes the file and its link (routes/upload.ts, in lib/drive-locks.ts's
    // order). Take the drives, then the documents, that link this file before
    // the file, in that order, each in id order. Every change to a drive's
    // members, links, default role, freezing or deletion locks the drive FOR
    // UPDATE, and every share change, move and delete of a document locks the
    // document, so those wait for this decision or it reads them.
    // A drive file's version (files in drives) locks the same way: its
    // drive with the documents' drives, in id order, then the drive_files
    // row, before the file. Every write to a drive file (a new version, a
    // rename, a move, the trash) locks its drive FOR UPDATE, then the
    // drive_files row FOR UPDATE (lib/drive-files.ts), so those wait for
    // this decision or it reads them.
    const linkedDocumentIds = tx.select({ id: documentAttachments.document_id }).from(documentAttachments).where(and(
      eq(documentAttachments.org_id, params.org_id), eq(documentAttachments.file_id, params.file.id)));
    const linkedDriveFileIds = tx.select({ id: driveFileVersions.drive_file_id }).from(driveFileVersions).where(and(
      eq(driveFileVersions.org_id, params.org_id), eq(driveFileVersions.file_id, params.file.id)));
    const lockedDrives = await tx.select({ id: drives.id }).from(drives).where(and(eq(drives.org_id, params.org_id), or(
      inArray(drives.id, tx.select({ id: documents.drive_id }).from(documents).where(and(eq(documents.org_id, params.org_id), inArray(documents.id, linkedDocumentIds)))),
      inArray(drives.id, tx.select({ id: driveFiles.drive_id }).from(driveFiles).where(and(eq(driveFiles.org_id, params.org_id), inArray(driveFiles.id, linkedDriveFileIds)))))))
      .orderBy(drives.id).for('share');
    const lockedDocuments = lockedDrives.length === 0 ? [] : await tx.select({ id: documents.id, drive_id: documents.drive_id }).from(documents)
      .where(and(eq(documents.org_id, params.org_id), inArray(documents.id, linkedDocumentIds))).orderBy(documents.id).for('share');
    const lockedDriveFiles = await tx.select({
      id: driveFiles.id, drive_id: driveFiles.drive_id, is_deleted: driveFiles.is_deleted, current_file_id: driveFiles.current_file_id,
    }).from(driveFiles).where(and(eq(driveFiles.org_id, params.org_id), inArray(driveFiles.id, linkedDriveFileIds)))
      .orderBy(driveFiles.id).for('share');
    // A drive file's version is SHARE-locked, so many people can read one at
    // once: no path links a drive file's bytes anywhere else (the claim
    // guards, lib/drive-file-guards.ts, and drive_file_versions' insert
    // trigger), so there is no link insertion to fence. Every other file
    // keeps the UPDATE lock that fences one.
    const fileQuery = tx.select().from(files).where(and(eq(files.org_id, params.org_id), eq(files.id, params.file.id)));
    const [file] = lockedDriveFiles.length > 0 ? await fileQuery.for('share') : await fileQuery.for('update');
    if (!file || file.storage_key !== params.file.storage_key || file.size_bytes !== params.file.size_bytes
      || file.content_sha256 !== params.file.content_sha256) throw missing();
    if (file.processing_status === 'blocked') throw new AttachmentDownloadAuthorityError('FILE_BLOCKED', 423);
    const messageLinks = await tx.select({ id: messageAttachments.message_id }).from(messageAttachments).where(and(
      eq(messageAttachments.org_id, params.org_id), eq(messageAttachments.file_id, file.id))).for('share');
    const taskLinks = await tx.select({ id: taskAttachments.task_id }).from(taskAttachments).where(and(
      eq(taskAttachments.org_id, params.org_id), eq(taskAttachments.file_id, file.id))).for('share');
    // The file's UPDATE lock fences new document links (their foreign key);
    // these SHARE locks fence `in_current` changing.
    const documentLinks = await tx.select({ id: documentAttachments.document_id }).from(documentAttachments).where(and(
      eq(documentAttachments.org_id, params.org_id), eq(documentAttachments.file_id, file.id))).for('share');
    const driveFileLinks = await tx.select({ drive_file_id: driveFileVersions.drive_file_id }).from(driveFileVersions).where(and(
      eq(driveFileVersions.org_id, params.org_id), eq(driveFileVersions.file_id, file.id))).for('share');
    const typed = messageLinks.length + taskLinks.length;
    if (driveFileLinks.length > 0) {
      // A drive file's version: its drive alone (canReadDriveFileAttachment).
      // Any other link fails closed; so does a file that moved to a drive
      // not locked above, the trash, and the switch being off. The caller's
      // seats in the chats that are members of the drive are SHARE-locked,
      // as the document branch below does, so a removal from one waits.
      if (!params.driveFiles || !driveFilesEnabled() || driveFileLinks.length !== 1 || typed > 0 || documentLinks.length > 0 || file.message_id || file.task_id) throw missing();
      const lockedDriveIds = new Set(lockedDrives.map((drive) => drive.id));
      const driveFile = lockedDriveFiles.find((row) => row.id === driveFileLinks[0]!.drive_file_id);
      if (!driveFile || driveFile.is_deleted || !lockedDriveIds.has(driveFile.drive_id)) throw missing();
      const current = driveFile.current_file_id === file.id;
      if (!current && member.role === 'guest') throw missing();
      // Chats holding a folder of the drive (doc_folder_links) are seats too: the file's folder may be under one.
      await tx.select({ space_id: spaceMembers.space_id }).from(spaceMembers)
        .where(and(eq(spaceMembers.user_id, params.user_id), sql`${spaceMembers.space_id} IN (SELECT ${driveMembers.principal_id} FROM ${driveMembers}
          WHERE ${driveMembers.org_id} = ${params.org_id} AND ${driveMembers.principal_type} = 'space' AND ${driveMembers.drive_id} = ${driveFile.drive_id}
          UNION SELECT file_folder_link.principal_id FROM doc_folder_links file_folder_link
          WHERE file_folder_link.org_id = ${params.org_id} AND file_folder_link.principal_type = 'space' AND file_folder_link.drive_id = ${driveFile.drive_id})`))
        .orderBy(spaceMembers.space_id).for('share');
      const admitted = await tx.execute(sql`SELECT ${visibleDriveFileIdSql(params.user_id, params.org_id, sql`${driveFile.id}`,
        current ? 'view' : 'edit')} AS ok`);
      if ((admitted.rows[0] as { ok?: unknown } | undefined)?.ok !== true) throw missing();
    } else {
      if (typed > 1) throw missing();
      const messageId = typed ? messageLinks[0]?.id : file.task_id ? undefined : file.message_id;
      const taskId = typed ? taskLinks[0]?.id : file.task_id;
      if (messageId) {
        let [parent] = await tx.select({ id: messages.id }).from(messages)
          .innerJoin(spaces, and(eq(messages.space_id, spaces.id), eq(spaces.org_id, params.org_id)))
          .innerJoin(spaceMembers, and(eq(spaceMembers.space_id, spaces.id), eq(spaceMembers.user_id, params.user_id)))
          .where(and(eq(messages.id, messageId), eq(messages.org_id, params.org_id), eq(messages.is_deleted, false))).for('share');
        if (!parent) {
          // Not in the space: a member of the workspace (never a guest) may still
          // read a public space before joining it. The message and space rows are
          // SHARE-locked; the caller's org membership row already is (above).
          [parent] = await tx.select({ id: messages.id }).from(messages)
            .innerJoin(spaces, and(eq(messages.space_id, spaces.id), eq(spaces.org_id, params.org_id)))
            .where(and(eq(messages.id, messageId), eq(messages.org_id, params.org_id), eq(messages.is_deleted, false),
              unjoinedPublicSpaceReadableSql(params.user_id))).for('share');
        }
        if (!parent) throw missing();
      } else if (taskId) {
        // UPDATE prevents concurrent FK-backed watcher/assignee insertion after
        // the grant inventory; existing relationship rows remain SHARE-locked.
        const [task] = await tx.select().from(tasks).where(and(eq(tasks.org_id, params.org_id), eq(tasks.id, taskId))).for('update');
        if (!task || task.is_deleted) throw missing();
        await tx.select({ id: projects.id }).from(projects).where(and(eq(projects.id, task.project_id), eq(projects.org_id, params.org_id))).for('share');
        await tx.select({ user_id: taskWatchers.user_id }).from(taskWatchers).where(and(eq(taskWatchers.task_id, taskId), eq(taskWatchers.user_id, params.user_id))).for('share');
        await tx.select({ user_id: taskAssignees.user_id }).from(taskAssignees).where(and(eq(taskAssignees.task_id, taskId), eq(taskAssignees.user_id, params.user_id))).for('share');
        const [visible] = await tx.select({ id: tasks.id }).from(tasks)
          .innerJoin(projects, and(eq(tasks.project_id, projects.id), eq(projects.org_id, params.org_id)))
          .where(and(eq(tasks.id, taskId), eq(tasks.org_id, params.org_id), eq(tasks.is_deleted, false), visibleTaskCondition(params.user_id)));
        if (!visible) throw missing();
      } else if (documentLinks.length > 0) {
        // In documents: only through them, the uploader included. The drives
        // and documents are SHARE-locked above, the caller's org_members row at
        // the start (a departure, a role change or an agent's pause updates
        // it), and here the caller's seats in the chats those drives and
        // documents grant to (chats holding a folder of those drives included),
        // so a removal from one waits too. A document that
        // moved to a drive not locked above, or a link to a document not locked
        // there, counts for nothing.
        const lockedDriveIds = new Set(lockedDrives.map((drive) => drive.id));
        const documentIds = lockedDocuments.filter((document) => lockedDriveIds.has(document.drive_id)).map((document) => document.id);
        if (documentIds.length === 0) throw missing();
        const driveIds = [...new Set(lockedDocuments.map((document) => document.drive_id))].filter((id) => lockedDriveIds.has(id));
        const grantingChats = sql`(SELECT ${driveMembers.principal_id} FROM ${driveMembers}
          WHERE ${driveMembers.org_id} = ${params.org_id} AND ${driveMembers.principal_type} = 'space' AND ${inArray(driveMembers.drive_id, driveIds)}
          UNION SELECT ${documentShares.principal_id} FROM ${documentShares}
          WHERE ${documentShares.org_id} = ${params.org_id} AND ${documentShares.principal_type} = 'space' AND ${inArray(documentShares.document_id, documentIds)}
          UNION SELECT doc_folder_link.principal_id FROM doc_folder_links doc_folder_link
          WHERE doc_folder_link.org_id = ${params.org_id} AND doc_folder_link.principal_type = 'space'
            AND doc_folder_link.drive_id IN (${sql.join(driveIds.map((id) => sql`${id}`), sql`, `)}))`;
        await tx.select({ space_id: spaceMembers.space_id }).from(spaceMembers)
          .where(and(eq(spaceMembers.user_id, params.user_id), sql`${spaceMembers.space_id} IN ${grantingChats}`))
          .orderBy(spaceMembers.space_id).for('share');
        const [admitted] = await tx.select({ id: documentAttachments.document_id }).from(documentAttachments).where(and(
          eq(documentAttachments.org_id, params.org_id), eq(documentAttachments.file_id, file.id),
          inArray(documentAttachments.document_id, documentIds), documentImageReadableSql(params.user_id, params.org_id))).limit(1);
        if (!admitted) throw missing();
      } else if (file.uploaded_by !== params.user_id) {
        // On no task, message or document and not the caller's upload: nobody
        // else's (getVisibleAttachment). Notes grant nothing since the move (F15).
        throw missing();
      }
    }
    // SID is last. Parent/member/link locks protect all preceding decisions
    // through its possible wait; sample both deadlines after the final query.
    const [session] = await tx.select({ expires_at: webSessions.expires_at, revoked_at: webSessions.revoked_at }).from(webSessions).where(and(
      eq(webSessions.id, params.sid), eq(webSessions.org_id, params.org_id), eq(webSessions.user_id, params.user_id))).for('share');
    params.signal.throwIfAborted();
    const deadline = Math.min(params.jwt_expires_at, session?.expires_at.getTime() ?? 0);
    if (!session || session.revoked_at || deadline <= Date.now()) throw new AttachmentDownloadAuthorityError('INVALID_TOKEN', 401);
    return { file, expires_at: deadline };
  });
}
