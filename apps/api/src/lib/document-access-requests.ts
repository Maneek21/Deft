// Requests for access to a document (Connected Docs B3; the table is B1's,
// upgrade 0.3.0-preview.158). Routes: routes/document-access-requests.ts.
//
// Asking. Someone who can't open a document asks for Can view or Can edit.
// The checks run in this order (ruling 12a), so that no answer depends on how
// many requests are pending:
// 1. someone who can't hold access (canHoldDocumentAccess) gets 403
//    CANNOT_HOLD_ACCESS: it depends on the caller alone;
// 2. someone who can open the document gets 409 ALREADY_HAS_ACCESS: it
//    depends on their own access, and they know it exists;
// 3. with 20 requests pending already, the answer is the same 202 and nothing
//    is stored, whatever the id (ruling 12). A refusal here, or a cap checked
//    before step 2, would tell someone at 19 pending whether their last
//    request was stored, and so whether that document exists;
// 4. a missing, deleted or other workspace's document, a request within 24
//    hours of a decline of theirs for it, and a request while one is pending
//    (the first, with its role, stands) store nothing; the answer is the same
//    202, and nobody is told.
// The checks and the insert run under a lock on the asker, so two requests at
// once can't pass 20 together.
//
// Who is asked (accessRequestReviewers), in steps, the first that finds
// anyone:
// 1. the people named on the document: its creator, people with a direct
//    Can edit share, and the drive's user members at Full access or Can edit;
// 2. everyone an explicit grant reaches (the drive's members, people and
//    chats, and the document's shares, people and chats) who can edit it:
//    the editors a linked chat gives, which step 1 leaves out. An open
//    drive's default role is not a grant (ruling 13), so a workspace is never
//    asked whole;
// 3. the workspace's owners and admins.
// Each is an active human of the workspace who can edit the document now,
// never the requester, and never someone who can't see the requester (the
// people rule: a guest sees only the people they share a chat with). At most
// 10, in every step: the creator first, then whoever has Full access on the
// document (their effective role, by the same check as edit:
// visibleDocumentIdSql at 'full'), then Can edit, then by name and id
// (ruling 14a). Ruling 13 narrows who is eligible, not how they rank.
// Nobody found: the request waits, and the Share dialog lists it
// (listAccessRequests) to whoever next has edit.
//
// Deciding needs edit on the document now (404 below view, 403 below edit),
// and only a pending request of this document is decided (404 otherwise, 409
// ALREADY_DECIDED once decided). Grant gives at most Can edit (400
// ROLE_TOO_HIGH for Full access), on this page only, through shareDocument:
// the decision is a conditional UPDATE inside shareDocument's transaction
// (`inTransaction`), so the decision and the share commit together, and a
// decision that lost a race rolls its share back. Decline locks the request
// row FOR UPDATE and decides under it. A requester who can no longer hold
// access is REQUESTER_GONE: the request closes as declined with no decider
// (decided_by null), no share is made, and nobody is told. Decided requests
// never reopen.
//
// Notices go after the commit and never throw: each reviewer gets a
// `document_access_request` notice (subtype `access_request`) whose Inbox
// item is a `document_access_request` item in Needs you, shown only while the
// request is pending and the reader can edit the document (lib/attention.ts).
// A granted requester hears through shareDocument's `document_shared`; a
// declined one gets a notice that names neither the document nor who
// declined. Either decision resolves every reviewer's item.
import { and, asc, eq, sql, type SQL } from 'drizzle-orm';
import { documentAccessRequests, documentShares, documents, drives, type DocRole } from '@deft/db/documents';
import type { DocumentAccessRequestRole } from '@deft/db/documents';
import { orgMembers, users } from '@deft/db/schema';
import { resolveAttentionBySource } from './attention.js';
import { db } from './db.js';
import { canHoldDocumentAccess, documentRoleFor, roleAtLeast, visibleDocumentIdSql } from './document-access.js';
import { roleTooHigh, shareDocument } from './document-shares.js';
import { DocumentRefusal } from './documents.js';
import { lockActorInTx, type DriveActor } from './drive-locks.js';
import { canHoldDocumentAccessLocked } from './drives.js';
import { emitVisibleNotifications } from './notification-delivery.js';
import { createNotificationIfAllowed } from './notification-policy.js';
import { asStoredNotificationType } from './notification-types.js';
import { canSeePerson, isGuestRole, peopleViewer, visiblePersonIds } from './people-visibility.js';

