// Drives and documents in the workspace export (spec 5.11 step 6; plan Task
// F17). The DRIVES_DOCUMENTS group sits next to NOTES_WIKI_EVENTS
// (datasets-knowledge.ts); S1 adds comments and their replies, and a later
// task drive files (P1).
//
// What the datasets hold:
// - the whole workspace: every live drive with its folders and members, and
//   every live document in it with its shares, versions and file links;
// - one person: the documents the one access check lets them open
//   (visibleDocumentIdSql, lib/document-access-sql.ts), the drives it lets
//   them view (visibleDriveIdSql) and those drives' folders. Of drive members
//   and shares, only the rows that name the person, as the member scope
//   keeps only the shares of a person's own notes. A document's folder and
//   parent page are named only when the person can see them, as GET
//   /api/documents/:id shows them (viewerDocumentColumns). History (version
//   bodies and authors, and the files only older content shows) and who
//   wrote a document (its created_by and last_edited_by) only for the
//   documents they can edit, and never for a guest, whatever their role
//   (spec 5.6; the 25 Nov consult; F17 fix round 1). Who created a drive or
//   folder, added a drive member or made a share only where Deft shows it
//   to them (actorSql; rule C4).
// - comments: the live threads, and their live replies, on the documents the
//   export holds, as GET /api/documents/:id/comments shows them to everyone
//   who can open the document; the people they name as the people rule
//   decides (workspaceUser). An agent's comment still waiting for approval is
//   stored deleted (lib/document-comments.ts), so it is never exported.
// Nothing deleted is in either: not a document in a drive's trash, a deleted
// folder or drive, or a document in a deleted drive. Deleting a folder moves
// its documents up to its parent folder or the drive root (deleteFolder,
// lib/documents.ts), so they are exported there; the ones it held in the
// trash stay out, as no deleted note is (NOT_INCLUDED). A note, note
// folder or canvas the notes move turned into a document or folder is
// exported only as that (unmovedLegacySourceSql, F15's ruling): its old row
// is never exported, so deleting the document, or removing text from it,
// reaches the export too.
//
// Planning memory (document-access-planning-db.test.ts): a statement holds at
// most one copy of each check it needs (the document check at view, at edit
// for history and authors, and the drive check). The documents and drives a
// statement keeps are a MATERIALIZED CTE, each checked once, then matched by
// id.
//
// Rows that hold a whole document (documents and versions, and the Markdown
// copies in render.ts) are fetched BODY_FETCH_LIMIT at a time.
//
// Like the access check, this module imports no database module: the export
// runs on its own snapshot (workspace-export-db.test.ts).
import { sql, type SQL } from 'drizzle-orm';
import { visibleDocumentIdSql, visibleDriveIdSql, type DocRole } from '../document-access-sql.js';
import { documentAttachmentReadableSql, fileReadableThroughDocumentSql, type DocumentAttachmentRefs } from '../document-attachment-access.js';
import { isGuestRole } from '../people-visibility-sql.js';
import { BODY_FETCH_LIMIT, col, type Dataset } from './datasets.js';
import { memberId, userKnown, workspaceAuthor, workspaceUser, type ExportContext } from './scope.js';

/** A guest never gets a document's history, whatever their role on it. */
function historyForbidden(ctx: ExportContext): boolean {
  return ctx.scope.kind === 'member' && isGuestRole(ctx.scope.role);
}

/** A live document of `orgId` in a live drive: one the whole-workspace export holds. */
function liveDocumentSql(orgId: string, ref: SQL): SQL {
  return sql`EXISTS (SELECT 1 FROM documents live_document
    JOIN drives live_home ON live_home.id = live_document.drive_id AND live_home.org_id = live_document.org_id
    WHERE live_document.id = ${ref} AND live_document.org_id = ${orgId} AND live_document.is_deleted = false AND live_home.is_deleted = false)`;
}

