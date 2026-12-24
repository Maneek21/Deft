// Links to a copy of a document (upgrade 0.3.0-preview.172.14): whoever holds
// one reads the copy without an account, until the link ends or is turned
// off. They are the links of lib/drive-file-links.ts with a copy in place of a
// file version: the same token (random, looked up by its hash, kept encrypted
// to copy the link again, after `#` in the address), ends, number of links,
// workspace switch and audit entries. The routes are
// routes/document-outside-links.ts, and the two open ones are with the file
// links' (routes/drive-file-links.ts).
//
// - The copy (lib/document-outside-copy.ts) is made when the person looks at
//   the preview and made again when they make the link: `fingerprint` is the
//   hash of what they saw, and a copy that would differ is refused. So a link
//   never shows more than its preview did.
// - Making, seeing, copying, updating and turning off needs edit on the
//   document, which is what sharing it needs, and a person who is not a guest.
//   Spreadsheets have no links.
// - The images stay the document's own files. A link names them by number; it
//   gives one only while the link works and its maker may read the file (or,
//   for a link kept when its maker left, while the file is still the
//   document's), with the type its bytes were checked to have.
//
// Locks: the actor, then the document's drive and the document
// (lib/document-shares.ts lockPageInTx), then its links.
import { createHash, randomBytes } from 'node:crypto';
import { and, desc, eq, sql } from 'drizzle-orm';
import { documents } from '@deft/db/documents';
import { documentOutsideLinkImages, documentOutsideLinks } from '@deft/db/document-outside-links';
import { files, orgMembers, orgs, users } from '@deft/db/schema';
import { nativeMentionRef } from '@deft/shared';
import { COLLAB_LIMITS } from '../collab/limits.js';
import { getVisibleAttachment, keptLinkPicture } from './attachment-access.js';
import { logAuditEvent } from './audit.js';
import { db } from './db.js';
import { documentRoleFor, roleAtLeast, visibleDocumentIdSql, visibleDriveIdSql } from './document-access.js';
import { loadReadableDocumentAttachments } from './document-export.js';
import { imageFileIds } from './document-images.js';
import { outsideCopy, personIdsIn, workspaceHosts, type OutsideCopy, type OutsideNode } from './document-outside-copy.js';
import { documentLinkWorksSql, liveDocumentLinkSql } from './document-outside-rule.js';
import { lockPageInTx } from './document-shares.js';
import { currentDocumentJson } from './document-versions.js';
import { DocumentRefusal } from './documents.js';
import {
  FILE_LINK_PAGE, MAX_LIVE_FILE_LINKS, fileLinksEnabled, hashToken, listWorkspaceFileLinks, type FileLinkCursor, type FileLinkDays,
} from './drive-file-links.js';
import { lockActorInTx, type DriveActor } from './drive-locks.js';
import { decrypt, encrypt } from './encryption.js';
import { localFileStore } from './file-store.js';
import { withImpexProcessingSlot } from './impex-admission.js';
import { inspectRasterImage } from './impex-image.js';
import { resolveNativeMentions } from './native-mentions.js';
import { reserveStorage } from './workspace-limits.js';

type Reader = Pick<typeof db, 'select' | 'execute'>;
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** What a copy can hold of images; one past these is left out. */
export const COPY_IMAGE_LIMITS = { count: 100, bytes: 10 * 1024 * 1024, totalBytes: 100 * 1024 * 1024 };

/** The page's address in the web app. The token is after `#`. */
const pathOf = (token: string) => `/d-shared#${token}`;

const notFound = () => new DocumentRefusal(404, 'NOT_FOUND', 'Document not found');
const linkNotFound = () => new DocumentRefusal(404, 'NOT_FOUND', 'Link not found');
const linksOff = () => new DocumentRefusal(403, 'LINKS_OFF', 'Links outside are turned off for this workspace');
const linkNotWorking = () => new DocumentRefusal(409, 'LINK_NOT_WORKING', 'This link doesn’t work right now');
const changed = () => new DocumentRefusal(409, 'COPY_CHANGED', 'The document changed. Look at the preview again.');

