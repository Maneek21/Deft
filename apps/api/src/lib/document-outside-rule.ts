// When a link to a copy of a document works, and what ends one on its own
// (upgrade 0.3.0-preview.172.14). Apart from lib/document-outside-links.ts so
// that lib/drive-file-links.ts can call it: the two kinds of link end together
// when someone leaves, and one cleanup deletes those that ended.
//
// A link is worth no more than its maker: it works while they could still make
// it. An ended link is its row deleted, and its copy with it.
import { and, asc, eq, inArray, sql, type SQL } from 'drizzle-orm';
import { documents } from '@deft/db/documents';
import { documentOutsideLinks } from '@deft/db/document-outside-links';
import { auditLog } from '@deft/db/schema';
import { db } from './db.js';
import { visibleDocumentIdSql } from './document-access.js';

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** Not past its end. */
export const liveDocumentLinkSql = (): SQL => sql`(${documentOutsideLinks.expires_at} > now())`;

/**
 * For a query over document_outside_links: the link shows its copy now. It is
 * live; links are on for the workspace; its maker is still an active person of
 * the workspace, not a guest, and may still share the document (edit), which
 * nobody may once the document or its drive is in the trash or frozen.
 */
export function documentLinkWorksSql(): SQL {
  return sql`(${liveDocumentLinkSql()}
    AND NOT EXISTS (SELECT 1 FROM drive_file_link_settings link_setting
      WHERE link_setting.org_id = ${documentOutsideLinks.org_id} AND link_setting.enabled = false)
    AND EXISTS (SELECT 1 FROM org_members link_maker JOIN users link_maker_user ON link_maker_user.id = link_maker.user_id
      WHERE link_maker.org_id = ${documentOutsideLinks.org_id} AND link_maker.user_id = ${documentOutsideLinks.created_by}
        AND link_maker.is_active = true AND link_maker.role <> 'guest' AND link_maker_user.kind = 'human')
    AND ${visibleDocumentIdSql(sql`${documentOutsideLinks.created_by}`, sql`${documentOutsideLinks.org_id}`, sql`${documentOutsideLinks.document_id}`, 'edit')})`;
}

/** The links of these documents that work: for telling the person who restored or moved them that some work again. */
export async function workingDocumentLinkIds(reader: Pick<typeof db, 'select'>, orgId: string, documentIds: readonly string[]): Promise<string[]> {
  if (documentIds.length === 0) return [];
  const rows = await reader.select({ id: documentOutsideLinks.id }).from(documentOutsideLinks)
    .where(and(eq(documentOutsideLinks.org_id, orgId), inArray(documentOutsideLinks.document_id, [...documentIds]), documentLinkWorksSql()));
  return rows.map((row) => row.id);
}

/**
 * Someone leaves the workspace or becomes a guest: every link they made is
 * deleted with its copy, in the transaction that changes their membership.
 * Called by lib/drive-file-links.ts endMemberFileLinksInTx. The documents are
 * locked before the links, so deleting one never waits on this while this
 * waits on it.
 */
export async function endMemberDocumentLinksInTx(tx: Tx, orgId: string, userId: string, reason: 'maker_left' | 'maker_became_guest'): Promise<void> {
  const theirs = and(eq(documentOutsideLinks.org_id, orgId), eq(documentOutsideLinks.created_by, userId));
  const linked = await tx.selectDistinct({ id: documentOutsideLinks.document_id }).from(documentOutsideLinks).where(theirs);
  if (linked.length === 0) return;
  await tx.select({ id: documents.id }).from(documents)
    .where(and(eq(documents.org_id, orgId), inArray(documents.id, linked.map((row) => row.id)))).orderBy(asc(documents.id)).for('key share');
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
