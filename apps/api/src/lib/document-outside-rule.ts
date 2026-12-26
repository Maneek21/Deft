// When a link to a copy of a document works, and what ends one on its own
// (upgrade 0.3.0-preview.172.14). Apart from lib/document-outside-links.ts so
// that lib/drive-file-links.ts can call it: the two kinds of link end together
// when someone leaves, and one cleanup deletes those that ended.
//
// A link is worth no more than its maker while they are here: it works while
// they could still make it. When they leave, the links they could still make
// then are kept until their end date (kept_in_drive_id is set), and hang on the
// document being in the drive it was in then and on nobody. An ended link is
// its row deleted, and its copy with it.
import { and, asc, eq, inArray, isNull, or, sql, type SQL } from 'drizzle-orm';
import { documents } from '@deft/db/documents';
import { documentOutsideLinks } from '@deft/db/document-outside-links';
import { auditLog } from '@deft/db/schema';
import { db } from './db.js';
import { visibleDocumentIdSql, visibleDriveIdSql } from './document-access.js';
import type { StayingLink } from './drive-file-links.js';

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** Not past its end. */
export const liveDocumentLinkSql = (): SQL => sql`(${documentOutsideLinks.expires_at} > now())`;

/** For a query over document_outside_links: its maker is an active person of the workspace, not a guest. */
const makerMayShareSql = (): SQL => sql`EXISTS (SELECT 1 FROM org_members link_maker JOIN users link_maker_user ON link_maker_user.id = link_maker.user_id
      WHERE link_maker.org_id = ${documentOutsideLinks.org_id} AND link_maker.user_id = ${documentOutsideLinks.created_by}
        AND link_maker.is_active = true AND link_maker.role <> 'guest' AND link_maker_user.kind = 'human')`;
/** And may share the document (edit), which nobody may once the document or its drive is in the trash or frozen. */
const makerEditsSql = (): SQL =>
  visibleDocumentIdSql(sql`${documentOutsideLinks.created_by}`, sql`${documentOutsideLinks.org_id}`, sql`${documentOutsideLinks.document_id}`, 'edit');

/**
 * For a query over document_outside_links: the link shows its copy now. It is
 * live, and links are on for the workspace. While its maker is here, they may
 * still share the document. A link kept when its maker left needs the document
 * live in the drive it was in then, frozen or not, and that drive not deleted.
 */
export function documentLinkWorksSql(): SQL {
  return sql`(${liveDocumentLinkSql()}
    AND NOT EXISTS (SELECT 1 FROM drive_file_link_settings link_setting
      WHERE link_setting.org_id = ${documentOutsideLinks.org_id} AND link_setting.enabled = false)
    AND CASE WHEN ${documentOutsideLinks.kept_in_drive_id} IS NULL THEN ${makerMayShareSql()} AND ${makerEditsSql()}
      ELSE EXISTS (SELECT 1 FROM documents kept_document
        JOIN drives kept_drive ON kept_drive.org_id = kept_document.org_id AND kept_drive.id = kept_document.drive_id
        WHERE kept_document.org_id = ${documentOutsideLinks.org_id} AND kept_document.id = ${documentOutsideLinks.document_id}
          AND kept_document.drive_id = ${documentOutsideLinks.kept_in_drive_id}
          AND kept_document.is_deleted = false AND kept_drive.is_deleted = false) END)`;
}

/** The links of these documents that work: for telling the person who restored or moved them that some work again. */
export async function workingDocumentLinkIds(reader: Pick<typeof db, 'select'>, orgId: string, documentIds: readonly string[]): Promise<string[]> {
  if (documentIds.length === 0) return [];
  const rows = await reader.select({ id: documentOutsideLinks.id }).from(documentOutsideLinks)
    .where(and(eq(documentOutsideLinks.org_id, orgId), sql`${documentOutsideLinks.document_id} = ANY(${sql.param([...documentIds])}::text[])`, documentLinkWorksSql()));
  return rows.map((row) => row.id);
}

/** The links of `userId` that still hang on them: one kept from an earlier membership is not theirs any more. */
const theirLinks = (orgId: string, userId: string) => and(
  eq(documentOutsideLinks.org_id, orgId), eq(documentOutsideLinks.created_by, userId), isNull(documentOutsideLinks.kept_in_drive_id));

