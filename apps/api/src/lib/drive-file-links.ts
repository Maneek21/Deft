// Download links for files in drives (upgrade 0.3.0-preview.172.9): whoever
// holds a link can download one version of one file without an account, until
// it ends or stops. The routes are routes/drive-file-links.ts.
//
// The token is 32 random bytes in base64url. It is looked up by its sha256;
// the row also keeps it encrypted with the server's ENCRYPTION_KEY, so an
// editor can copy a live link again, until the link is turned off. It is in
// no audit entry and no log line, and the link carries it after `#`, which a
// browser never sends to a server.
//
// Making, seeing, copying and turning off a file's links needs edit on its
// drive (the drive role alone, not a chat's folder) and a person who is not a
// guest. A link is worth no more than its maker while they are here:
// linkWorksSql asks, at every use, whether they could still make it, and the
// links of someone who becomes a guest are turned off (endMemberFileLinksInTx).
// When someone leaves, the links they could still make then are kept until
// their end date (stayingLinks, keepFileLinksInTx): kept_in_drive_id is
// set, and from then on a link hangs on its file being in that drive and on
// nobody. A link is not a role: nothing but openFileLink and
// startFileLinkDownload reads a token.
//
// Locks: the actor, the file's drive, the file, then its links, as every
// change to a drive's files (lib/drive-locks.ts).
import { createHash, randomBytes } from 'node:crypto';
import { and, asc, desc, eq, inArray, isNull, sql, type SQL } from 'drizzle-orm';
import { drives } from '@deft/db/documents';
import { driveFileLinks, driveFileLinkSettings } from '@deft/db/drive-file-links';
import { driveFiles, driveFileVersions } from '@deft/db/drive-files';
import { auditLog, files, orgMembers, orgs, users } from '@deft/db/schema';
import { logAuditEvent } from './audit.js';
import { getVisibleAttachment, keptLinkFile } from './attachment-access.js';
import { db } from './db.js';
import { roleAtLeast, visibleDriveFileIdSql, visibleDriveIdSql } from './document-access.js';
import { endMemberDocumentLinksInTx, stayingDocumentLinks, sweepEndedDocumentLinks } from './document-outside-rule.js';
import { DriveFileRefusal, driveFileForViewer } from './drive-files.js';
import { driveFilesEnabled } from './drive-files-flag.js';
import { lockActorInTx, type DriveActor } from './drive-locks.js';
import { decrypt, encrypt } from './encryption.js';

type Reader = Pick<typeof db, 'select' | 'execute'>;
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

export const FILE_LINK_DAYS = [1, 7, 30, 90] as const;
export type FileLinkDays = (typeof FILE_LINK_DAYS)[number];
export const MAX_LIVE_FILE_LINKS = 20;
/** How many links one page of Settings → Links outside holds. */
export const FILE_LINK_PAGE = 50;
/** Every refused open or download is answered this long after it arrived, so its time says nothing about why. */
export const LINK_REFUSAL_MS = 300;

export const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');
/** The link's address in the web app. The token is after `#`. */
const pathOf = (token: string) => `/f/link#${token}`;

const linkNotFound = () => new DriveFileRefusal(404, 'NOT_FOUND', 'Link not found');

// ---------------------------------------------------------------------------
// Slots

/** Downloads through links running at once, apart from the members' own (lib/drive-file-store.ts). */
export const MAX_PUBLIC_FILE_DOWNLOADS = 4;
export const MAX_PUBLIC_FILE_DOWNLOADS_PER_ADDRESS = 2;
const downloadsByAddress = new Map<string, number>();
let downloads = 0;

/** A slot for one download through a link, or null when too many run, in all or for this address. Call the answer when it ends. */
export function takePublicFileDownloadSlot(address: string): (() => void) | null {
  const mine = downloadsByAddress.get(address) ?? 0;
  if (downloads >= MAX_PUBLIC_FILE_DOWNLOADS || mine >= MAX_PUBLIC_FILE_DOWNLOADS_PER_ADDRESS) return null;
  downloads += 1;
  downloadsByAddress.set(address, mine + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    downloads -= 1;
    const left = (downloadsByAddress.get(address) ?? 1) - 1;
    if (left <= 0) downloadsByAddress.delete(address); else downloadsByAddress.set(address, left);
  };
}