// ---------------------------------------------------------------------------
// Who

/** The document's title, when the caller may share it outside; 404 when they can't see it, 400 for a spreadsheet, else 403. */
async function requireSharer(reader: Reader, actor: DriveActor, documentId: string): Promise<{ title: string }> {
  const role = await documentRoleFor(actor.id, actor.org_id, documentId, reader);
  if (!role) throw notFound();
  if (!roleAtLeast(role, 'edit')) throw new DocumentRefusal(403, 'FORBIDDEN_ROLE', 'You need edit access to this document');
  const [person] = await reader.select({ role: orgMembers.role, kind: users.kind }).from(orgMembers)
    .innerJoin(users, eq(users.id, orgMembers.user_id))
    .where(and(eq(orgMembers.org_id, actor.org_id), eq(orgMembers.user_id, actor.id), eq(orgMembers.is_active, true))).limit(1);
  if (!person || person.role === 'guest' || person.kind !== 'human') {
    throw new DocumentRefusal(403, 'FORBIDDEN_ROLE', 'Only members can share a document outside the workspace');
  }
  const [document] = await reader.select({ title: documents.title, kind: documents.kind }).from(documents)
    .where(and(eq(documents.org_id, actor.org_id), eq(documents.id, documentId), eq(documents.is_deleted, false))).limit(1);
  if (!document) throw notFound();
  if (document.kind === 'spreadsheet') throw new DocumentRefusal(400, 'WRONG_DOCUMENT_KIND', 'Spreadsheets can’t be shared outside');
  return document;
}

/** The document locked for a change to its links, and the right to share it asked again under the locks. */
async function lockSharedDocumentInTx(tx: Tx, actor: DriveActor, documentId: string): Promise<void> {
  await lockActorInTx(tx, actor);
  await lockPageInTx(tx, actor.org_id, documentId);
  await requireSharer(tx, actor, documentId);
}

// ---------------------------------------------------------------------------
// The copy

type CopyImage = { file_id: string; mime_type: string; content_sha256: string };
type MadeCopy = OutsideCopy & { images: CopyImage[]; bytes: number; fingerprint: string };

/** The document's images that can be shown outside: readable to the caller, and bytes that are a picture (never SVG). */
async function shownImages(actor: DriveActor, documentId: string, wanted: readonly string[]) {
  const shown = new Map<string, CopyImage & { width: number; height: number; filename: string }>();
  if (wanted.length === 0) return shown;
  const readable = await loadReadableDocumentAttachments(actor.org_id, actor.id, documentId);
  let total = 0;
  for (const fileId of wanted) {
    const file = readable.get(fileId);
    if (shown.size >= COPY_IMAGE_LIMITS.count || !file || file.size_bytes <= 0 || file.size_bytes > COPY_IMAGE_LIMITS.bytes) continue;
    if (total + file.size_bytes > COPY_IMAGE_LIMITS.totalBytes) continue;
    // The question asked again whenever the image is sent.
    if (!(await getVisibleAttachment(fileId, actor.org_id, actor.id))) continue;
    let data: Buffer;
    try { data = await localFileStore.get(file.storage_key, { maxBytes: COPY_IMAGE_LIMITS.bytes }); } catch { continue; }
    const content_sha256 = `sha256:${createHash('sha256').update(data).digest('hex')}`;
    if (data.byteLength !== file.size_bytes || (file.content_sha256 && file.content_sha256 !== content_sha256)) continue;
    const picture = inspectRasterImage(file.filename, data);
    if (!picture) continue;
    total += data.byteLength;
    shown.set(fileId, { file_id: fileId, mime_type: picture.mimeType, content_sha256, width: picture.width, height: picture.height, filename: file.filename });
  }
  return shown;
}

/** The names of the people mentioned, as the caller sees them. */
async function peopleNames(actor: DriveActor, ids: readonly string[]): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  const refs = ids.flatMap((id) => { try { return [nativeMentionRef('person', id)]; } catch { return []; } });
  for (let i = 0; i < refs.length; i += 50) {
    for (const found of await resolveNativeMentions({ orgId: actor.org_id, userId: actor.id }, refs.slice(i, i + 50))) {
      if (found.state === 'available' && found.label) names.set(found.ref.resource_id, found.label);
    }
  }
  return names;
}