/**
 * The links that stay when `userId` leaves, as lib/drive-file-links.ts
 * stayingFileLinks: those of documents they can edit. Nobody can edit one in
 * the trash; its link stays when they can edit its drive, and is not `ready`.
 */
export async function stayingDocumentLinks(reader: Pick<typeof db, 'select'>, orgId: string, userId: string): Promise<Array<StayingLink & { ready: boolean }>> {
  const editsDrive = visibleDriveIdSql(sql`${documentOutsideLinks.created_by}`, sql`${documentOutsideLinks.org_id}`, sql`${documents.drive_id}`, 'edit');
  return reader.select({ id: documentOutsideLinks.id, drive_id: documents.drive_id, ready: sql<boolean>`(${documents.is_deleted} = false)` }).from(documentOutsideLinks)
    .innerJoin(documents, and(eq(documents.org_id, documentOutsideLinks.org_id), eq(documents.id, documentOutsideLinks.document_id)))
    .where(and(theirLinks(orgId, userId), liveDocumentLinkSql(), makerMayShareSql(), or(makerEditsSql(), and(eq(documents.is_deleted, true), editsDrive))));
}

/** Someone leaves: `staying` stand on their own from now on, unless one was turned off meanwhile. */
async function keepDocumentLinksInTx(tx: Tx, orgId: string, userId: string, staying: readonly StayingLink[]): Promise<void> {
  const { rows } = await tx.execute<{ id: string; document_id: string }>(sql`UPDATE document_outside_links
    SET kept_in_drive_id = staying.drive_id, updated_at = now()
    FROM jsonb_to_recordset(${JSON.stringify(staying.map(({ id, drive_id }) => ({ id, drive_id })))}::jsonb) AS staying(id text, drive_id text)
    WHERE document_outside_links.id = staying.id AND ${theirLinks(orgId, userId)} AND ${liveDocumentLinkSql()}
    RETURNING document_outside_links.id, document_outside_links.document_id`);
  if (rows.length === 0) return;
  await tx.insert(auditLog).values(rows.map((link) => ({
    org_id: orgId, actor_type: 'system', actor_id: 'file-links', action: 'document.link_kept', entity_type: 'document',
    entity_id: link.document_id, metadata: { link_id: link.id, reason: 'maker_left', maker_id: userId },
  })));
}

/**
 * Someone leaves the workspace or becomes a guest, in the transaction that
 * changes their membership. When they leave, the links in `staying` are kept;
 * every other link that hangs on them is deleted with its copy. Called by
 * lib/drive-file-links.ts endMemberFileLinksInTx. The documents are locked
 * before the links, so deleting one never waits on this while this waits on it.
 */
export async function endMemberDocumentLinksInTx(
  tx: Tx, orgId: string, userId: string, reason: 'maker_left' | 'maker_became_guest', staying: readonly StayingLink[],
): Promise<void> {
  const theirs = theirLinks(orgId, userId);
  const linked = await tx.selectDistinct({ id: documentOutsideLinks.document_id }).from(documentOutsideLinks).where(theirs);
  if (linked.length === 0) return;
  await tx.select({ id: documents.id }).from(documents)
    .where(and(eq(documents.org_id, orgId), inArray(documents.id, linked.map((row) => row.id)))).orderBy(asc(documents.id)).for('key share');
  if (staying.length > 0) await keepDocumentLinksInTx(tx, orgId, userId, staying);
  const ended = await tx.delete(documentOutsideLinks).where(theirs)
    .returning({ id: documentOutsideLinks.id, document_id: documentOutsideLinks.document_id });
  if (ended.length === 0) return;
  await tx.insert(auditLog).values(ended.map((link) => ({
    org_id: orgId, actor_type: 'system', actor_id: 'file-links', action: 'document.link_turned_off', entity_type: 'document',
    entity_id: link.document_id, metadata: { link_id: link.id, reason, maker_id: userId },
  })));
}

/** The cleanup, for every workspace: links past their end are deleted with their copies, at most `limit` a run. */
export async function sweepEndedDocumentLinks(limit = 1000): Promise<void> {
  await db.execute(sql`DELETE FROM document_outside_links WHERE id IN (
    SELECT ended.id FROM document_outside_links ended WHERE ended.expires_at <= now()
    ORDER BY ended.expires_at LIMIT ${limit} FOR UPDATE SKIP LOCKED)`);
}