/**
 * True for a note, note folder or chat canvas (`ref`) the notes move (F14)
 * never turned into a document or folder (no note_document_map row). Moved
 * content is exported only as its document (DRIVES_DOCUMENTS), never
 * through the old row the move left read-only: that row is stale, so text
 * removed from the document, and the document's deletion, would otherwise
 * reach the export (F15's ruling, which replaces F17's deleted-document check).
 */
export function unmovedLegacySourceSql(orgId: string, legacyType: 'note' | 'note_folder' | 'canvas', ref: SQL): SQL {
  return sql`NOT EXISTS (SELECT 1 FROM note_document_map moved_source
    WHERE moved_source.org_id = ${orgId} AND moved_source.source_type = ${legacyType} AND moved_source.source_id = ${ref})`;
}

/** The ids (`id`) of the documents the export holds; for the member scope, those the person holds at least `min` on. */
function exportedDocumentIdsSql(ctx: ExportContext, min: DocRole = 'view'): SQL {
  const userId = memberId(ctx);
  if (userId) {
    return sql`SELECT exported_document.id FROM documents exported_document
      WHERE exported_document.org_id = ${ctx.orgId} AND exported_document.is_deleted = false
        AND ${visibleDocumentIdSql(userId, ctx.orgId, col('exported_document.id'), min)}`;
  }
  return sql`SELECT exported_document.id FROM documents exported_document
    JOIN drives exported_home ON exported_home.id = exported_document.drive_id AND exported_home.org_id = exported_document.org_id
    WHERE exported_document.org_id = ${ctx.orgId} AND exported_document.is_deleted = false AND exported_home.is_deleted = false`;
}

/** The documents whose history the export holds: every one, or those the person can edit; none for a guest. */
function historyDocumentIdsSql(ctx: ExportContext): SQL {
  return historyForbidden(ctx) ? sql`SELECT NULL::text AS id WHERE false` : exportedDocumentIdsSql(ctx, 'edit');
}

/**
 * Who wrote a document (`userRef`, a column of the document `documentId`):
 * for the whole workspace the author as workspaceAuthor names them; for a
 * person, only on a document they can edit (the `history_documents` CTE,
 * historyDocumentIdsSql, which the statement must define), and never for a
 * guest. Otherwise null.
 */
function documentAuthor(ctx: ExportContext, documentId: SQL, userRef: SQL): SQL {
  if (!memberId(ctx)) return workspaceAuthor(ctx, userRef);
  if (historyForbidden(ctx)) return sql`NULL::text`;
  return sql`CASE WHEN ${documentId} IN (SELECT history_documents.id FROM history_documents) THEN ${workspaceAuthor(ctx, userRef)} END`;
}

/** The `history_documents` CTE documentAuthor reads, where it reads one: a person's export that isn't a guest's. */
function authorsCte(ctx: ExportContext): SQL {
  return memberId(ctx) && !historyForbidden(ctx) ? sql`, history_documents AS MATERIALIZED (${historyDocumentIdsSql(ctx)})` : sql``;
}

/** The ids of the drives the export holds: every live drive, or those the person holds at least `min` on. */
function exportedDriveIdsSql(ctx: ExportContext, min: DocRole = 'view'): SQL {
  const userId = memberId(ctx);
  return sql`SELECT exported_drive.id FROM drives exported_drive
    WHERE exported_drive.org_id = ${ctx.orgId} AND exported_drive.is_deleted = false
      ${userId ? sql`AND ${visibleDriveIdSql(userId, ctx.orgId, col('exported_drive.id'), min)}` : sql``}`;
}

/**
 * The person a row names as its actor (`userRef`: who created a drive or
 * folder, added a drive member, made a share), held to what Deft shows the
 * person exporting (rule C4): the whole workspace names every actor; a
 * person sees one only where Deft shows it to them (`shown`, a condition
 * over the row, or never when null), and then as the people rule decides
 * (workspaceUser). Otherwise null.
 */
function actorSql(ctx: ExportContext, userRef: SQL, shown: SQL | null): SQL {
  if (!memberId(ctx)) return workspaceUser(ctx, userRef);
  return shown ? sql`CASE WHEN ${shown} THEN ${workspaceUser(ctx, userRef)} END` : sql`NULL::text`;
}