// ---------------------------------------------------------------------------
// The rule

/** Not turned off and not past its end. */
const liveSql = (): SQL => sql`(${driveFileLinks.turned_off_at} IS NULL AND ${driveFileLinks.expires_at} > now())`;

/** For a query over drive_file_links: its maker is an active person of the workspace, not a guest. */
const makerMayShareSql = (): SQL => sql`EXISTS (SELECT 1 FROM org_members link_maker JOIN users link_maker_user ON link_maker_user.id = link_maker.user_id
      WHERE link_maker.org_id = ${driveFileLinks.org_id} AND link_maker.user_id = ${driveFileLinks.created_by}
        AND link_maker.is_active = true AND link_maker.role <> 'guest' AND link_maker_user.kind = 'human')`;
/** And has edit on the live, unfrozen drive `driveId`. */
const makerEditsSql = (driveId: SQL): SQL => visibleDriveIdSql(sql`${driveFileLinks.created_by}`, sql`${driveFileLinks.org_id}`, driveId, 'edit');

/**
 * For a query over drive_file_links: the link gives its file now. It is live;
 * links are on for the workspace; the file is not in the trash and its bytes
 * are not blocked. While its maker is here, they are still an active person
 * of the workspace, not a guest, with edit on the live, unfrozen drive the
 * file is in now. A link kept when its maker left needs the file to be in the
 * drive it was in then, frozen or not, and that drive not to be deleted.
 */
function linkWorksSql(): SQL {
  if (!driveFilesEnabled()) return sql`false`;
  return sql`(${liveSql()}
    AND NOT EXISTS (SELECT 1 FROM drive_file_link_settings link_setting
      WHERE link_setting.org_id = ${driveFileLinks.org_id} AND link_setting.enabled = false)
    AND (${driveFileLinks.kept_in_drive_id} IS NOT NULL OR ${makerMayShareSql()})
    AND EXISTS (SELECT 1 FROM drive_files link_file
      JOIN files link_bytes ON link_bytes.org_id = link_file.org_id AND link_bytes.id = ${driveFileLinks.file_id}
      WHERE link_file.org_id = ${driveFileLinks.org_id} AND link_file.id = ${driveFileLinks.drive_file_id} AND link_file.is_deleted = false
        AND link_bytes.processing_status <> 'blocked'
        AND CASE WHEN ${driveFileLinks.kept_in_drive_id} IS NULL THEN ${makerEditsSql(sql.raw('link_file.drive_id'))}
          ELSE link_file.drive_id = ${driveFileLinks.kept_in_drive_id} AND EXISTS (SELECT 1 FROM drives kept_drive
            WHERE kept_drive.org_id = link_file.org_id AND kept_drive.id = link_file.drive_id AND kept_drive.is_deleted = false) END))`;
}

/** Whether links are on for the workspace: they are, until an owner or admin turns them off. */
export async function fileLinksEnabled(reader: Reader, orgId: string): Promise<boolean> {
  const [row] = await reader.select({ enabled: driveFileLinkSettings.enabled }).from(driveFileLinkSettings)
    .where(eq(driveFileLinkSettings.org_id, orgId)).limit(1);
  return row?.enabled ?? true;
}

/** The file, when the caller may share it outside; 404 when they can't see it, else 403. */
async function requireSharer(reader: Reader, actor: DriveActor, fileId: string) {
  const viewer = await driveFileForViewer(reader, actor, fileId);
  if (!viewer) throw new DriveFileRefusal(404, 'NOT_FOUND', 'File not found');
  if (!roleAtLeast(viewer.driveRole, 'edit')) throw new DriveFileRefusal(403, 'FORBIDDEN_ROLE', 'You need edit access to this drive');
  const [person] = await reader.select({ role: orgMembers.role, kind: users.kind }).from(orgMembers)
    .innerJoin(users, eq(users.id, orgMembers.user_id))
    .where(and(eq(orgMembers.org_id, actor.org_id), eq(orgMembers.user_id, actor.id), eq(orgMembers.is_active, true))).limit(1);
  if (!person || person.role === 'guest' || person.kind !== 'human') {
    throw new DriveFileRefusal(403, 'FORBIDDEN_ROLE', 'Only members can share a file outside the workspace');
  }
  return viewer;
}