export const MAX_PENDING_ACCESS_REQUESTS = 20;
export const ACCESS_REQUEST_DECLINE_COOLDOWN_MS = 24 * 60 * 60 * 1000;
export const MAX_ACCESS_REQUEST_REVIEWERS = 10;

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

const notFound = () => new DocumentRefusal(404, 'NOT_FOUND', 'Document not found');
const requestNotFound = () => new DocumentRefusal(404, 'NOT_FOUND', 'Request not found');
const needEdit = () => new DocumentRefusal(403, 'FORBIDDEN_ROLE', 'You need edit access to this document');
const cannotHoldAccess = () => new DocumentRefusal(403, 'CANNOT_HOLD_ACCESS', 'You can’t be given access to documents here');
const alreadyHasAccess = () => new DocumentRefusal(409, 'ALREADY_HAS_ACCESS', 'You can already open this document');
const alreadyDecided = () => new DocumentRefusal(409, 'ALREADY_DECIDED', 'Someone already answered this request');
const requesterGone = () => new DocumentRefusal(409, 'REQUESTER_GONE', 'The person who asked can no longer be given access');
const invalidRole = () => new DocumentRefusal(400, 'VALIDATION_ERROR', 'Invalid input');

const actorOf = (orgId: string, userId: string): DriveActor => ({ id: userId, org_id: orgId });

/** Which people a step of accessRequestReviewers asks (the header). */
export type ReviewerStep = 'named' | 'grants' | 'admins';

/** The candidates of a step, as `(user_id, rank)` rows: 0 the creator, 2 anyone else (the role is ranked in the statement). */
function reviewerCandidatesSql(orgId: string, documentId: string, step: ReviewerStep): SQL {
  if (step === 'admins') {
    return sql`SELECT ask_admin.user_id, 2 AS rank FROM org_members ask_admin
      WHERE ask_admin.org_id = ${orgId} AND ask_admin.role IN ('owner', 'admin') AND ask_admin.is_active = true`;
  }
  // The document's drive, read once: a document of this workspace, live or not (the edit check below rules out deleted ones).
  const driveOf = sql`(SELECT ask_doc.drive_id FROM documents ask_doc WHERE ask_doc.id = ${documentId} AND ask_doc.org_id = ${orgId})`;
  if (step === 'named') {
    return sql`SELECT ask_creator.created_by AS user_id, 0 AS rank FROM documents ask_creator
        WHERE ask_creator.id = ${documentId} AND ask_creator.org_id = ${orgId}
      UNION ALL
      SELECT ask_share.principal_id, 2 FROM document_shares ask_share
        WHERE ask_share.document_id = ${documentId} AND ask_share.org_id = ${orgId}
          AND ask_share.principal_type = 'user' AND ask_share.role = 'edit'
      UNION ALL
      SELECT ask_member.principal_id, 2 FROM drive_members ask_member
        WHERE ask_member.drive_id = ${driveOf} AND ask_member.org_id = ${orgId}
          AND ask_member.principal_type = 'user' AND ask_member.role IN ('full', 'edit')`;
  }
  return sql`SELECT ask_member.principal_id AS user_id, 2 AS rank FROM drive_members ask_member
      WHERE ask_member.drive_id = ${driveOf} AND ask_member.org_id = ${orgId} AND ask_member.principal_type = 'user'
    UNION ALL
    SELECT ask_seat.user_id, 2 FROM drive_members ask_member
      JOIN space_members ask_seat ON ask_seat.space_id = ask_member.principal_id
      WHERE ask_member.drive_id = ${driveOf} AND ask_member.org_id = ${orgId} AND ask_member.principal_type = 'space'
    UNION ALL
    SELECT ask_share.principal_id, 2 FROM document_shares ask_share
      WHERE ask_share.document_id = ${documentId} AND ask_share.org_id = ${orgId} AND ask_share.principal_type = 'user'
    UNION ALL
    SELECT ask_seat.user_id, 2 FROM document_shares ask_share
      JOIN space_members ask_seat ON ask_seat.space_id = ask_share.principal_id
      WHERE ask_share.document_id = ${documentId} AND ask_share.org_id = ${orgId} AND ask_share.principal_type = 'space'`;
}