/**
 * The document as it is now, copied for outside. `webOrigin` is the address
 * the caller's browser has the app at: with the configured ones, it says which
 * addresses in the text are the workspace's own.
 */
async function makeCopy(actor: DriveActor, documentId: string, title: string, webOrigin: string | undefined): Promise<MadeCopy> {
  return withImpexProcessingSlot(1, async () => {
    const content = await currentDocumentJson(actor.org_id, documentId);
    const [people, images] = [await peopleNames(actor, personIdsIn(content)), await shownImages(actor, documentId, imageFileIds(content))];
    const hosts = workspaceHosts([process.env.DEFT_PUBLIC_URL, process.env.NEXT_PUBLIC_APP_URL, process.env.NEXT_PUBLIC_API_URL, webOrigin]);
    const copy = outsideCopy({ title, content, hosts, people, images });
    const kept = copy.imageFileIds.map((id) => images.get(id)!).map(({ file_id, mime_type, content_sha256 }) => ({ file_id, mime_type, content_sha256 }));
    const text = JSON.stringify([copy.title, copy.content]);
    const bytes = Buffer.byteLength(text);
    if (bytes > COLLAB_LIMITS.docMaxBytes) throw new DocumentRefusal(413, 'TOO_LARGE', 'The document is too large to share outside');
    return { ...copy, images: kept, bytes, fingerprint: createHash('sha256').update(text).update(JSON.stringify(kept)).digest('hex') };
  });
}

const workspaceName = async (orgId: string) => (await db.select({ name: orgs.name }).from(orgs).where(eq(orgs.id, orgId)).limit(1))[0]?.name ?? '';

/** What someone outside would see, and what was left out. Its images are the document's files, which the caller can read. Changes nothing. */
export async function previewDocumentCopy(actor: DriveActor, documentId: string, webOrigin: string | undefined) {
  const { title } = await requireSharer(db, actor, documentId);
  if (!(await fileLinksEnabled(db, actor.org_id))) throw linksOff();
  const copy = await makeCopy(actor, documentId, title, webOrigin);
  return {
    page: { workspace_name: await workspaceName(actor.org_id), title: copy.title, content: copy.content },
    images: copy.imageFileIds, left_out: copy.leftOut, fingerprint: copy.fingerprint,
  };
}

/**
 * The copy the caller agreed to: made again, and refused when it is not the
 * one they saw. With `linkId`, it is to take the place of that link's copy.
 * What refuses the request without looking at the document is asked first.
 */
async function agreedCopy(actor: DriveActor, documentId: string, fingerprint: string, webOrigin: string | undefined, linkId?: string): Promise<MadeCopy> {
  const { title } = await requireSharer(db, actor, documentId);
  if (!(await fileLinksEnabled(db, actor.org_id))) throw linksOff();
  const replaced = linkId === undefined ? 0 : (await requireWorkingLink(db, actor, documentId, linkId)).bytes;
  const copy = await makeCopy(actor, documentId, title, webOrigin);
  if (copy.fingerprint !== fingerprint) throw changed();
  // It counts in the workspace's storage: refused when that is full, as a file is. One no larger than the copy it replaces always fits.
  if (copy.bytes > replaced) (await reserveStorage(localFileStore.rootDir, copy.bytes - replaced))();
  return copy;
}

async function putImagesInTx(tx: Tx, orgId: string, linkId: string, images: readonly CopyImage[]): Promise<void> {
  if (images.length === 0) return;
  await tx.insert(documentOutsideLinkImages).values(images.map((image, position) => ({ org_id: orgId, link_id: linkId, position, ...image })));
}

// ---------------------------------------------------------------------------
// A document's links