/**
 * The file locked for a change to its links: the actor's account and
 * membership, the file's drive, then the file. The right to share is asked
 * after the first two, so a change of role, a removal or a lost drive role
 * that commits first is seen.
 */
async function lockSharedFileInTx(tx: Tx, actor: DriveActor, fileId: string) {
  await lockActorInTx(tx, actor);
  const file = and(eq(driveFiles.org_id, actor.org_id), eq(driveFiles.id, fileId), eq(driveFiles.is_deleted, false));
  const [at] = await tx.select({ drive_id: driveFiles.drive_id }).from(driveFiles).where(file).limit(1);
  if (at) await tx.select({ id: drives.id }).from(drives).where(and(eq(drives.org_id, actor.org_id), eq(drives.id, at.drive_id))).for('update');
  await requireSharer(tx, actor, fileId);
  const [locked] = await tx.select().from(driveFiles).where(file).for('update');
  if (!locked || locked.drive_id !== at?.drive_id) {
    throw new DriveFileRefusal(409, 'CONFLICT', 'The file was moved meanwhile. Reload the page and try again.');
  }
  return locked;
}

// ---------------------------------------------------------------------------
// A file's links

const linkColumns = () => ({
  id: driveFileLinks.id, created_by_name: users.name, created_at: driveFileLinks.created_at, expires_at: driveFileLinks.expires_at,
  download_count: driveFileLinks.download_count, last_downloaded_at: driveFileLinks.last_downloaded_at,
  works: sql<boolean>`${linkWorksSql()}`,
  kept: sql<boolean>`(${driveFileLinks.kept_in_drive_id} IS NOT NULL)`,
  // Its maker left, and is not back.
  maker_left: sql<boolean>`(${driveFileLinks.kept_in_drive_id} IS NOT NULL AND NOT EXISTS (SELECT 1 FROM org_members link_maker_here
    WHERE link_maker_here.org_id = ${driveFileLinks.org_id} AND link_maker_here.user_id = ${driveFileLinks.created_by} AND link_maker_here.is_active = true))`,
  // Kept, and its file is in another drive now.
  moved: sql<boolean>`coalesce(${driveFiles.drive_id} <> ${driveFileLinks.kept_in_drive_id}, false)`,
});

type LinkRow = { created_at: Date; expires_at: Date; last_downloaded_at: Date | null };
const withIsoDates = <T extends LinkRow>(row: T) => ({
  ...row, created_at: row.created_at.toISOString(), expires_at: row.expires_at.toISOString(), last_downloaded_at: row.last_downloaded_at?.toISOString() ?? null,
});

const fileLinkRows = (reader: Reader, orgId: string, fileId: string) => reader.select({
  ...linkColumns(), version_number: driveFileVersions.version_number,
  current_version: sql<boolean>`${driveFiles.current_file_id} = ${driveFileLinks.file_id}`,
}).from(driveFileLinks)
  .innerJoin(driveFiles, and(eq(driveFiles.org_id, driveFileLinks.org_id), eq(driveFiles.id, driveFileLinks.drive_file_id)))
  .innerJoin(driveFileVersions, and(eq(driveFileVersions.org_id, driveFileLinks.org_id), eq(driveFileVersions.file_id, driveFileLinks.file_id)))
  .leftJoin(users, eq(users.id, driveFileLinks.created_by))
  .where(and(eq(driveFileLinks.org_id, orgId), eq(driveFileLinks.drive_file_id, fileId), liveSql()))
  .orderBy(desc(driveFileLinks.created_at), desc(driveFileLinks.id));

/** A file's live links, newest first. One whose maker lost edit is listed with `works` false: it works again if they get it back. So is a kept one whose file was moved (`moved`): it works again back there. */
export async function listFileLinks(actor: DriveActor, fileId: string) {
  await requireSharer(db, actor, fileId);
  const enabled = await fileLinksEnabled(db, actor.org_id);
  const rows = await fileLinkRows(db, actor.org_id, fileId);
  return { enabled, links: rows.map(withIsoDates) };
}