/**
 * The statement one step of accessRequestReviewers runs (the header): its
 * candidates, each an active human of the workspace other than the requester
 * who can see the requester and can edit the document now, in order, at most
 * MAX_ACCESS_REQUEST_REVIEWERS. Exported for its planning test.
 */
export function accessRequestReviewersQuery(orgId: string, documentId: string, requesterId: string, step: ReviewerStep): SQL {
  return sql`SELECT reviewer.user_id
    FROM (SELECT ask_candidate.user_id, min(ask_candidate.rank) AS rank
      FROM (${reviewerCandidatesSql(orgId, documentId, step)}) ask_candidate
      WHERE ask_candidate.user_id IS NOT NULL AND ask_candidate.user_id <> ${requesterId}
      GROUP BY ask_candidate.user_id) reviewer
    JOIN users reviewer_user ON reviewer_user.id = reviewer.user_id AND reviewer_user.kind = 'human'
    JOIN org_members reviewer_member ON reviewer_member.org_id = ${orgId} AND reviewer_member.user_id = reviewer.user_id
      AND reviewer_member.is_active = true
    WHERE (reviewer_member.role IN ('owner', 'admin', 'member') OR EXISTS (
        SELECT 1 FROM space_members seen_by
        JOIN spaces seen_space ON seen_space.id = seen_by.space_id AND seen_space.org_id = ${orgId}
        JOIN space_members seen_requester ON seen_requester.space_id = seen_by.space_id AND seen_requester.user_id = ${requesterId}
        WHERE seen_by.user_id = reviewer.user_id))
      AND ${visibleDocumentIdSql(sql`reviewer.user_id`, orgId, sql`${documentId}`, 'edit')}
    -- The effective role (ruling 14a): the creator, then Full access on the document, then Can edit.
    ORDER BY CASE WHEN reviewer.rank = 0 THEN 0
        WHEN ${visibleDocumentIdSql(sql`reviewer.user_id`, orgId, sql`${documentId}`, 'full')} THEN 1
        ELSE 2 END,
      reviewer_user.name, reviewer.user_id
    LIMIT ${MAX_ACCESS_REQUEST_REVIEWERS}`;
}

/** Who is asked about `requesterId`'s request for the document (the header): the first step that finds anyone. */
export async function accessRequestReviewers(orgId: string, documentId: string, requesterId: string): Promise<string[]> {
  for (const step of ['named', 'grants', 'admins'] as const) {
    const result = await db.execute(accessRequestReviewersQuery(orgId, documentId, requesterId, step));
    const ids = (result.rows as Array<{ user_id: string }>).map((row) => row.user_id);
    if (ids.length > 0) return ids;
  }
  return [];
}

/** `userId` can edit the document: 404 when they can't open it, 403 below edit. */
async function requireEdit(actor: DriveActor, documentId: string, executor: Pick<typeof db, 'execute'> = db): Promise<void> {
  const role = await documentRoleFor(actor.id, actor.org_id, documentId, executor);
  if (!role) throw notFound();
  if (!roleAtLeast(role, 'edit')) throw needEdit();
}

/**
 * Asks for access to a document (the header). Answers 202's `{ status:
 * 'requested' }` whether or not anything was stored; the refusals are thrown
 * as DocumentRefusal.
 */