const linkColumns = () => ({
  id: documentOutsideLinks.id, created_by_name: users.name, created_at: documentOutsideLinks.created_at, expires_at: documentOutsideLinks.expires_at,
  copied_at: documentOutsideLinks.copied_at, open_count: documentOutsideLinks.open_count, last_opened_at: documentOutsideLinks.last_opened_at,
  works: sql<boolean>`${documentLinkWorksSql()}`,
  kept: sql<boolean>`(${documentOutsideLinks.kept_in_drive_id} IS NOT NULL)`,
  // Its maker left, and is not back.
  maker_left: sql<boolean>`(${documentOutsideLinks.kept_in_drive_id} IS NOT NULL AND NOT EXISTS (SELECT 1 FROM org_members link_maker_here
    WHERE link_maker_here.org_id = ${documentOutsideLinks.org_id} AND link_maker_here.user_id = ${documentOutsideLinks.created_by} AND link_maker_here.is_active = true))`,
  // Kept, and its document is in another drive now.
  moved: sql<boolean>`EXISTS (SELECT 1 FROM documents moved_document WHERE moved_document.org_id = ${documentOutsideLinks.org_id}
    AND moved_document.id = ${documentOutsideLinks.document_id} AND moved_document.drive_id <> ${documentOutsideLinks.kept_in_drive_id})`,
});
type LinkRow = { created_at: Date; expires_at: Date; copied_at: Date; last_opened_at: Date | null };
const withIsoDates = <T extends LinkRow>(row: T) => ({
  ...row, created_at: row.created_at.toISOString(), expires_at: row.expires_at.toISOString(), copied_at: row.copied_at.toISOString(),
  last_opened_at: row.last_opened_at?.toISOString() ?? null,
});
const linkOf = (actor: DriveActor, documentId: string, linkId: string) => and(
  eq(documentOutsideLinks.org_id, actor.org_id), eq(documentOutsideLinks.document_id, documentId), eq(documentOutsideLinks.id, linkId));

/** A link of the document that works; 404 when it has no such link, 409 when it doesn't work now. */
async function requireWorkingLink(reader: Reader, actor: DriveActor, documentId: string, linkId: string): Promise<{ token: string; bytes: number }> {
  const [link] = await reader.select({ token: documentOutsideLinks.token_encrypted, bytes: documentOutsideLinks.copy_bytes, works: sql<boolean>`${documentLinkWorksSql()}` })
    .from(documentOutsideLinks).where(and(linkOf(actor, documentId, linkId), liveDocumentLinkSql())).limit(1);
  if (!link) throw linkNotFound();
  if (!link.works) throw linkNotWorking();
  return link;
}

/** A document's live links, newest first; `works` is false while the maker can't share it or, for a kept one, while the document is elsewhere (`moved`). */
export async function listDocumentLinks(actor: DriveActor, documentId: string) {
  await requireSharer(db, actor, documentId);
  const enabled = await fileLinksEnabled(db, actor.org_id);
  const rows = await db.select(linkColumns()).from(documentOutsideLinks).leftJoin(users, eq(users.id, documentOutsideLinks.created_by))
    .where(and(eq(documentOutsideLinks.org_id, actor.org_id), eq(documentOutsideLinks.document_id, documentId), liveDocumentLinkSql()))
    .orderBy(desc(documentOutsideLinks.created_at), desc(documentOutsideLinks.id));
  return { enabled, links: rows.map(withIsoDates) };
}