/**
 * A new link to the file's current version, which must be the one the caller
 * saw (`version`). Under the drive's and the file's locks, so the number of
 * live links and the version can't change meanwhile.
 */
export async function createFileLink(actor: DriveActor, fileId: string, input: { days: FileLinkDays; version: number }) {
  const token = randomBytes(32).toString('base64url');
  return db.transaction(async (tx) => {
    const file = await lockSharedFileInTx(tx, actor, fileId);
    if (!(await fileLinksEnabled(tx, actor.org_id))) {
      throw new DriveFileRefusal(403, 'LINKS_OFF', 'Links outside are turned off for this workspace');
    }
    if (file.version_count !== input.version) {
      throw new DriveFileRefusal(409, 'CONFLICT', 'The file has a new version. Reload the page and try again.');
    }
    const [live] = await tx.select({ count: sql<number>`count(*)::int` }).from(driveFileLinks)
      .where(and(eq(driveFileLinks.org_id, actor.org_id), eq(driveFileLinks.drive_file_id, file.id), liveSql()));
    if ((live?.count ?? 0) >= MAX_LIVE_FILE_LINKS) {
      throw new DriveFileRefusal(409, 'TOO_MANY_LINKS', `A file can have ${MAX_LIVE_FILE_LINKS} links at a time. Turn one off first.`);
    }
    const [made] = await tx.insert(driveFileLinks).values({
      org_id: actor.org_id, drive_file_id: file.id, file_id: file.current_file_id, token_hash: hashToken(token), token_encrypted: encrypt(token),
      created_by: actor.id, // Without a time zone, as the column is: a day whose clock changes is as long as any other.
      expires_at: sql`now()::timestamp + make_interval(days => ${input.days})`,
    }).returning({ id: driveFileLinks.id, expires_at: driveFileLinks.expires_at });
    if (!made) throw new Error('Link insert returned no row');
    await logAuditEvent({
      orgId: actor.org_id, actorType: 'user', actorId: actor.id, action: 'drive_file.link_made', entityType: 'drive_file', entityId: file.id,
      metadata: { link_id: made.id, version: file.version_count, expires_at: made.expires_at.toISOString() },
    }, tx);
    return { link: { id: made.id, expires_at: made.expires_at.toISOString() }, path: pathOf(token) };
  });
}

/** The address of a link that works, for an editor who copies it again. */
export async function copyFileLink(actor: DriveActor, fileId: string, linkId: string): Promise<{ path: string }> {
  return db.transaction(async (tx) => {
    await lockSharedFileInTx(tx, actor, fileId);
    const [link] = await tx.select({ token: driveFileLinks.token_encrypted, works: sql<boolean>`${linkWorksSql()}` }).from(driveFileLinks)
      .innerJoin(driveFiles, and(eq(driveFiles.org_id, driveFileLinks.org_id), eq(driveFiles.id, driveFileLinks.drive_file_id)))
      .where(and(eq(driveFileLinks.org_id, actor.org_id), eq(driveFileLinks.drive_file_id, fileId), eq(driveFileLinks.id, linkId), liveSql())).limit(1);
    if (!link) throw linkNotFound();
    if (!link.works) throw new DriveFileRefusal(409, 'LINK_NOT_WORKING', 'This link doesn’t work right now');
    let token: string;
    try {
      token = decrypt(link.token ?? '');
    } catch {
      // The server's ENCRYPTION_KEY changed since. The link itself still works.
      throw new DriveFileRefusal(409, 'LINK_NOT_READABLE', 'This link can’t be copied again. Turn it off and make a new one.');
    }
    await logAuditEvent({
      orgId: actor.org_id, actorType: 'user', actorId: actor.id, action: 'drive_file.link_copied', entityType: 'drive_file', entityId: fileId,
      metadata: { link_id: linkId },
    }, tx);
    return { path: pathOf(token) };
  });
}