/** A CTE to add to a WITH list (`, name AS MATERIALIZED (…)`), for the member scope only: actorSql's `shown` reads it. */
function memberCte(ctx: ExportContext, name: string, body: () => SQL): SQL {
  return memberId(ctx) ? sql`, ${sql.raw(name)} AS MATERIALIZED (${body()})` : sql``;
}

/**
 * The person or chat a drive member or share row names (`alias`): for the
 * member scope only the person themselves; for the whole workspace a person
 * of this workspace or one of its chats, never anyone else's id.
 */
function exportedPrincipal(ctx: ExportContext, alias: string): SQL {
  const userId = memberId(ctx);
  const type = col(`${alias}.principal_type`);
  const id = col(`${alias}.principal_id`);
  if (userId) return sql`${type} = 'user' AND ${id} = ${userId}`;
  return sql`((${type} = 'user' AND ${userKnown(ctx, id)})
    OR (${type} = 'space' AND EXISTS (SELECT 1 FROM spaces principal_space WHERE principal_space.id = ${id} AND principal_space.org_id = ${ctx.orgId})))`;
}

/**
 * True when the export may show the file link `link` (a document_attachments
 * row): for the whole workspace, a live document's; for a person, as GET
 * /api/files decides (view while the file is in the document, edit when only
 * older versions show it; lib/document-attachment-access.ts), except that a
 * guest gets a file only while it is in the document.
 */
function documentLinkReadableSql(ctx: ExportContext, link: DocumentAttachmentRefs): SQL {
  const userId = memberId(ctx);
  if (!userId) return liveDocumentSql(ctx.orgId, link.documentId);
  if (historyForbidden(ctx)) return sql`(${link.inCurrent} AND ${visibleDocumentIdSql(userId, ctx.orgId, link.documentId)})`;
  return documentAttachmentReadableSql(userId, ctx.orgId, link);
}

const exportedImageLink = { documentId: col('exported_image_link.document_id'), inCurrent: col('exported_image_link.in_current') };

/**
 * For the file list (attachments.ts), a file documents link: true when one
 * of its links is one the export may show (documentLinkReadableSql). For a
 * person who isn't a guest, F10's own form (fileReadableThroughDocumentSql),
 * which GET /api/files runs. OFFSET 0 keeps PostgreSQL from planning the
 * EXISTS twice (F10).
 */
export function exportedDocumentFileSql(ctx: ExportContext, fileId: SQL): SQL {
  const userId = memberId(ctx);
  if (userId && !historyForbidden(ctx)) return fileReadableThroughDocumentSql(userId, ctx.orgId, fileId);
  return sql`EXISTS (SELECT 1 FROM document_attachments exported_image_link
    WHERE exported_image_link.org_id = ${ctx.orgId} AND exported_image_link.file_id = ${fileId}
      AND ${documentLinkReadableSql(ctx, exportedImageLink)} OFFSET 0)`;
}

/** documents/<id>.md (render.ts): each exported document's title and content, read once more. */
export function documentMarkdownQuery(ctx: ExportContext): SQL {
  return sql`WITH exported_documents AS MATERIALIZED (${exportedDocumentIdsSql(ctx)})
    SELECT export_document.id, export_document.title, export_document.content_json
    FROM documents export_document
    WHERE export_document.org_id = ${ctx.orgId} AND export_document.kind = 'document'
      AND export_document.id IN (SELECT exported_documents.id FROM exported_documents)
    ORDER BY export_document.created_at, export_document.id`;
}

/** spreadsheets/<id>.csv (render.ts): each exported spreadsheet's snapshot and computed values. */
export function documentSpreadsheetCsvQuery(ctx: ExportContext): SQL {
  return sql`WITH exported_documents AS MATERIALIZED (${exportedDocumentIdsSql(ctx)})
    SELECT export_document.id, export_sheet.snapshot_json, export_sheet.computed_json,
      (SELECT timezone FROM orgs WHERE id = ${ctx.orgId}) AS time_zone
    FROM documents export_document
    JOIN document_spreadsheets export_sheet
      ON export_sheet.document_id = export_document.id AND export_sheet.org_id = export_document.org_id
    WHERE export_document.org_id = ${ctx.orgId} AND export_document.kind = 'spreadsheet'
      AND export_document.id IN (SELECT exported_documents.id FROM exported_documents)
    ORDER BY export_document.created_at, export_document.id`;
}