/** A new link to the copy the caller saw. */
export async function createDocumentLink(actor: DriveActor, documentId: string, input: { days: FileLinkDays; fingerprint: string }, webOrigin?: string) {
  const copy = await agreedCopy(actor, documentId, input.fingerprint, webOrigin);
  const token = randomBytes(32).toString('base64url');
  return db.transaction(async (tx) => {
    await lockSharedDocumentInTx(tx, actor, documentId);
    if (!(await fileLinksEnabled(tx, actor.org_id))) throw linksOff();
    const [live] = await tx.select({ count: sql<number>`count(*)::int` }).from(documentOutsideLinks)
      .where(and(eq(documentOutsideLinks.org_id, actor.org_id), eq(documentOutsideLinks.document_id, documentId), liveDocumentLinkSql()));
    if ((live?.count ?? 0) >= MAX_LIVE_FILE_LINKS) {
      throw new DocumentRefusal(409, 'TOO_MANY_LINKS', `A document can have ${MAX_LIVE_FILE_LINKS} links at a time. Turn one off first.`);
    }
    const [made] = await tx.insert(documentOutsideLinks).values({
      org_id: actor.org_id, document_id: documentId, token_hash: hashToken(token), token_encrypted: encrypt(token),
      title: copy.title, content: copy.content, copy_bytes: copy.bytes, created_by: actor.id,
      // Without a time zone, as the column is: a day whose clock changes is as long as any other.
      expires_at: sql`now()::timestamp + make_interval(days => ${input.days})`,
    }).returning({ id: documentOutsideLinks.id, expires_at: documentOutsideLinks.expires_at });
    if (!made) throw new Error('Link insert returned no row');
    await putImagesInTx(tx, actor.org_id, made.id, copy.images);
    await logAuditEvent({
      orgId: actor.org_id, actorType: 'user', actorId: actor.id, action: 'document.link_made', entityType: 'document', entityId: documentId,
      metadata: { link_id: made.id, expires_at: made.expires_at.toISOString() },
    }, tx);
    return { link: { id: made.id, expires_at: made.expires_at.toISOString() }, path: pathOf(token) };
  });
}

/** Puts the copy the caller saw in place of the link's own, while the link works. The address and the end stay. */
export async function updateDocumentLinkCopy(actor: DriveActor, documentId: string, linkId: string, fingerprint: string, webOrigin?: string): Promise<void> {
  const copy = await agreedCopy(actor, documentId, fingerprint, webOrigin, linkId);
  await db.transaction(async (tx) => {
    await lockSharedDocumentInTx(tx, actor, documentId);
    if (!(await fileLinksEnabled(tx, actor.org_id))) throw linksOff();
    await requireWorkingLink(tx, actor, documentId, linkId);
    const [updated] = await tx.update(documentOutsideLinks)
      .set({ title: copy.title, content: copy.content, copy_bytes: copy.bytes, copied_at: sql`now()`, updated_at: sql`now()` })
      .where(and(linkOf(actor, documentId, linkId), documentLinkWorksSql())).returning({ id: documentOutsideLinks.id });
    if (!updated) throw linkNotWorking();
    await tx.delete(documentOutsideLinkImages).where(and(eq(documentOutsideLinkImages.org_id, actor.org_id), eq(documentOutsideLinkImages.link_id, linkId)));
    await putImagesInTx(tx, actor.org_id, linkId, copy.images);
    await logAuditEvent({
      orgId: actor.org_id, actorType: 'user', actorId: actor.id, action: 'document.link_updated', entityType: 'document', entityId: documentId,
      metadata: { link_id: linkId },
    }, tx);
  });
}

/** The address of a link that works, for an editor who copies it again. */
export async function copyDocumentLink(actor: DriveActor, documentId: string, linkId: string): Promise<{ path: string }> {
  return db.transaction(async (tx) => {
    await lockSharedDocumentInTx(tx, actor, documentId);
    const link = await requireWorkingLink(tx, actor, documentId, linkId);
    let token: string;
    try {
      token = decrypt(link.token);
    } catch {
      // The server's ENCRYPTION_KEY changed since. The link itself still works.
      throw new DocumentRefusal(409, 'LINK_NOT_READABLE', 'This link can’t be copied again. Turn it off and make a new one.');
    }
    await logAuditEvent({
      orgId: actor.org_id, actorType: 'user', actorId: actor.id, action: 'document.link_copied', entityType: 'document', entityId: documentId,
      metadata: { link_id: linkId },
    }, tx);
    return { path: pathOf(token) };
  });
}

/** Turns a link off: it is deleted, and its copy with it. */
async function turnOffInTx(tx: Tx, actor: DriveActor, linkId: string, documentId?: string): Promise<void> {
  const [off] = await tx.delete(documentOutsideLinks)
    .where(and(eq(documentOutsideLinks.org_id, actor.org_id), eq(documentOutsideLinks.id, linkId), documentId ? eq(documentOutsideLinks.document_id, documentId) : undefined))
    .returning({ document_id: documentOutsideLinks.document_id });
  if (!off) throw linkNotFound();
  await logAuditEvent({
    orgId: actor.org_id, actorType: 'user', actorId: actor.id, action: 'document.link_turned_off', entityType: 'document', entityId: off.document_id,
    metadata: { link_id: linkId },
  }, tx);
}