/** Turns a link off, once; not found when it is not one of the workspace's (or, with `fileId`, of that file's). */
async function turnOffInTx(tx: Tx, actor: DriveActor, linkId: string, fileId?: string): Promise<void> {
  const mine = and(eq(driveFileLinks.org_id, actor.org_id), eq(driveFileLinks.id, linkId), fileId ? eq(driveFileLinks.drive_file_id, fileId) : undefined);
  const [off] = await tx.update(driveFileLinks)
    .set({ turned_off_at: sql`now()`, turned_off_by: actor.id, token_encrypted: null, updated_at: sql`now()` })
    .where(and(mine, isNull(driveFileLinks.turned_off_at)))
    .returning({ drive_file_id: driveFileLinks.drive_file_id });
  if (!off) {
    const [already] = await tx.select({ id: driveFileLinks.id }).from(driveFileLinks).where(mine).limit(1);
    if (!already) throw linkNotFound();
    return;
  }
  await logAuditEvent({
    orgId: actor.org_id, actorType: 'user', actorId: actor.id, action: 'drive_file.link_turned_off', entityType: 'drive_file', entityId: off.drive_file_id,
    metadata: { link_id: linkId },
  }, tx);
}

export async function turnOffFileLink(actor: DriveActor, fileId: string, linkId: string): Promise<void> {
  await db.transaction(async (tx) => {
    await lockSharedFileInTx(tx, actor, fileId);
    await turnOffInTx(tx, actor, linkId, fileId);
  });
}

/** Whether a link gives the file now: for telling the person who restored it, or moved it back. */
export const fileHasWorkingLink = (orgId: string, fileId: string): Promise<boolean> => anyFileHasWorkingLink(orgId, [fileId]);

/** The same for the files of a restored folder, asked once for all of them. */
export async function anyFileHasWorkingLink(orgId: string, fileIds: readonly string[]): Promise<boolean> {
  if (fileIds.length === 0) return false;
  const rows = await db.select({ id: driveFileLinks.id }).from(driveFileLinks)
    .where(and(eq(driveFileLinks.org_id, orgId), sql`${driveFileLinks.drive_file_id} = ANY(${sql.param([...fileIds])}::text[])`, linkWorksSql())).limit(1);
  return rows.length > 0;
}

// ---------------------------------------------------------------------------
// When the maker leaves, and when a link has ended

/** A link that outlives its maker's membership, and the drive its file or document was in when they left. Ids are random, so one names a link of one kind. */
export type StayingLink = { id: string; drive_id: string };

/** The live links of `userId` that still hang on them: one kept from an earlier membership is not theirs any more. */
const theirLinks = (orgId: string, userId: string) => and(
  eq(driveFileLinks.org_id, orgId), eq(driveFileLinks.created_by, userId), isNull(driveFileLinks.kept_in_drive_id), liveSql());

/**
 * The links that stay when `userId` leaves: those they could still make, so
 * those of files in a drive they can edit. Links being off for the workspace,
 * and the file being in the trash, are no reason to end one; `ready` is false
 * for one whose file is in the trash or blocked, which doesn't work until
 * that is undone, and null while files in drives are switched off. A plain
 * read, asked before a removal changes anything, since what it changes takes
 * these rights away.
 */
async function stayingFileLinks(reader: Reader, orgId: string, userId: string): Promise<Array<StayingLink & { ready: boolean | null }>> {
  return reader.select({
    id: driveFileLinks.id, drive_id: driveFiles.drive_id,
    ready: driveFilesEnabled() ? sql<boolean | null>`(${driveFiles.is_deleted} = false AND ${files.processing_status} <> 'blocked')` : sql<boolean | null>`NULL::boolean`,
  }).from(driveFileLinks)
    .innerJoin(driveFiles, and(eq(driveFiles.org_id, driveFileLinks.org_id), eq(driveFiles.id, driveFileLinks.drive_file_id)))
    .innerJoin(files, and(eq(files.org_id, driveFileLinks.org_id), eq(files.id, driveFileLinks.file_id)))
    .where(and(theirLinks(orgId, userId), makerMayShareSql(), makerEditsSql(sql`${driveFiles.drive_id}`)));
}