export async function requestDocumentAccess(i: { orgId: string; userId: string; documentId: string; role: DocumentAccessRequestRole }): Promise<{ status: 'requested' }> {
  if (i.role !== 'view' && i.role !== 'edit') throw invalidRole();
  const created = await db.transaction(async (tx) => {
    // One decision at a time per asker: the count, the checks and the insert.
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`document_access_requests:${i.orgId}:${i.userId}`}))`);
    // The order is ruling 12a's: no answer depends on the pending count. First what depends on the caller alone,
    // then on their own access to this document, then the cap, then whether the document exists.
    if (!(await canHoldDocumentAccessLocked(tx, i.orgId, i.userId))) throw cannotHoldAccess();
    if (await documentRoleFor(i.userId, i.orgId, i.documentId, tx)) throw alreadyHasAccess();
    const [pending] = await tx.select({ n: sql<number>`count(*)::int` }).from(documentAccessRequests).where(and(
      eq(documentAccessRequests.org_id, i.orgId), eq(documentAccessRequests.requester_user_id, i.userId), eq(documentAccessRequests.status, 'pending'),
    ));
    // At the cap: the same 202, nothing stored (ruling 12).
    if ((pending?.n ?? 0) >= MAX_PENDING_ACCESS_REQUESTS) return null;
    const [document] = await tx.select({ id: documents.id, title: documents.title }).from(documents)
      .innerJoin(drives, and(eq(drives.id, documents.drive_id), eq(drives.org_id, documents.org_id)))
      .where(and(eq(documents.id, i.documentId), eq(documents.org_id, i.orgId), eq(documents.is_deleted, false), eq(drives.is_deleted, false)))
      .limit(1);
    if (!document) return null;
    const [declined] = await tx.select({ id: documentAccessRequests.id }).from(documentAccessRequests).where(and(
      eq(documentAccessRequests.org_id, i.orgId), eq(documentAccessRequests.document_id, i.documentId),
      eq(documentAccessRequests.requester_user_id, i.userId), eq(documentAccessRequests.status, 'declined'),
      sql`${documentAccessRequests.decided_at} > now() - make_interval(secs => ${ACCESS_REQUEST_DECLINE_COOLDOWN_MS / 1000})`,
    )).limit(1);
    if (declined) return null;
    // A pending request already there stands (the partial unique key): nothing new, nobody told again.
    const [request] = await tx.insert(documentAccessRequests).values({
      org_id: i.orgId, document_id: i.documentId, requester_user_id: i.userId, role_requested: i.role,
    }).onConflictDoNothing().returning({ id: documentAccessRequests.id });
    return request ? { requestId: request.id, title: document.title } : null;
  });
  if (created) await tellReviewers(i, created.requestId, created.title);
  return { status: 'requested' };
}

/** After commit: one notice to each reviewer (the header). Never throws. */
async function tellReviewers(
  i: { orgId: string; userId: string; documentId: string; role: DocumentAccessRequestRole }, requestId: string, documentTitle: string,
): Promise<void> {
  try {
    const reviewers = await accessRequestReviewers(i.orgId, i.documentId, i.userId);
    if (reviewers.length === 0) return;
    const [requester] = await db.select({ name: users.name, role: orgMembers.role }).from(users)
      .innerJoin(orgMembers, and(eq(orgMembers.user_id, users.id), eq(orgMembers.org_id, i.orgId)))
      .where(eq(users.id, i.userId)).limit(1);
    if (!requester) return;
    const title = documentTitle.trim() || 'Untitled';
    const created: Array<{ id: string; org_id: string; user_id: string }> = [];
    for (const reviewer of reviewers) {
      try {
        const notification = await createNotificationIfAllowed({
          org_id: i.orgId,
          user_id: reviewer,
          type: asStoredNotificationType('document_access_request'),
          title: `${requester.name} asked to open ${title}`,
          body: i.role === 'edit' ? 'Wants to edit' : 'Wants to view',
          link: `/d/${i.documentId}`,
          metadata: {
            subtype: 'access_request', document_id: i.documentId, document_title: title, access_request_id: requestId,
            requester_user_id: i.userId, role_requested: i.role, requester_is_guest: isGuestRole(requester.role),
          },
        });
        if (notification) created.push(notification);
      } catch {
        console.error('[document-access-requests] a request notice could not be created');
      }
    }
    try {
      await emitVisibleNotifications(created);
    } catch {
      console.error('[document-access-requests] request notices could not be sent');
    }
  } catch {
    console.error('[document-access-requests] telling the reviewers failed');
  }
}

/** The request `requestId` of the document, or null. */
async function requestOf(orgId: string, documentId: string, requestId: string) {
  const [row] = await db.select().from(documentAccessRequests).where(and(
    eq(documentAccessRequests.id, requestId), eq(documentAccessRequests.org_id, orgId), eq(documentAccessRequests.document_id, documentId),
  )).limit(1);
  return row ?? null;
}

/** The conditional decision (the header): no pending row means someone decided first. */
async function decideInTx(tx: Tx, orgId: string, requestId: string, status: 'granted' | 'declined', deciderId: string | null): Promise<void> {
  const now = new Date();
  const decided = await tx.update(documentAccessRequests)
    .set({ status, decided_by: deciderId, decided_at: now, updated_at: now })
    .where(and(eq(documentAccessRequests.id, requestId), eq(documentAccessRequests.org_id, orgId), eq(documentAccessRequests.status, 'pending')))
    .returning({ id: documentAccessRequests.id });
  if (decided.length === 0) throw alreadyDecided();
}

/** Clears every reviewer's item for the request. Never throws. */
async function resolveItems(orgId: string, requestId: string, resolution: 'granted' | 'declined', actorUserId: string): Promise<void> {
  try {
    await resolveAttentionBySource({ orgId, sourceType: 'document_access_request', sourceId: requestId, resolution, actorUserId });
  } catch {
    console.error('[document-access-requests] the request items could not be cleared');
  }
}

/** A grant with no share to write: the decision alone, under the decider's lock and a fresh edit check. */
async function grantWithoutShare(actor: DriveActor, documentId: string, requestId: string): Promise<void> {
  await db.transaction(async (tx) => {
    await lockActorInTx(tx, actor);
    await requireEdit(actor, documentId, tx);
    await decideInTx(tx, actor.org_id, requestId, 'granted', actor.id);
  });
}

/**
 * REQUESTER_GONE (the header): closed as declined with no decider; nobody is
 * told. Decided as Decline decides: the decider's locks, the request row FOR
 * UPDATE, and their edit checked again under them, so a decider who lost
 * edit while waiting closes nothing and gets the refusal (I2).
 */
async function closeRequesterGone(actor: DriveActor, documentId: string, requestId: string): Promise<never> {
  await db.transaction(async (tx) => {
    await lockActorInTx(tx, actor);
    const [row] = await tx.select({ status: documentAccessRequests.status }).from(documentAccessRequests).where(and(
      eq(documentAccessRequests.id, requestId), eq(documentAccessRequests.org_id, actor.org_id), eq(documentAccessRequests.document_id, documentId),
    )).for('update');
    if (!row) throw requestNotFound();
    await requireEdit(actor, documentId, tx);
    if (row.status !== 'pending') throw alreadyDecided();
    await decideInTx(tx, actor.org_id, requestId, 'declined', null);
  });
  await resolveItems(actor.org_id, requestId, 'declined', actor.id);
  throw requesterGone();
}

/** True when the requester holds a direct share of the page already. */
async function holdsDirectShare(orgId: string, documentId: string, requesterId: string): Promise<boolean> {
  const [share] = await db.select({ id: documentShares.id }).from(documentShares).where(and(
    eq(documentShares.org_id, orgId), eq(documentShares.document_id, documentId),
    eq(documentShares.principal_type, 'user'), eq(documentShares.principal_id, requesterId),
  )).limit(1);
  return Boolean(share);
}

/** Grants a pending request at Can view or Can edit, on this page only (the header). */
export async function grantAccessRequest(i: { orgId: string; userId: string; documentId: string; requestId: string; role: DocRole }): Promise<{ status: 'granted' }> {
  const actor = actorOf(i.orgId, i.userId);
  await requireEdit(actor, i.documentId);
  if (i.role === 'full') throw roleTooHigh();
  if (i.role !== 'view' && i.role !== 'edit') throw invalidRole();
  const request = await requestOf(i.orgId, i.documentId, i.requestId);
  if (!request) throw requestNotFound();
  if (request.status !== 'pending') throw alreadyDecided();
  const requesterId = request.requester_user_id;
  if (!(await canHoldDocumentAccess(requesterId, i.orgId))) return closeRequesterGone(actor, i.documentId, i.requestId);
  try {
    if (requesterId === i.userId || await holdsDirectShare(i.orgId, i.documentId, requesterId)) {
      await grantWithoutShare(actor, i.documentId, i.requestId);
    } else {
      await shareDocument({
        orgId: i.orgId, userId: i.userId, documentId: i.documentId, principalType: 'user', principalId: requesterId,
        role: i.role, includeSubpages: false,
        inTransaction: (tx) => decideInTx(tx, i.orgId, i.requestId, 'granted', i.userId),
      });
    }
  } catch (error) {
    if (!(error instanceof DocumentRefusal)) throw error;
    // Shared directly meanwhile: the grant stands with the share there is.
    if (error.code === 'ALREADY_SHARED') await grantWithoutShare(actor, i.documentId, i.requestId);
    // Left meanwhile. A guest decider who can't see the requester keeps shareDocument's own answer.
    else if (error.code === 'PRINCIPAL_CANNOT_HOLD_ACCESS' && !(await canHoldDocumentAccess(requesterId, i.orgId))) {
      return closeRequesterGone(actor, i.documentId, i.requestId);
    } else throw error;
  }
  await resolveItems(i.orgId, i.requestId, 'granted', i.userId);
  return { status: 'granted' };
}

/** Declines a pending request (the header) and tells the requester, naming nothing. */
export async function declineAccessRequest(i: { orgId: string; userId: string; documentId: string; requestId: string }): Promise<{ status: 'declined' }> {
  const actor = actorOf(i.orgId, i.userId);
  await requireEdit(actor, i.documentId);
  const requesterId = await db.transaction(async (tx) => {
    await lockActorInTx(tx, actor);
    const [row] = await tx.select().from(documentAccessRequests).where(and(
      eq(documentAccessRequests.id, i.requestId), eq(documentAccessRequests.org_id, i.orgId), eq(documentAccessRequests.document_id, i.documentId),
    )).for('update');
    if (!row) throw requestNotFound();
    // The decider can edit now, under the request's lock.
    await requireEdit(actor, i.documentId, tx);
    if (row.status !== 'pending') throw alreadyDecided();
    await decideInTx(tx, i.orgId, i.requestId, 'declined', i.userId);
    return row.requester_user_id;
  });
  await resolveItems(i.orgId, i.requestId, 'declined', i.userId);
  await tellDeclined(i.orgId, requesterId, i.requestId);
  return { status: 'declined' };
}

/** After commit: the requester's notice, with no document, title or reviewer in it. Never throws. */
async function tellDeclined(orgId: string, requesterId: string, requestId: string): Promise<void> {
  try {
    const notification = await createNotificationIfAllowed({
      org_id: orgId,
      user_id: requesterId,
      type: asStoredNotificationType('document_access_request'),
      title: 'Your request for access was declined',
      body: 'Ask the person who posted it if you still need it.',
      link: null,
      metadata: { subtype: 'access_request_declined', access_request_id: requestId },
    });
    if (notification) await emitVisibleNotifications([notification]);
  } catch {
    console.error('[document-access-requests] the decline notice could not be sent');
  }
}

/**
 * The document's pending requests, oldest first, for someone with edit (404
 * when they can't open it, 403 below edit). A requester the reader can't see
 * (the people rule) is null, id and name. One read-only snapshot.
 */
export async function listAccessRequests(orgId: string, userId: string, documentId: string): Promise<Array<{
  id: string; requester: { id: string; name: string } | null; role_requested: DocumentAccessRequestRole; created_at: Date;
}>> {
  return db.transaction(async (tx) => {
    await requireEdit(actorOf(orgId, userId), documentId, tx);
    const rows = await tx.select({
      id: documentAccessRequests.id, requester_id: documentAccessRequests.requester_user_id, name: users.name,
      role_requested: documentAccessRequests.role_requested, created_at: documentAccessRequests.created_at,
    }).from(documentAccessRequests)
      .innerJoin(users, eq(users.id, documentAccessRequests.requester_user_id))
      .where(and(eq(documentAccessRequests.org_id, orgId), eq(documentAccessRequests.document_id, documentId), eq(documentAccessRequests.status, 'pending')))
      .orderBy(asc(documentAccessRequests.created_at), asc(documentAccessRequests.id));
    const visible = await visiblePersonIds(await peopleViewer(orgId, userId, tx), tx);
    return rows.map((row) => ({
      id: row.id,
      requester: canSeePerson(visible, row.requester_id) ? { id: row.requester_id, name: row.name } : null,
      role_requested: row.role_requested,
      created_at: row.created_at,
    }));
  }, { isolationLevel: 'repeatable read', accessMode: 'read only' });
}