export async function turnOffDocumentLink(actor: DriveActor, documentId: string, linkId: string): Promise<void> {
  await db.transaction(async (tx) => {
    await lockSharedDocumentInTx(tx, actor, documentId);
    await turnOffInTx(tx, actor, linkId, documentId);
  });
}

// ---------------------------------------------------------------------------
// The workspace's links: owners and admins (the routes check)

export async function turnOffWorkspaceDocumentLink(actor: DriveActor, linkId: string): Promise<void> {
  await db.transaction(async (tx) => {
    await lockActorInTx(tx, actor);
    await turnOffInTx(tx, actor, linkId);
  });
}

/** One page of the workspace's links to documents, and one row more. */
export function workspaceDocumentLinksQuery(actor: DriveActor, after: FileLinkCursor | null) {
  const canOpen = visibleDocumentIdSql(actor.id, actor.org_id, sql`${documentOutsideLinks.document_id}`, 'view');
  const editsDrive = visibleDriveIdSql(sql`${actor.id}`, sql`${documents.org_id}`, sql.raw('documents.drive_id'), 'edit');
  return db.select({
    ...linkColumns(), can_open: sql<boolean>`${canOpen}`, in_trash: sql<boolean>`(${documents.is_deleted} AND ${editsDrive})`,
    document_id: documents.id, document_title: documents.title,
    micros: sql<string>`(extract(epoch FROM ${documentOutsideLinks.created_at}) * 1000000)::bigint::text`,
  }).from(documentOutsideLinks)
    .innerJoin(documents, and(eq(documents.org_id, documentOutsideLinks.org_id), eq(documents.id, documentOutsideLinks.document_id)))
    .leftJoin(users, eq(users.id, documentOutsideLinks.created_by))
    .where(and(eq(documentOutsideLinks.org_id, actor.org_id), liveDocumentLinkSql(), after
      ? sql`(${documentOutsideLinks.created_at}, ${documentOutsideLinks.id}) < (timestamp 'epoch' + ${after.micros}::bigint * interval '1 microsecond', ${after.id})`
      : undefined))
    .orderBy(desc(documentOutsideLinks.created_at), desc(documentOutsideLinks.id))
    .limit(FILE_LINK_PAGE + 1);
}

/**
 * The workspace's live links to files and to documents, newest first, a page
 * at a time. A document the viewer can't open has neither its title nor its
 * id, as a file. Those to documents only `withDocuments`: a page that was open
 * since before there were any does not ask for them, and can't show them.
 */
export async function listWorkspaceLinks(actor: DriveActor, after: FileLinkCursor | null, withDocuments: boolean) {
  const { enabled, links: fileLinks } = await listWorkspaceFileLinks(actor, after);
  const documentLinks = (withDocuments ? await workspaceDocumentLinksQuery(actor, after) : []).map(({ can_open, document_id, document_title, ...row }) => ({
    ...withIsoDates(row), moved: can_open && row.moved, kind: 'document' as const, document_id: can_open ? document_id : null, document_title: can_open ? document_title.trim() || 'Untitled' : null,
  }));
  const all = [...fileLinks.map((link) => ({ ...link, kind: 'file' as const })), ...documentLinks]
    .sort((a, b) => Number(b.micros) - Number(a.micros) || (a.id < b.id ? 1 : -1));
  const page = all.slice(0, FILE_LINK_PAGE);
  const last = page.at(-1);
  return {
    enabled, links: page.map(({ micros: _micros, ...link }) => link),
    next: all.length > FILE_LINK_PAGE && last ? `${last.micros}_${last.id}` : null,
  };
}

// ---------------------------------------------------------------------------
// Opening: anyone who sends the token