/** stayingFileLinks and, for copies of documents, stayingDocumentLinks. */
export async function stayingLinks(reader: Reader, orgId: string, userId: string): Promise<Array<StayingLink & { ready: boolean | null }>> {
  return [...await stayingFileLinks(reader, orgId, userId), ...await stayingDocumentLinks(reader, orgId, userId)];
}

/** The links' files first, then the links, so deleting a file never waits on a change to its links while that waits on it. */
async function lockLinkedFilesInTx(tx: Tx, orgId: string, userId: string): Promise<boolean> {
  const linked = await tx.selectDistinct({ id: driveFileLinks.drive_file_id }).from(driveFileLinks).where(theirLinks(orgId, userId));
  if (linked.length === 0) return false;
  await tx.select({ id: driveFiles.id }).from(driveFiles)
    .where(and(eq(driveFiles.org_id, orgId), inArray(driveFiles.id, linked.map((file) => file.id)))).orderBy(asc(driveFiles.id)).for('key share');
  return true;
}

/** Someone leaves: `staying` (stayingLinks, asked before) stand on their own from now on, unless one was turned off meanwhile. */
async function keepFileLinksInTx(tx: Tx, orgId: string, userId: string, staying: readonly StayingLink[]): Promise<void> {
  const { rows } = await tx.execute<{ id: string; drive_file_id: string }>(sql`UPDATE drive_file_links
    SET kept_in_drive_id = staying.drive_id, updated_at = now()
    FROM jsonb_to_recordset(${JSON.stringify(staying.map(({ id, drive_id }) => ({ id, drive_id })))}::jsonb) AS staying(id text, drive_id text)
    WHERE drive_file_links.id = staying.id AND ${theirLinks(orgId, userId)}
    RETURNING drive_file_links.id, drive_file_links.drive_file_id`);
  if (rows.length === 0) return;
  await tx.insert(auditLog).values(rows.map((link) => ({
    org_id: orgId, actor_type: 'system', actor_id: 'file-links', action: 'drive_file.link_kept', entity_type: 'drive_file',
    entity_id: link.drive_file_id, metadata: { link_id: link.id, reason: 'maker_left', maker_id: userId },
  })));
}

/**
 * Someone leaves the workspace or becomes a guest, in the transaction that
 * changes their membership. When they leave, the links in `staying` are kept;
 * every other live link that hangs on them is turned off, and stays off if
 * they come back. Called by lib/drives.ts endDriveAccessOnDepartureInTx
 * (every way out) and routes/members.ts PATCH /:id (the change to guest),
 * after what else they lock. Their links to copies of documents go first
 * (lib/document-outside-rule.ts).
 */
export async function endMemberFileLinksInTx(
  tx: Tx, orgId: string, userId: string, reason: 'maker_left' | 'maker_became_guest', staying: readonly StayingLink[] = [],
): Promise<void> {
  await endMemberDocumentLinksInTx(tx, orgId, userId, reason, staying);
  if (!(await lockLinkedFilesInTx(tx, orgId, userId))) return;
  if (staying.length > 0) await keepFileLinksInTx(tx, orgId, userId, staying);
  const off = await tx.update(driveFileLinks).set({ turned_off_at: sql`now()`, token_encrypted: null, updated_at: sql`now()` })
    .where(theirLinks(orgId, userId)).returning({ id: driveFileLinks.id, drive_file_id: driveFileLinks.drive_file_id });
  if (off.length === 0) return;
  await tx.insert(auditLog).values(off.map((link) => ({
    org_id: orgId, actor_type: 'system', actor_id: 'file-links', action: 'drive_file.link_turned_off', entity_type: 'drive_file',
    entity_id: link.drive_file_id, metadata: { link_id: link.id, reason, maker_id: userId },
  })));
}

/** How long a link that ended or was turned off is kept. */
const ENDED_LINK_DAYS = 90;