export const DRIVES_DOCUMENTS: readonly Dataset[] = [
  {
    // A person is shown a personal drive's owner, as GET /api/drives shows it (`is_mine`, `owner_name` under the
    // people rule), and never who created a drive (driveShape, routes/drives.ts).
    path: 'data/drives.jsonl',
    query: (ctx) => sql`WITH exported_drives AS MATERIALIZED (${exportedDriveIdsSql(ctx)})
      SELECT export_drive.id, export_drive.name, export_drive.icon, export_drive.kind,
        ${actorSql(ctx, col('export_drive.owner_user_id'), sql`export_drive.kind = 'personal'`)} AS owner_user_id, export_drive.default_role,
        export_drive.agent_suggest_only, export_drive.knowledge_default, export_drive.frozen_at,
        ${actorSql(ctx, col('export_drive.created_by'), null)} AS created_by, export_drive.created_at, export_drive.updated_at
      FROM drives export_drive
      WHERE export_drive.org_id = ${ctx.orgId} AND export_drive.id IN (SELECT exported_drives.id FROM exported_drives)
      ORDER BY export_drive.created_at, export_drive.id`,
  },
  {
    // Who added a member: a person is shown it only on a drive they hold full on, as only full lists a drive's
    // members (GET /api/drives/:id/members).
    path: 'data/drive_members.jsonl',
    query: (ctx) => sql`WITH exported_drives AS MATERIALIZED (${exportedDriveIdsSql(ctx)})${memberCte(ctx, 'full_drives', () => exportedDriveIdsSql(ctx, 'full'))}
      SELECT drive_member.drive_id, drive_member.principal_type, drive_member.principal_id, drive_member.role, drive_member.is_link,
        ${actorSql(ctx, col('drive_member.added_by'), sql`drive_member.drive_id IN (SELECT full_drives.id FROM full_drives)`)} AS added_by,
        drive_member.created_at
      FROM drive_members drive_member
      WHERE drive_member.org_id = ${ctx.orgId} AND drive_member.drive_id IN (SELECT exported_drives.id FROM exported_drives)
        AND ${exportedPrincipal(ctx, 'drive_member')}
      ORDER BY drive_member.drive_id, drive_member.created_at, drive_member.id`,
  },
  {
    // Folders carry no access of their own: each is in the export with its drive. A person is never shown who
    // created a folder, as the drive tree doesn't show it (lib/documents.ts).
    path: 'data/doc_folders.jsonl',
    query: (ctx) => sql`WITH exported_drives AS MATERIALIZED (${exportedDriveIdsSql(ctx)})
      SELECT export_folder.id, export_folder.drive_id,
        CASE WHEN EXISTS (SELECT 1 FROM doc_folders parent_folder WHERE parent_folder.id = export_folder.parent_folder_id
            AND parent_folder.org_id = ${ctx.orgId} AND parent_folder.drive_id = export_folder.drive_id AND parent_folder.is_deleted = false)
          THEN export_folder.parent_folder_id END AS parent_folder_id,
        export_folder.name, export_folder.position,
        ${memberId(ctx) ? sql`NULL::text` : workspaceAuthor(ctx, col('export_folder.created_by'))} AS created_by,
        export_folder.created_at, export_folder.updated_at
      FROM doc_folders export_folder
      WHERE export_folder.org_id = ${ctx.orgId} AND export_folder.is_deleted = false
        AND export_folder.drive_id IN (SELECT exported_drives.id FROM exported_drives)
      ORDER BY export_folder.drive_id, export_folder.position, export_folder.id`,
  },
  {
    // The stored content as editor JSON (documents/<id>.md has it as Markdown). Never the live-editing state.
    // Who wrote it only for an editor who isn't a guest (documentAuthor).
    path: 'data/documents.jsonl',
    fetchLimit: BODY_FETCH_LIMIT,
    query: (ctx) => sql`WITH exported_documents AS MATERIALIZED (${exportedDocumentIdsSql(ctx)}),
        exported_drives AS MATERIALIZED (${exportedDriveIdsSql(ctx)})${authorsCte(ctx)}
      SELECT export_document.id, export_document.drive_id,
        CASE WHEN export_document.drive_id IN (SELECT exported_drives.id FROM exported_drives)
            AND EXISTS (SELECT 1 FROM doc_folders document_folder WHERE document_folder.id = export_document.folder_id
              AND document_folder.org_id = ${ctx.orgId} AND document_folder.drive_id = export_document.drive_id AND document_folder.is_deleted = false)
          THEN export_document.folder_id END AS folder_id,
        CASE WHEN export_document.parent_document_id IN (SELECT exported_documents.id FROM exported_documents)
          THEN export_document.parent_document_id END AS parent_document_id,
        export_document.kind, export_document.title, export_document.icon, export_document.position, export_document.content_json, export_document.is_template,
        ${documentAuthor(ctx, col('export_document.id'), col('export_document.created_by'))} AS created_by,
        ${documentAuthor(ctx, col('export_document.id'), col('export_document.last_edited_by'))} AS last_edited_by,
        export_document.last_edited_at, export_document.created_at, export_document.updated_at
      FROM documents export_document
      WHERE export_document.org_id = ${ctx.orgId} AND export_document.id IN (SELECT exported_documents.id FROM exported_documents)
      ORDER BY export_document.created_at, export_document.id`,
  },
  {
    // Current spreadsheet payloads (never ydoc_state, so historical/deleted Yjs history is never exposed under G2).
    // Always exported for accessible spreadsheets regardless of DEFT_SHEETS_ENABLED so backups never drop cell data.
    path: 'data/document_spreadsheets.jsonl',
    fetchLimit: BODY_FETCH_LIMIT,
    query: (ctx) => sql`WITH exported_documents AS MATERIALIZED (${exportedDocumentIdsSql(ctx)})
      SELECT export_sheet.document_id, export_sheet.format_version, export_sheet.snapshot_json, export_sheet.computed_json,
        export_sheet.row_count, export_sheet.col_count, export_sheet.populated_cell_count, export_sheet.size_bytes,
        export_sheet.computed_revision, export_sheet.created_at, export_sheet.updated_at
      FROM document_spreadsheets export_sheet
      WHERE export_sheet.org_id = ${ctx.orgId}
        AND export_sheet.document_id IN (SELECT exported_documents.id FROM exported_documents)
      ORDER BY export_sheet.created_at, export_sheet.document_id`,
  },
  {
    // Who made a share: a person is shown it only on a document they can edit, as only edit lists a document's
    // shares (GET /api/documents/:id/shares, guests included).
    path: 'data/document_shares.jsonl',
    query: (ctx) => sql`WITH exported_documents AS MATERIALIZED (${exportedDocumentIdsSql(ctx)})${memberCte(ctx, 'editable_documents', () => exportedDocumentIdsSql(ctx, 'edit'))}
      SELECT document_share.document_id, document_share.principal_type, document_share.principal_id, document_share.role,
        ${actorSql(ctx, col('document_share.shared_by'), sql`document_share.document_id IN (SELECT editable_documents.id FROM editable_documents)`)} AS shared_by,
        document_share.created_at
      FROM document_shares document_share
      WHERE document_share.org_id = ${ctx.orgId} AND document_share.document_id IN (SELECT exported_documents.id FROM exported_documents)
        AND ${exportedPrincipal(ctx, 'document_share')}
      ORDER BY document_share.document_id, document_share.created_at, document_share.id`,
  },
  {
    // Saved versions with their content, as GET /api/documents/:id/versions/:vid gives them to an editor. A
    // version whose content was removed from history keeps only its details. Its authors are history too: a row
    // is here only for an editor who isn't a guest.
    path: 'data/document_versions.jsonl',
    fetchLimit: BODY_FETCH_LIMIT,
    query: (ctx) => sql`WITH history_documents AS MATERIALIZED (${historyDocumentIdsSql(ctx)})
      SELECT export_version.id, export_version.document_id, export_version.kind, export_version.name, export_version.title,
        CASE WHEN export_version.content_removed_at IS NULL THEN export_version.content_json END AS content_json,
        export_version.size_bytes, ${workspaceAuthor(ctx, col('export_version.created_by'))} AS created_by,
        ${workspaceAuthor(ctx, col('export_version.agent_user_id'))} AS agent_user_id,
        export_version.content_removed_at, export_version.created_at
      FROM document_versions export_version
      WHERE export_version.org_id = ${ctx.orgId} AND export_version.document_id IN (SELECT history_documents.id FROM history_documents)
      ORDER BY export_version.document_id, export_version.created_at, export_version.id`,
  },
  {
    // Comment threads on the exported documents (S1), live ones only, with who wrote and resolved them.
    path: 'data/document_comments.jsonl',
    query: (ctx) => sql`WITH exported_documents AS MATERIALIZED (${exportedDocumentIdsSql(ctx)})
      SELECT export_comment.id, export_comment.document_id, export_comment.block_id, export_comment.anchor, export_comment.body_json,
        ${workspaceUser(ctx, col('export_comment.author_user_id'))} AS author_user_id,
        ${workspaceUser(ctx, col('export_comment.agent_user_id'))} AS agent_user_id,
        export_comment.resolved_at, ${workspaceUser(ctx, col('export_comment.resolved_by'))} AS resolved_by,
        export_comment.created_at, export_comment.updated_at
      FROM document_comments export_comment
      WHERE export_comment.org_id = ${ctx.orgId} AND export_comment.is_deleted = false
        AND export_comment.document_id IN (SELECT exported_documents.id FROM exported_documents)
      ORDER BY export_comment.document_id, export_comment.created_at, export_comment.id`,
  },
  {
    // The live replies in those threads.
    path: 'data/document_comment_replies.jsonl',
    query: (ctx) => sql`WITH exported_documents AS MATERIALIZED (${exportedDocumentIdsSql(ctx)})
      SELECT export_reply.id, export_reply.comment_id, export_reply.body_json,
        ${workspaceUser(ctx, col('export_reply.author_user_id'))} AS author_user_id,
        ${workspaceUser(ctx, col('export_reply.agent_user_id'))} AS agent_user_id,
        export_reply.created_at, export_reply.updated_at
      FROM document_comment_replies export_reply
      JOIN document_comments reply_thread ON reply_thread.id = export_reply.comment_id AND reply_thread.org_id = export_reply.org_id
      WHERE export_reply.org_id = ${ctx.orgId} AND export_reply.is_deleted = false AND reply_thread.is_deleted = false
        AND reply_thread.document_id IN (SELECT exported_documents.id FROM exported_documents)
      ORDER BY export_reply.comment_id, export_reply.created_at, export_reply.id`,
  },
  {
    // The files a document uses (each listed in files.jsonl, with its bytes in attachments/). `in_current` is
    // false for a file only older versions show.
    path: 'data/document_attachments.jsonl',
    query: (ctx) => sql`SELECT document_file.document_id, document_file.file_id, document_file.in_current,
        ${workspaceAuthor(ctx, col('document_file.added_by'))} AS added_by, document_file.created_at
      FROM document_attachments document_file
      WHERE document_file.org_id = ${ctx.orgId}
        AND EXISTS (SELECT 1 FROM files linked_file WHERE linked_file.id = document_file.file_id AND linked_file.org_id = ${ctx.orgId})
        AND ${documentLinkReadableSql(ctx, { documentId: col('document_file.document_id'), inCurrent: col('document_file.in_current') })}
      ORDER BY document_file.document_id, document_file.created_at, document_file.id`,
  },
];