/** findDocumentLink's query. */
export function findDocumentLinkQuery(token: string) {
  return db.select({ id: documentOutsideLinks.id, org_id: documentOutsideLinks.org_id }).from(documentOutsideLinks)
    .where(and(eq(documentOutsideLinks.token_hash, hashToken(token)), documentLinkWorksSql())).limit(1);
}

/** The working link a token names, or null: a wrong token, and a link that stopped for any reason, find nothing with the same statement. */
export async function findDocumentLink(token: string): Promise<{ id: string; org_id: string } | null> {
  return (await findDocumentLinkQuery(token))[0] ?? null;
}

/** openDocumentLink's statement. */
export function countDocumentLinkOpenQuery(executor: Pick<typeof db, 'update'>, link: { id: string; org_id: string }) {
  return executor.update(documentOutsideLinks)
    .set({ open_count: sql`${documentOutsideLinks.open_count} + 1`, last_opened_at: sql`now()`, updated_at: sql`now()` })
    .where(and(eq(documentOutsideLinks.org_id, link.org_id), eq(documentOutsideLinks.id, link.id), documentLinkWorksSql()))
    .returning({
      title: documentOutsideLinks.title, content: documentOutsideLinks.content, expires_at: documentOutsideLinks.expires_at, document_id: documentOutsideLinks.document_id,
    });
}

/**
 * The page a working link shows, or null. One statement decides, counts and
 * reads the copy, so a link turned off first shows nothing; the count and its
 * audit entry are written together.
 */
export async function openDocumentLink(link: { id: string; org_id: string }) {
  return db.transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL lock_timeout = '2s'`);
    await tx.execute(sql`SET LOCAL statement_timeout = '5s'`);
    const [opened] = await countDocumentLinkOpenQuery(tx, link);
    if (!opened) return null;
    const [org] = await tx.select({ name: orgs.name }).from(orgs).where(eq(orgs.id, link.org_id)).limit(1);
    await logAuditEvent({
      orgId: link.org_id, actorType: 'someone_with_a_link', actorId: link.id, action: 'document.link_opened',
      entityType: 'document', entityId: opened.document_id, metadata: { link_id: link.id },
    }, tx);
    return { workspace_name: org?.name ?? '', title: opened.title, content: opened.content as OutsideNode, expires_at: opened.expires_at.toISOString() };
  });
}

/** documentLinkImage's query. */
export function documentLinkImageQuery(token: string, position: number) {
  return db.select({
    org_id: documentOutsideLinks.org_id, created_by: documentOutsideLinks.created_by, document_id: documentOutsideLinks.document_id,
    kept_in_drive_id: documentOutsideLinks.kept_in_drive_id, file_id: documentOutsideLinkImages.file_id,
    mime_type: documentOutsideLinkImages.mime_type, content_sha256: documentOutsideLinkImages.content_sha256,
    storage_key: files.storage_key, size_bytes: files.size_bytes,
  }).from(documentOutsideLinks)
    .innerJoin(documentOutsideLinkImages, and(eq(documentOutsideLinkImages.org_id, documentOutsideLinks.org_id), eq(documentOutsideLinkImages.link_id, documentOutsideLinks.id),
      eq(documentOutsideLinkImages.position, position)))
    .innerJoin(files, and(eq(files.org_id, documentOutsideLinkImages.org_id), eq(files.id, documentOutsideLinkImages.file_id), eq(files.processing_status, 'ready')))
    .where(and(eq(documentOutsideLinks.token_hash, hashToken(token)), documentLinkWorksSql())).limit(1);
}

/** An image of a working link's copy, by its number, while the link's maker may read the file or, for a kept link, while it is still the document's; else null. */
export async function documentLinkImage(token: string, position: number) {
  const [image] = await documentLinkImageQuery(token, position);
  if (!image) return null;
  const readable = image.kept_in_drive_id === null
    ? await getVisibleAttachment(image.file_id, image.org_id, image.created_by)
    : await keptLinkPicture({ orgId: image.org_id, fileId: image.file_id, documentId: image.document_id, driveId: image.kept_in_drive_id });
  return readable ? image : null;
}