/** The cleanup, for every workspace: the stored token of a link that ended is cleared, and one that ended over ENDED_LINK_DAYS ago is deleted, and so is every link to a copy of a document that ended; at most `limit` each a run. */
export async function sweepEndedFileLinks(limit = 1000): Promise<void> {
  await sweepEndedDocumentLinks(limit);
  await db.execute(sql`UPDATE drive_file_links SET token_encrypted = NULL WHERE id IN (
    SELECT ended.id FROM drive_file_links ended WHERE ended.token_encrypted IS NOT NULL AND ended.expires_at <= now()
    ORDER BY ended.id LIMIT ${limit} FOR UPDATE SKIP LOCKED)`);
  await db.execute(sql`DELETE FROM drive_file_links WHERE id IN (
    SELECT ended.id FROM drive_file_links ended
    WHERE LEAST(ended.turned_off_at, ended.expires_at) < now()::timestamp - make_interval(days => ${ENDED_LINK_DAYS})
    ORDER BY ended.id LIMIT ${limit} FOR UPDATE SKIP LOCKED)`);
}

// ---------------------------------------------------------------------------
// The workspace's links: owners and admins (the routes check)

export async function turnOffWorkspaceFileLink(actor: DriveActor, linkId: string): Promise<void> {
  await db.transaction(async (tx) => {
    // Their account before the link, as everywhere (the header).
    await lockActorInTx(tx, actor);
    await turnOffInTx(tx, actor, linkId);
  });
}

/** Where a page of the list starts: after the link made at `micros` (since 1970) with `id`. */
export type FileLinkCursor = { micros: number; id: string };

/** One page of listWorkspaceFileLinks, and one row more. */
export function workspaceFileLinksQuery(actor: DriveActor, after: FileLinkCursor | null) {
  const canOpen = visibleDriveFileIdSql(actor.id, actor.org_id, sql`${driveFileLinks.drive_file_id}`, 'view');
  const editsDrive = visibleDriveIdSql(sql`${actor.id}`, sql`${driveFiles.org_id}`, sql.raw('drive_files.drive_id'), 'edit');
  return db.select({
    ...linkColumns(), can_open: sql<boolean>`${canOpen}`, in_trash: sql<boolean>`(${driveFiles.is_deleted} AND ${editsDrive})`,
    file_id: driveFiles.id, file_name: driveFiles.name,
    micros: sql<string>`(extract(epoch FROM ${driveFileLinks.created_at}) * 1000000)::bigint::text`,
  }).from(driveFileLinks)
    .innerJoin(driveFiles, and(eq(driveFiles.org_id, driveFileLinks.org_id), eq(driveFiles.id, driveFileLinks.drive_file_id)))
    .leftJoin(users, eq(users.id, driveFileLinks.created_by))
    .where(and(eq(driveFileLinks.org_id, actor.org_id), liveSql(), after
      ? sql`(${driveFileLinks.created_at}, ${driveFileLinks.id}) < (timestamp 'epoch' + ${after.micros}::bigint * interval '1 microsecond', ${after.id})`
      : undefined))
    .orderBy(desc(driveFileLinks.created_at), desc(driveFileLinks.id))
    .limit(FILE_LINK_PAGE + 1);
}

/**
 * The workspace's live links to files, newest first: one page and one row
 * more, for lib/document-outside-links.ts listWorkspaceLinks, which puts them
 * together with those to documents. A file the viewer can't open themselves
 * has neither its name nor its id; `in_trash` says why, to someone who can
 * edit its drive.
 */
export async function listWorkspaceFileLinks(actor: DriveActor, after: FileLinkCursor | null) {
  const enabled = await fileLinksEnabled(db, actor.org_id);
  const found = await workspaceFileLinksQuery(actor, after);
  return {
    enabled,
    links: found.map(({ can_open, file_id, file_name, ...row }) => ({
      ...withIsoDates(row), moved: can_open && row.moved, file_id: can_open ? file_id : null, file_name: can_open ? file_name : null,
    })),
  };
}

/** Turns links on or off for the workspace. Off stops every link at once; on again, those that have not ended work again. */
export async function setFileLinksEnabled(actor: DriveActor, enabled: boolean): Promise<void> {
  await db.transaction(async (tx) => {
    const changed = await tx.insert(driveFileLinkSettings).values({ org_id: actor.org_id, enabled, updated_by: actor.id })
      .onConflictDoUpdate({
        target: driveFileLinkSettings.org_id, set: { enabled, updated_by: actor.id, updated_at: sql`now()` },
        setWhere: sql`${driveFileLinkSettings.enabled} <> ${enabled}`,
      }).returning({ org_id: driveFileLinkSettings.org_id });
    if (changed.length === 0) return;
    await logAuditEvent({
      orgId: actor.org_id, actorType: 'user', actorId: actor.id, action: enabled ? 'org.file_links_on' : 'org.file_links_off',
      entityType: 'org', entityId: actor.org_id,
    }, tx);
  });
}

// ---------------------------------------------------------------------------
// Opening and downloading: anyone who sends the token

export type OpenedFileLink = NonNullable<Awaited<ReturnType<typeof openFileLink>>>;

/** openFileLink's query. */
export function openFileLinkQuery(token: string) {
  return db.select({
    id: driveFileLinks.id, org_id: driveFileLinks.org_id, created_by: driveFileLinks.created_by, expires_at: driveFileLinks.expires_at,
    kept_in_drive_id: driveFileLinks.kept_in_drive_id,
    drive_file_id: driveFiles.id, workspace_name: orgs.name, file_name: driveFiles.name, version_number: driveFileVersions.version_number, file: files,
  }).from(driveFileLinks)
    .innerJoin(orgs, eq(orgs.id, driveFileLinks.org_id))
    .innerJoin(driveFiles, and(eq(driveFiles.org_id, driveFileLinks.org_id), eq(driveFiles.id, driveFileLinks.drive_file_id)))
    .innerJoin(driveFileVersions, and(eq(driveFileVersions.org_id, driveFileLinks.org_id), eq(driveFileVersions.drive_file_id, driveFiles.id),
      eq(driveFileVersions.file_id, driveFileLinks.file_id)))
    .innerJoin(files, and(eq(files.org_id, driveFileLinks.org_id), eq(files.id, driveFileLinks.file_id)))
    .where(and(eq(driveFileLinks.token_hash, hashToken(token)), linkWorksSql())).limit(1);
}

/**
 * What a working link gives, or null: a wrong token, and a link that stopped
 * for any reason, find nothing with the same statement. The only query that
 * is not bound to a workspace by its caller; every row it joins is bound to
 * the link's own.
 */
export async function openFileLink(token: string) {
  const [row] = await openFileLinkQuery(token);
  return row ?? null;
}

/**
 * The link's bytes as its maker may read them now: the check every read of a
 * drive file's bytes goes through. For a kept link, whose maker left, exactly
 * the linked version while its file is live in the drive it was kept in.
 */
export async function fileLinkBytes(link: OpenedFileLink) {
  if (link.kept_in_drive_id !== null) {
    return keptLinkFile({ orgId: link.org_id, fileId: link.file.id, driveFileId: link.drive_file_id, driveId: link.kept_in_drive_id });
  }
  return getVisibleAttachment(link.file.id, link.org_id, link.created_by, { driveFiles: true });
}

/** startFileLinkDownload's statement. */
export function countFileLinkDownloadQuery(executor: Pick<typeof db, 'update'>, link: Pick<OpenedFileLink, 'id' | 'org_id'>) {
  return executor.update(driveFileLinks)
    .set({ download_count: sql`${driveFileLinks.download_count} + 1`, last_downloaded_at: sql`now()`, updated_at: sql`now()` })
    .where(and(eq(driveFileLinks.org_id, link.org_id), eq(driveFileLinks.id, link.id), linkWorksSql()))
    .returning({ id: driveFileLinks.id });
}

/**
 * The last word before the bytes are sent: whether the link still works, its
 * count and its audit entry, together. One statement decides and counts, so a
 * link turned off first is refused, and a download counted first may finish.
 */
export async function startFileLinkDownload(link: OpenedFileLink): Promise<boolean> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL lock_timeout = '2s'`);
    await tx.execute(sql`SET LOCAL statement_timeout = '5s'`);
    const counted = await countFileLinkDownloadQuery(tx, link);
    if (counted.length === 0) return false;
    await logAuditEvent({
      orgId: link.org_id, actorType: 'someone_with_a_link', actorId: link.id, action: 'drive_file.link_download',
      entityType: 'drive_file', entityId: link.drive_file_id, metadata: { link_id: link.id, version: link.version_number },
    }, tx);
    return true;
  });
}
