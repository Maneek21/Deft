import { isPersonalAgent, personalAgentsOnFor } from '../lib/personal-agent-rule.js';
import { writableTaskCondition } from '../lib/deleted-project.js';
import { Hono } from 'hono';
import type { Context } from 'hono';
import { z } from 'zod';
import { eq, and, desc, gte, inArray, isNotNull, isNull, ne, or, sql } from 'drizzle-orm';
import jwt from 'jsonwebtoken';
import crypto from 'node:crypto';
import { db } from '../lib/db.js';
import { nameOrderSql } from '../lib/name-order.js';
import { againAfterDeadlock, waitAfterDeadlock } from '../lib/deadlock.js';
import { avatarColumn, avatarFor } from '../lib/avatar-address.js';
import { DEFTY_EMAIL } from '../lib/defty-identity.js';
import {
  users,
  orgMembers,
  spaces,
  spaceMembers,
  agentEmployees,
  agentChannelConnections,
  mcpTokens,
  invites,
  apiKeys,
  oauthGrants,
  oauthAccessTokens,
  oauthRefreshTokens,
  projects,
  tasks,
  taskAssignees,
  teamMembers,
  teams,
  userGroupMembers,
  userGroups,
  wikiPages,
  webPushSubscriptions,
  webSessions,
} from '@deft/db/schema';
import { env } from '../lib/env.js';
import { employeeOwnerSql } from '../lib/agent-owner-rule.js';
import { canUserInvokeAgent, isOnlyForItsOwner, readAgentAccessPolicy } from '../lib/agent-access-policy.js';
import { answersOnly, askForAccess } from '../lib/agent-access-hint.js';
import { generalGuestsFor, generalRoomOf, keepGeneralGuests } from '../lib/general-guests.js';
import { guestsWhoLead } from '../lib/guest-leads.js';
import { isPersonalProgram } from '../lib/agent-personal-program.js';
import { readAgentHandleAliases } from '../lib/mention-handle-routing.js';
import { withoutEndedStatus } from '../lib/do-not-disturb.js';
import { visibleLiveMemberForOrg } from '../lib/member-visibility.js';
import { buildTaskAssignmentRevisionMetadataSql } from '../lib/task-assignment-revision.js';
import { startTaskRules } from '../lib/task-rules.js';
import { agentBesidePeople } from '../lib/agent-diagnostics.js';
import { emailFor, hasVerifiedPeopleRole, peopleViewer, peopleViewerFromUser, personVisibleSql } from '../lib/people-visibility.js';
import { OrgMembershipError, requireOrgAdminOrOwner } from '../lib/org-membership.js';
import { holdNamedPeopleInTx } from '../lib/project-lead.js';
import { emitSpaceMemberAdded, evictActiveHuddleParticipants } from '../socket.js';
import { emitWebSessionRevocations } from '../lib/web-sessions.js';
import { buySeatsUrlFor, getSeatStatus, reserveSeat, withSeatRetry, type SeatReservation } from '../lib/seat-limit.js';
import { buildInviteUrl as buildSecretInviteUrl, buildRecoveryUrl as buildSecretRecoveryUrl } from '../lib/secret-links.js';
import { inviteMailStates, sendInviteMail } from '../lib/invite-mail.js';
import { newestOpenInvite } from '../lib/open-invites.js';
import { roleMustHaveSecondStep } from '../lib/two-step-policy.js';
import { userTwoStep } from '@deft/db/two-step';
import { closeLostRoomActionsInTx, finishLostRoomCancellations } from '../lib/lost-room-action-cancellation.js';
import { lockRoomAccessChange } from '../lib/room-access-lock.js';
import { takeSeatInTx } from '../lib/space-seats.js';
import { closeStoppedAgentWorkInTx, finishStoppedAgentWork, type StoppedAgentWork } from '../lib/agent-stopped-work.js';
import { refreshDeliveryLines } from '../lib/agent-delivery-line.js';
import { tellSchedulesStopped, type StoppedSchedule } from '../lib/agent-schedules.js';
import { agentsWhoseOwnerLeft, endAgentsOfDepartedInTx, previewDepartureOfAgents, rememberDepartedOwnerInTx, returnToAgentsInTx } from '../lib/agent-ownership.js';
import { accessLossInTx, applyAccessLossInTx, finishAccessLoss, type PendingAccessLoss } from '../lib/document-access-change.js';
import { emitDocumentAccessChanged } from '../lib/document-access-events.js';
import {
  canHoldDocumentAccessLocked, endDriveAccessOnDepartureInTx, endNamedDocumentAccessInTx, finishDriveHandover, finishDriveLosses, handOverPersonalDriveInTx,
  lockNamedDrivesInTx,
  personalDriveToHandOverInTx, PrincipalCannotHoldAccessError, type DriveHandover,
} from '../lib/drives.js';
import { endMemberFileLinksInTx, fileLinksEnabled, stayingLinks, type StayingLink } from '../lib/drive-file-links.js';
import { cancelPendingScheduledMessages } from '../lib/scheduled-message-cancel.js';
import { endMemberExportsInTx, kickMemberExports } from '../lib/member-exports.js';
import { documents, drives } from '@deft/db/documents';
import { canHoldDocumentAccessSql } from '../lib/document-access.js';
import { visibleTaskSql } from '../lib/task-visibility.js';
import { visibleListedProjectSql, visibleProjectSql } from '../lib/project-visibility.js';
import { readableSpaceSql } from '../lib/space-membership.js';
import { ensureDeftyDm } from '../lib/ensure-defty-membership.js';
import { awaitsInvitation, canSignIn, findAccountByEmail, isReservedAccountEmail } from '../lib/account-sign-in.js';
import { syncNotificationToAttention } from '../lib/attention.js';
import { visibleWikiPageCondition } from '../lib/wiki-visibility.js';
import { jsonBody } from '../lib/request-body.js';
import { AssigneeRefusedError, assertStillAssignable } from '../lib/resolve-assignee.js';
import {
  authorizeMembershipOperation, checkMembershipOperation, isProtectedMembership, lockMembership, MembershipGuardError, protectedMemberIds, recordMembershipChange, recordPrivilege,
  type LockedMembership,
} from '../lib/membership-guard.js';

const INVITE_TTL = '7d';
const RECOVERY_TTL = '24h';

const offboardingPayloadSchema = z.object({
  replacement_user_id: z.string().min(1).optional().nullable(),
  // The person's personal drive (spec 5.2, F6): handed to the replacement
  // (the default when there is one), or frozen until the owner hands it on.
  personal_drive: z.enum(['hand_over', 'freeze']).optional(),
});

/**
 * Puts a person in every default space of the workspace, unless they are a
 * guest: a guest sees only the spaces someone adds them to. Returns the ones
 * they were not in yet. Called once the role is committed, never while its
 * transaction holds the person's row: whoever posts as them would wait for all
 * of these spaces.
 */
async function joinDefaultSpaces(orgId: string, userId: string): Promise<string[]> {
  return db.transaction(async (tx) => {
    // The person's room-access lock (lib/room-access-lock.ts): a removal or a
    // demotion to guest is either finished, and seen here, or waits for this.
    await lockRoomAccessChange(tx, orgId, userId);
    const defaultSpaces = await tx.select({ id: spaces.id })
      .from(spaces)
      .innerJoin(orgMembers, and(
        eq(orgMembers.org_id, spaces.org_id), eq(orgMembers.user_id, userId), eq(orgMembers.is_active, true), ne(orgMembers.role, 'guest'),
      ))
      .where(and(eq(spaces.org_id, orgId), eq(spaces.is_default, true)));
    if (defaultSpaces.length === 0) return [];
    // In id order: two joins wait for each other instead of deadlocking.
    const joined = await tx.insert(spaceMembers)
      .values(defaultSpaces.map((space) => space.id).sort().map((spaceId) => ({ space_id: spaceId, user_id: userId })))
      .onConflictDoNothing()
      .returning({ spaceId: spaceMembers.space_id });
    return joined.map((row) => row.spaceId);
  });
}

function buildInviteUrl(token: string): string {
  return buildSecretInviteUrl(env.NEXT_PUBLIC_APP_URL, token);
}

function buildRecoveryUrl(token: string): string {
  return buildSecretRecoveryUrl(env.NEXT_PUBLIC_APP_URL, token);
}

export const memberRoutes = new Hono();

function adminForbidden(c: Context, err: unknown) {
  if (err instanceof OrgMembershipError) {
    return c.json({ error: err.message, code: err.code }, err.status as 403);
  }
  return c.json({ error: 'Only admins can perform this action', code: 'FORBIDDEN' }, 403);
}

/** A refusal for want of seats carries the purchase page for an owner (buySeatsUrlFor). */
function seatRefused(c: Context, refusal: Exclude<SeatReservation, { ok: true }>, callerRole: string) {
  const buySeatsUrl = refusal.code === 'SEAT_LIMIT_REACHED' ? buySeatsUrlFor(callerRole) : null;
  return c.json({
    error: refusal.error,
    code: refusal.code,
    seat_limit: refusal.seat_limit,
    seats_in_use: refusal.seats_in_use,
    frozen_reason: refusal.frozen_reason,
    ...(buySeatsUrl ? { buy_seats_url: buySeatsUrl } : {}),
  }, 409);
}

// GET /api/members — list all members of current org
type InviteClaims = {
  purpose?: string;
  user_id?: string;
  org_id?: string;
  email?: string;
  inviter_id?: string;
  role?: string;
  exp?: number;
};

function decodeInviteClaims(token: string): InviteClaims | null {
  const decoded = jwt.decode(token);
  if (!decoded || typeof decoded === 'string') return null;
  return decoded as InviteClaims;
}

function inviteStatus(row: { accepted_at: Date | string | null; expires_at: Date | string | null; is_in: boolean }) {
  // Someone invited back who still has a password is in at once and only signs in (routes/invites.ts readInvite).
  if (row.accepted_at || row.is_in) return 'accepted';
  if (row.expires_at && new Date(row.expires_at).getTime() < Date.now()) return 'expired';
  return 'pending';
}

function compactDate(value: Date | string | null | undefined) {
  return value ? new Date(value).toISOString() : null;
}

async function getCurrentMembership(orgId: string, userId: string) {
  const [membership] = await db.select({ role: orgMembers.role })
    .from(orgMembers)
    .where(and(eq(orgMembers.org_id, orgId), eq(orgMembers.user_id, userId), eq(orgMembers.is_active, true)))
    .limit(1);
  return membership ?? null;
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

type DepartureWork = { stopped: StoppedAgentWork; pausedEmployeeIds: string[]; stoppedSchedules: StoppedSchedule[] };

/**
 * Everything that ends a person's access to the workspace: sessions, spaces,
 * teams, groups, task assignments, personal and API keys, connected apps,
 * drives and documents. Runs inside the caller's transaction, which holds
 * the person's account and membership locks (lib/membership-guard.ts), so it
 * can never act on a membership that was restored after the removal was
 * authorized. The closed room actions, the document access loss and the work
 * agents were doing for them are pushed onto `closedActions`,
 * `documentLosses` and `stoppedWork`, for afterWorkspaceAccessEnded.
 * `linksThatStay` are the links outside that outlive the membership: the
 * caller asks stayingLinks before it changes anything.
 */
async function endWorkspaceAccess(
  tx: Tx, orgId: string, memberId: string, revokedAt: Date, linksThatStay: readonly StayingLink[], closedActions: string[] = [], documentLosses: PendingAccessLoss[] = [],
  stoppedWork: DepartureWork[] = [],
): Promise<string[]> {
  // Lock their agents before closing requests and then proposals. The
  // access settings route takes the same locks in this order.
  const { pausedAccounts, pausedEmployeeIds, stoppedSchedules } = await endAgentsOfDepartedInTx(tx, orgId, memberId, revokedAt);
  const sessions = await tx.select({ id: webSessions.id })
    .from(webSessions)
    .where(and(eq(webSessions.org_id, orgId), eq(webSessions.user_id, memberId), sql`${webSessions.revoked_at} IS NULL`))
    .for('update');
  if (sessions.length) {
    await tx.update(webSessions).set({ revoked_at: revokedAt }).where(inArray(webSessions.id, sessions.map(session => session.id)));
  }
  await endNotificationsHereInTx(tx, orgId, memberId);

  await tx.execute(sql`
    DELETE FROM ${spaceMembers}
    WHERE ${spaceMembers.user_id} = ${memberId}
      AND ${spaceMembers.space_id} IN (
        SELECT ${spaces.id}
        FROM ${spaces}
        WHERE ${spaces.org_id} = ${orgId}
      )
  `);
  // Or an invitation back into a room would let them go out.
  await cancelPendingScheduledMessages(tx, { orgId, userId: memberId });
  await tx.delete(teamMembers)
    .where(and(eq(teamMembers.org_id, orgId), eq(teamMembers.user_id, memberId)));
  await tx.execute(sql`
    DELETE FROM ${userGroupMembers}
    WHERE ${userGroupMembers.user_id} = ${memberId}
      AND ${userGroupMembers.group_id} IN (
        SELECT ${userGroups.id}
        FROM ${userGroups}
        WHERE ${userGroups.org_id} = ${orgId}
      )
  `);
  await tx.execute(sql`
    DELETE FROM ${taskAssignees}
    WHERE ${taskAssignees.user_id} = ${memberId}
      AND ${taskAssignees.task_id} IN (
        SELECT ${tasks.id}
        FROM ${tasks}
        WHERE ${tasks.org_id} = ${orgId}
      )
  `);
  await tx.update(mcpTokens)
    .set({ revoked_at: revokedAt, updated_at: revokedAt })
    .where(and(
      eq(mcpTokens.org_id, orgId),
      eq(mcpTokens.user_id, memberId),
      sql`${mcpTokens.revoked_at} IS NULL`,
    ));
  await tx.update(apiKeys)
    .set({ is_active: false, updated_at: revokedAt })
    .where(and(
      eq(apiKeys.org_id, orgId),
      eq(apiKeys.created_by, memberId),
      eq(apiKeys.is_active, true),
    ));
  await tx.update(oauthGrants)
    .set({ revoked_at: revokedAt, updated_at: revokedAt })
    .where(and(
      eq(oauthGrants.org_id, orgId),
      eq(oauthGrants.user_id, memberId),
      sql`${oauthGrants.revoked_at} IS NULL`,
    ));
  await tx.update(oauthAccessTokens)
    .set({ revoked_at: revokedAt, updated_at: revokedAt })
    .where(and(
      eq(oauthAccessTokens.org_id, orgId),
      eq(oauthAccessTokens.user_id, memberId),
      sql`${oauthAccessTokens.revoked_at} IS NULL`,
    ));
  await tx.execute(sql`
    UPDATE ${oauthRefreshTokens}
    SET revoked_at = ${revokedAt}, updated_at = ${revokedAt}
    WHERE revoked_at IS NULL
      AND grant_id IN (
        SELECT id
        FROM ${oauthGrants}
        WHERE org_id = ${orgId}
          AND user_id = ${memberId}
      )
  `);
  stoppedWork.push({ stopped: await closeStoppedAgentWorkInTx(tx, { orgId, askerId: memberId }), pausedEmployeeIds, stoppedSchedules });
  // DFX2: every room went with the workspace; their pending assistant
  // actions from rooms close with a reason, committed with the removal.
  for (const id of await closeLostRoomActionsInTx(tx, { orgId, requesterId: memberId })) closedActions.push(id);
  // Drives and documents (rules C3 and C5), after the room rule: what they
  // lost above (their membership, their chats) is what the hooks see. The
  // one departure seam (lib/drives.ts), shared with deleting an agent: it
  // freezes their personal drive, unless a removal handed it on already.
  if (pausedAccounts.length) documentLosses.push(await accessLossInTx(tx, { orgId, userIds: pausedAccounts }));
  documentLosses.push(...await endDriveAccessOnDepartureInTx(tx, orgId, memberId, linksThatStay));
  return sessions.map(session => session.id);
}

/** No browser and no app shows them this workspace's notifications until they turn them on again. */
async function endNotificationsHereInTx(tx: Tx, orgId: string, userId: string): Promise<void> {
  await tx.delete(webPushSubscriptions).where(and(eq(webPushSubscriptions.org_id, orgId), eq(webPushSubscriptions.user_id, userId)));
}

/**
 * Someone made a guest or invited back leads no project or team until they are
 * named again: a lead sees everything in it. In a team they stay a member. It
 * keeps the name of whoever left while they are away.
 */
async function endLeadsInTx(tx: Tx, orgId: string, userId: string): Promise<void> {
  const updated_at = new Date();
  await tx.update(projects).set({ lead_id: null, updated_at }).where(and(eq(projects.org_id, orgId), eq(projects.lead_id, userId)));
  await tx.update(teams).set({ lead_user_id: null, updated_at }).where(and(eq(teams.org_id, orgId), eq(teams.lead_user_id, userId)));
  await tx.update(teamMembers).set({ role: 'member', updated_at }).where(and(eq(teamMembers.org_id, orgId), eq(teamMembers.user_id, userId), eq(teamMembers.role, 'lead')));
}

async function finishMembershipNotice(notice: Parameters<typeof syncNotificationToAttention>[0] | null) {
  if (notice) await syncNotificationToAttention(notice).catch(() => console.warn('[members] notice attention copy failed'));
}

/** Runs one step after commit: false when it failed, which never stops the next. The caller logs fixed text. */
async function afterCommitStep(step: () => unknown): Promise<boolean> {
  try {
    await step();
    return true;
  } catch {
    return false;
  }
}

/**
 * After commit: the live effects of a removal. Each step runs on its own, so
 * one that fails (a lookup, a huddle eviction) never skips another. Drive and
 * document access finish first (rule C3: the access generation moves and live
 * document connections re-check; a frozen or handed-on drive's documents are
 * refetched by their viewers, C4), then the handed-on drives (the new
 * holder's notice), then sessions, the closed room actions, the stopped agent
 * work, and the huddle eviction, which only applies if the person is still
 * removed.
 */
async function afterWorkspaceAccessEnded(
  orgId: string, memberId: string, sessionIds: string[], closedActions: string[], documentLosses: PendingAccessLoss[] = [],
  handovers: DriveHandover[] = [], stoppedWork: DepartureWork[] = [],
) {
  if (!(await afterCommitStep(() => finishDriveLosses(documentLosses)))) {
    console.error('[members] finishing document access after a removal failed');
  }
  for (const handover of handovers) {
    if (!(await afterCommitStep(() => finishDriveHandover(handover)))) console.error('[members] finishing a personal drive handover failed');
  }
  if (!(await afterCommitStep(() => emitWebSessionRevocations(sessionIds)))) {
    console.error('[members] revoking web sessions after a removal failed');
  }
  // The downloads they made go from the disk now.
  await kickMemberExports();
  // DFX2: receipts and attention items of the actions closed in the removal.
  if (!(await afterCommitStep(() => finishLostRoomCancellations(orgId, closedActions)))) {
    console.error('[members] finishing closed room actions after a removal failed');
  }
  for (const { stopped, pausedEmployeeIds, stoppedSchedules } of stoppedWork) {
    for (const id of pausedEmployeeIds) await refreshDeliveryLines(orgId, id);
    await finishStoppedAgentWork(stopped);
    await tellSchedulesStopped(stoppedSchedules);
  }
  await refreshDeliveryLines(orgId, { userId: memberId });
  const huddlesEnded = await afterCommitStep(async () => {
    const [still] = await db.select({ is_active: orgMembers.is_active }).from(orgMembers)
      .where(and(eq(orgMembers.org_id, orgId), eq(orgMembers.user_id, memberId))).limit(1);
    if (still && !still.is_active) {
      await evictActiveHuddleParticipants({ orgId, userId: memberId, reason: 'org_membership_revoked' });
    }
  });
  if (!huddlesEnded) console.error('[members] ending huddles after a removal failed');
}

type Reassigned = { replacement_user_id: string | null; primary_open_tasks: number; led_projects: number; led_teams: number };

/** The membership was gone or already inactive under the removal's locks (a removal that raced another). */
class MemberAlreadyRemovedError extends Error {}

/**
 * Removes a member: the one locked path, the owner-only rule, then (under the
 * same locks) the reassignment of their open work and the end of every
 * access. A refusal changes nothing. The active status is checked again under
 * the locks, so a removal that waited for another one finds the member gone
 * (MemberAlreadyRemovedError) and hands nothing over.
 *
 * Two removals that name each other as replacement lock each other's
 * membership in opposite orders (each member's row first, the replacement's
 * second, after the room-access lock), and PostgreSQL rolls one back with
 * 40P01. That transaction runs again, from the room-access lock, up to
 * DEADLOCK_ATTEMPTS times after a short jittered pause: by then the other
 * removal has committed, and the retry answers as it would have done had it
 * come second (its replacement is no longer active). Each attempt collects
 * afresh, so the steps after commit run once, for the attempt that committed.
 */
async function revokeMemberWorkspaceAccess(
  orgId: string, memberId: string, actor: { userId: string }, replacementUserId: string | null = null, handOverPersonalDrive = true,
): Promise<Reassigned> {
  for (let attempt = 1; ; attempt += 1) {
    const revokedAt = new Date();
    let reassigned: Reassigned = { replacement_user_id: replacementUserId, primary_open_tasks: 0, led_projects: 0, led_teams: 0 };
    const closedActions: string[] = [];
    const documentLosses: PendingAccessLoss[] = [];
    const stoppedWork: DepartureWork[] = [];
    const handovers: DriveHandover[] = [];
    let revokedSessionIds: string[];
    try {
      revokedSessionIds = await db.transaction(async (tx) => {
        // DFX2: the person's room-access lock first (lib/room-access-lock.ts).
        await lockRoomAccessChange(tx, orgId, memberId);
        const locked = await lockMembership(tx, { orgId, targetUserId: memberId });
        if (!locked.account || !locked.membership?.is_active) throw new MemberAlreadyRemovedError();
        const refusal = await authorizeMembershipOperation(tx, { orgId, actor, locked, targetUserId: memberId });
        if (refusal) throw new MembershipGuardError(refusal);
        // Before anything changes: the handover, the membership and the rooms all take rights away.
        const linksThatStay = await stayingLinks(tx, orgId, memberId);
        if (replacementUserId) {
          reassigned = await reassignMemberOwnership(tx, orgId, memberId, replacementUserId, {
            actorId: actor.userId, handOver: handOverPersonalDrive, handovers,
          });
        }
        await recordMembershipChange(tx, { orgId, targetUserId: memberId, locked, change: { isActive: false } });
        await tx.update(orgMembers).set({ is_active: false, updated_at: revokedAt }).where(eq(orgMembers.id, locked.membership.id));
        return endWorkspaceAccess(tx, orgId, memberId, revokedAt, linksThatStay, closedActions, documentLosses, stoppedWork);
      });
    } catch (error) {
      await waitAfterDeadlock(error, attempt);
      continue;
    }
    // Committed: these run once, outside the retry, each step on its own.
    await afterWorkspaceAccessEnded(orgId, memberId, revokedSessionIds, closedActions, documentLosses, handovers, stoppedWork);
    return reassigned;
  }
}

class ReassignmentError extends Error {}

/** What a removal does with the person's personal drive (reassignMemberOwnership). */
type PersonalDriveHandOff = { actorId: string; handOver: boolean; handovers: DriveHandover[] };

/**
 * Moves the person's open work to the replacement, on the caller's locked
 * transaction, and, unless the remover chose to freeze it, hands their live,
 * unfrozen personal drive to the replacement (spec 5.2, F6). A drive frozen
 * before stays frozen: only the workspace owner hands it on. The handover is
 * pushed onto `drive.handovers`, to finish after commit.
 *
 * When there is a drive to hand on, the replacement's eligibility is checked
 * first, with their membership (and, for an agent, employee) rows locked
 * until commit (canHoldDocumentAccessLocked): a replacement who can't hold
 * access, inactive or from another workspace included, fails the removal
 * with PrincipalCannotHoldAccessError.
 *
 * Lock order, after the caller's room-access lock and the member's users and
 * org_members rows (FOR UPDATE): the replacement's users row, the member's
 * unfrozen personal drive FOR UPDATE, then the replacement's org_members and
 * employee rows FOR SHARE.
 * The owner's handover route takes the holder's rows FOR SHARE before a
 * frozen drive FOR UPDATE; the two never lock the same drive (see
 * routes/drives.ts, POST /:id/handover).
 */
async function reassignMemberOwnership(tx: Tx, orgId: string, memberId: string, replacementUserId: string, drive: PersonalDriveHandOff) {
  if (memberId === replacementUserId) {
    throw new ReassignmentError('Replacement cannot be the member being removed');
  }

  await holdNamedPeopleInTx(tx, orgId, [replacementUserId]);
  const personalDrive = drive.handOver ? await personalDriveToHandOverInTx(tx, orgId, memberId) : null;
  if (personalDrive && !(await canHoldDocumentAccessLocked(tx, orgId, replacementUserId))) {
    throw new PrincipalCannotHoldAccessError();
  }

  const [replacement] = await tx.select({ role: orgMembers.role, kind: users.kind }).from(orgMembers)
    .innerJoin(users, eq(users.id, orgMembers.user_id))
    .where(and(eq(orgMembers.org_id, orgId), eq(orgMembers.user_id, replacementUserId), eq(orgMembers.is_active, true)))
    .limit(1).for('share', { of: orgMembers });
  if (!replacement) {
    throw new ReassignmentError('Replacement must be an active member of this organization');
  }
  // Their membership is held now. Whoever takes the work and the leads over themselves still manages members at this moment.
  if (replacementUserId === drive.actorId && replacement.role !== 'owner' && replacement.role !== 'admin') {
    throw new MembershipGuardError('Only the owner or an admin can manage members');
  }
  // It takes over the person's work, and only its owner gives someone's personal agent any.
  await assertStillAssignable(tx, orgId, [replacementUserId], { visibleTo: drive.actorId },
    'Only the owner of this personal agent can give it the work of someone who leaves. Choose someone else.');

  const reassignedAt = new Date();
  const reassignedTasks = await tx
    .update(tasks)
    .set({
      assignee_id: replacementUserId,
      updated_at: reassignedAt,
      metadata: buildTaskAssignmentRevisionMetadataSql(globalThis.crypto.randomUUID()),
    })
    .where(and(
      eq(tasks.org_id, orgId),
      eq(tasks.assignee_id, memberId),
      writableTaskCondition(),
      sql`${tasks.status} NOT IN ('done', 'cancelled')`,
    ))
    .returning({ id: tasks.id });
  await startTaskRules(tx, {
    orgId, actorUserId: drive.actorId, changes: reassignedTasks.map((task) => ({ taskId: task.id, start: 'task.assigned' })),
  });

  const reassignedProjects = await tx
    .update(projects)
    .set({ lead_id: replacementUserId, updated_at: reassignedAt })
    .where(and(
      eq(projects.org_id, orgId),
      eq(projects.lead_id, memberId),
      eq(projects.is_deleted, false),
    ))
    .returning({ id: projects.id });

  const reassignedTeams = await tx
    .update(teams)
    .set({ lead_user_id: replacementUserId, updated_at: reassignedAt })
    .where(and(
      eq(teams.org_id, orgId),
      eq(teams.lead_user_id, memberId),
      eq(teams.is_archived, false),
    ))
    .returning({ id: teams.id });

  for (const team of reassignedTeams) {
    await tx
      .insert(teamMembers)
      .values({
        id: crypto.randomUUID(),
        org_id: orgId,
        team_id: team.id,
        user_id: replacementUserId,
        role: 'lead',
      })
      .onConflictDoUpdate({
        target: [teamMembers.team_id, teamMembers.user_id],
        set: { role: 'lead', updated_at: reassignedAt },
      });
  }

  // The creator field controls rename, archive and member removal. Hold the
  // existing channel membership through commit without joining anyone or
  // returning private channel details to the person performing the removal.
  if (replacement.role !== 'guest' && replacement.kind === 'human') {
    await tx.update(spaces)
      .set({ created_by: replacementUserId, updated_at: reassignedAt })
      .where(and(
        eq(spaces.org_id, orgId),
        eq(spaces.created_by, memberId),
        inArray(spaces.type, ['public', 'private']),
        sql`EXISTS (
          SELECT 1 FROM ${spaceMembers}
          WHERE ${spaceMembers.space_id} = ${spaces.id}
            AND ${spaceMembers.user_id} = ${replacementUserId}
          FOR SHARE
        )`,
      ));
  }

  if (personalDrive) {
    drive.handovers.push((await handOverPersonalDriveInTx(tx, personalDrive, replacementUserId, drive.actorId, 'removal')).handover);
  }

  return {
    replacement_user_id: replacementUserId,
    primary_open_tasks: reassignedTasks.length,
    led_projects: reassignedProjects.length,
    led_teams: reassignedTeams.length,
  };
}

/**
 * W1-MEMBERS-004: the preview names only the rooms and open tasks `viewerId`
 * can read; the rest are counts (rooms by type). The totals in `counts` still
 * cover everything, because the hand-over moves every open primary task, led
 * project and led team to one replacement and needs no room's identity.
 */
async function buildOffboardingPreview(orgId: string, memberId: string, viewerId: string) {
  const readableRoom = readableSpaceSql(viewerId, spaceMembers.space_id, sql`${orgId}`);
  const openPrimaryTask = and(
    eq(tasks.org_id, orgId),
    eq(tasks.assignee_id, memberId),
    writableTaskCondition(),
    sql`${tasks.status} NOT IN ('done', 'cancelled')`,
  );
  const [
    spaceRows,
    teamRows,
    groupRows,
    primaryTasks,
    secondaryTaskRows,
    ledProjects,
    ledTeams,
    departing,
    oauthRows,
    spaceCountRows,
    teamCountRows,
    groupCountRows,
    primaryTaskCountRows,
    ledProjectCountRows,
    ledTeamCountRows,
    personalDriveDocumentRows,
    cannotHoldDriveRows,
    hiddenSpaceRows,
    visiblePrimaryTaskCountRows,
    linksThatStay,
    linksOn,
    generalRoom,
    stopsLeading,
    projectsWithoutLead,
  ] = await Promise.all([
    db.select({
      id: spaces.id,
      name: spaces.name,
      type: spaces.type,
    })
      .from(spaceMembers)
      .innerJoin(spaces, eq(spaces.id, spaceMembers.space_id))
      .where(and(eq(spaces.org_id, orgId), eq(spaceMembers.user_id, memberId), readableRoom))
      .orderBy(nameOrderSql(spaces.name), spaces.id)
      .limit(12),
    db.select({
      id: teams.id,
      name: teams.name,
      handle: teams.handle,
      role: teamMembers.role,
    })
      .from(teamMembers)
      .innerJoin(teams, eq(teams.id, teamMembers.team_id))
      .where(and(eq(teamMembers.org_id, orgId), eq(teamMembers.user_id, memberId)))
      .orderBy(teams.name)
      .limit(12),
    db.select({
      id: userGroups.id,
      name: userGroups.name,
      handle: userGroups.handle,
    })
      .from(userGroupMembers)
      .innerJoin(userGroups, eq(userGroups.id, userGroupMembers.group_id))
      .where(and(eq(userGroups.org_id, orgId), eq(userGroupMembers.user_id, memberId)))
      .orderBy(nameOrderSql(userGroups.name), userGroups.id)
      .limit(12),
    db.select({
      id: tasks.id,
      title: tasks.title,
      status: tasks.status,
      priority: tasks.priority,
      project_id: tasks.project_id,
    })
      .from(tasks)
      .where(and(openPrimaryTask, visibleTaskSql(viewerId)))
      .orderBy(desc(tasks.updated_at))
      .limit(12),
    db.select({
      count: sql<number>`count(*)::int`,
    })
      .from(taskAssignees)
      .innerJoin(tasks, eq(tasks.id, taskAssignees.task_id))
      .where(and(
        eq(tasks.org_id, orgId),
        eq(taskAssignees.user_id, memberId),
        writableTaskCondition(),
        sql`${tasks.status} NOT IN ('done', 'cancelled')`,
      )),
    db.select({
      id: projects.id,
      name: projects.name,
      prefix: projects.prefix,
    })
      .from(projects)
      .where(and(eq(projects.org_id, orgId), eq(projects.lead_id, memberId), eq(projects.is_deleted, false)))
      .orderBy(projects.name)
      .limit(12),
    db.select({
      id: teams.id,
      name: teams.name,
      handle: teams.handle,
    })
      .from(teams)
      .where(and(eq(teams.org_id, orgId), eq(teams.lead_user_id, memberId), eq(teams.is_archived, false)))
      .orderBy(teams.name)
      .limit(12),
    previewDepartureOfAgents(orgId, memberId),
    db.select({ count: sql<number>`count(*)::int` })
      .from(oauthGrants)
      .where(and(eq(oauthGrants.org_id, orgId), eq(oauthGrants.user_id, memberId), sql`${oauthGrants.revoked_at} IS NULL`)),
    db.select({ count: sql<number>`count(*)::int` })
      .from(spaceMembers)
      .innerJoin(spaces, eq(spaces.id, spaceMembers.space_id))
      .where(and(eq(spaces.org_id, orgId), eq(spaceMembers.user_id, memberId))),
    db.select({ count: sql<number>`count(*)::int` })
      .from(teamMembers)
      .innerJoin(teams, eq(teams.id, teamMembers.team_id))
      .where(and(eq(teamMembers.org_id, orgId), eq(teamMembers.user_id, memberId))),
    db.select({ count: sql<number>`count(*)::int` })
      .from(userGroupMembers)
      .innerJoin(userGroups, eq(userGroups.id, userGroupMembers.group_id))
      .where(and(eq(userGroups.org_id, orgId), eq(userGroupMembers.user_id, memberId))),
    db.select({ count: sql<number>`count(*)::int` })
      .from(tasks)
      .where(and(
        eq(tasks.org_id, orgId),
        eq(tasks.assignee_id, memberId),
        writableTaskCondition(),
        sql`${tasks.status} NOT IN ('done', 'cancelled')`,
      )),
    db.select({ count: sql<number>`count(*)::int` })
      .from(projects)
      .where(and(eq(projects.org_id, orgId), eq(projects.lead_id, memberId), eq(projects.is_deleted, false))),
    db.select({ count: sql<number>`count(*)::int` })
      .from(teams)
      .where(and(eq(teams.org_id, orgId), eq(teams.lead_user_id, memberId), eq(teams.is_archived, false))),
    // A live, unfrozen personal drive with a document in it: the one a
    // removal can hand to the replacement (spec 5.2, F6). Whether, not what.
    db.select({ id: documents.id })
      .from(documents)
      .innerJoin(drives, and(eq(drives.id, documents.drive_id), eq(drives.org_id, documents.org_id)))
      .where(and(
        eq(drives.org_id, orgId), eq(drives.owner_user_id, memberId), eq(drives.kind, 'personal'), eq(drives.is_deleted, false),
        sql`${drives.frozen_at} IS NULL`, eq(documents.is_deleted, false),
      ))
      .limit(1),
    // Active members who can't be given that drive (an agent whose own
    // employee is paused, for one): the dialog doesn't offer them for it.
    db.execute(sql`SELECT preview_member.user_id FROM ${orgMembers} preview_member
      WHERE preview_member.org_id = ${orgId} AND preview_member.is_active = true AND preview_member.user_id <> ${memberId}
        AND NOT ${canHoldDocumentAccessSql(sql.raw('preview_member.user_id'), orgId)}
      ORDER BY preview_member.user_id`),
    db.select({ type: spaces.type, count: sql<number>`count(*)::int` })
      .from(spaceMembers)
      .innerJoin(spaces, eq(spaces.id, spaceMembers.space_id))
      .where(and(eq(spaces.org_id, orgId), eq(spaceMembers.user_id, memberId), sql`NOT ${readableRoom}`))
      .groupBy(spaces.type),
    db.select({ count: sql<number>`count(*)::int` })
      .from(tasks)
      .where(and(openPrimaryTask, visibleTaskSql(viewerId))),
    stayingLinks(db, orgId, memberId),
    fileLinksEnabled(db, orgId),
    generalRoomOf(db, orgId, memberId),
    // Led by name or by their role in it, as endLeadsInTx ends them.
    db.select({ name: sql<string>`${teams.name} || CASE WHEN ${teams.is_archived} THEN ' (archived)' ELSE '' END`, count: sql<number>`count(*) OVER ()::int` })
      .from(teams)
      .leftJoin(teamMembers, and(eq(teamMembers.team_id, teams.id), eq(teamMembers.user_id, memberId), eq(teamMembers.role, 'lead')))
      .where(and(eq(teams.org_id, orgId), or(eq(teams.lead_user_id, memberId), isNotNull(teamMembers.id))))
      .orderBy(teams.is_archived, nameOrderSql(teams.name), teams.id)
      .limit(3),
    // One in the trash counts for as long as it can come back.
    db.select({ name: sql<string>`${projects.name} || CASE WHEN ${projects.is_deleted} THEN ' (in the trash)' ELSE '' END`, count: sql<number>`count(*) OVER ()::int` })
      .from(projects)
      .where(and(eq(projects.org_id, orgId), eq(projects.lead_id, memberId), or(eq(projects.is_deleted, false), sql`${projects.deleted_at} > now() - interval '7 days'`)))
      .orderBy(projects.is_deleted, nameOrderSql(projects.name), projects.id)
      .limit(3),
  ]);
  const hiddenSpaces: Record<string, number> = {};
  for (const row of hiddenSpaceRows) hiddenSpaces[row.type] = Number(row.count ?? 0);
  const hiddenSpaceCount = Object.values(hiddenSpaces).reduce((sum, n) => sum + n, 0);
  const primaryOpenTaskCount = Number(primaryTaskCountRows[0]?.count ?? 0);
  const hiddenPrimaryOpenTasks = Math.max(0, primaryOpenTaskCount - Number(visiblePrimaryTaskCountRows[0]?.count ?? 0));

  return {
    // The links outside that keep working until their end date, those kept too that work again once their file
    // or doc is out of the trash, or no longer blocked, and whether links are on for the workspace now.
    links_outside: { kept: linksThatStay.filter((link) => link.ready).length, waiting: linksThatStay.filter((link) => link.ready === false).length, on: linksOn },
    personal_drive_with_documents: personalDriveDocumentRows.length > 0,
    // For a change to guest, not for a removal: the room they leave with their role, and what they stop leading.
    leaves_as_guest: generalRoom?.name ?? null,
    stops_leading_teams: { names: stopsLeading.map((team) => team.name), count: Number(stopsLeading[0]?.count ?? 0) },
    stops_leading_projects: { names: projectsWithoutLead.map((project) => project.name), count: Number(projectsWithoutLead[0]?.count ?? 0) },
    cannot_hold_drive_ids: (cannotHoldDriveRows.rows as Array<{ user_id: string }>).map((row) => row.user_id),
    revoke_now: {
      spaces: spaceRows,
      // Rooms the viewer cannot read: counts by type, never names or ids.
      hidden_spaces: hiddenSpaces,
      teams: teamRows,
      groups: groupRows,
      secondary_task_assignments: Number(secondaryTaskRows[0]?.count ?? 0),
      // The agents they own, which pause, and every key that ends: theirs, those agents', and those they made for other agents.
      agents: departing.agents,
      active_mcp_tokens: departing.mcpTokens,
      active_api_keys: departing.apiKeys,
      active_channel_keys: departing.channelKeys,
      active_oauth_grants: Number(oauthRows[0]?.count ?? 0),
    },
    needs_reassignment: {
      primary_open_tasks: primaryTasks,
      hidden_primary_open_tasks: hiddenPrimaryOpenTasks,
      led_projects: ledProjects,
      led_teams: ledTeams,
    },
    counts: {
      spaces: Number(spaceCountRows[0]?.count ?? 0),
      hidden_spaces: hiddenSpaceCount,
      teams: Number(teamCountRows[0]?.count ?? 0),
      groups: Number(groupCountRows[0]?.count ?? 0),
      primary_open_tasks: primaryOpenTaskCount,
      secondary_task_assignments: Number(secondaryTaskRows[0]?.count ?? 0),
      led_projects: Number(ledProjectCountRows[0]?.count ?? 0),
      led_teams: Number(ledTeamCountRows[0]?.count ?? 0),
      active_mcp_tokens: departing.mcpTokens,
      active_api_keys: departing.apiKeys,
      active_channel_keys: departing.channelKeys,
      active_oauth_grants: Number(oauthRows[0]?.count ?? 0),
    },
  };
}

/** Whether somebody is in already, from the rows a change has locked: they can sign in here, so their invitation is not renewed or withdrawn. */
const isIn = (locked: LockedMembership | null) => Boolean(locked?.membership?.is_active && locked.account?.password_hash && locked.account.email_verified);

/**
 * The account an open invitation is for, and whether isIn holds for it: the one its link names; without one, as when an address
 * is looked up (lib/account-sign-in.ts), the account with exactly this address, or the only one with it in other capital letters.
 */
async function invitedAccounts(orgId: string, open: Array<{ email: string | null }>): Promise<(email: string | null, userId: string | undefined) => { id: string; is_in: boolean } | undefined> {
  const addresses = [...new Set(open.flatMap((row) => row.email?.toLowerCase() ?? []))];
  if (addresses.length === 0) return () => undefined;
  const address = sql<string>`lower(${users.email})`;
  const people = await db.select({
    id: users.id, email: users.email, address,
    is_in: sql<boolean>`(${orgMembers.is_active} AND ${users.password_hash} IS NOT NULL AND ${users.email_verified})`,
  }).from(orgMembers).innerJoin(users, eq(orgMembers.user_id, users.id))
    .where(and(eq(orgMembers.org_id, orgId), inArray(address, addresses)));
  const byAddress = new Map<string, typeof people>();
  for (const person of people) byAddress.set(person.address, [...byAddress.get(person.address) ?? [], person]);
  return (email, userId) => {
    const accounts = byAddress.get(email?.toLowerCase() ?? '') ?? [];
    return userId ? accounts.find((person) => person.id === userId)
      : accounts.find((person) => person.email === email) ?? (accounts.length === 1 ? accounts[0] : undefined);
  };
}

async function listOrgInvites(orgId: string) {
  const rows = await db.select({
    id: invites.id,
    email: invites.email,
    token: invites.token,
    invited_by: invites.invited_by,
    inviter_name: users.name,
    accepted_by: invites.accepted_by,
    accepted_at: invites.accepted_at,
    expires_at: invites.expires_at,
    created_at: invites.created_at,
    updated_at: invites.updated_at,
  })
    .from(invites)
    .leftJoin(users, eq(invites.invited_by, users.id))
    .where(eq(invites.org_id, orgId))
    .orderBy(desc(invites.created_at), desc(invites.id));

  const claimsOf = new Map(rows.map((row) => [row.id, decodeInviteClaims(row.token)]));
  const invited = rows.flatMap((row) => (row.accepted_at ? [] : claimsOf.get(row.id)?.user_id ?? []));
  const [ownersAlone, accountOf] = await Promise.all([
    protectedMemberIds(db, orgId, [...new Set(invited)]),
    invitedAccounts(orgId, rows.filter((row) => !row.accepted_at)),
  ]);

  return rows.map((row) => {
    const claims = claimsOf.get(row.id);
    const account = row.accepted_at ? undefined : accountOf(row.email, claims?.user_id);
    return {
      id: row.id,
      email: row.email ?? claims?.email ?? '',
      role: claims?.role ?? 'member',
      user_id: claims?.user_id ?? account?.id ?? null,
      invited_by: row.invited_by,
      inviter_name: row.inviter_name,
      accepted_by: row.accepted_by,
      accepted_at: compactDate(row.accepted_at),
      expires_at: compactDate(row.expires_at),
      created_at: compactDate(row.created_at),
      updated_at: compactDate(row.updated_at),
      status: inviteStatus({ ...row, is_in: Boolean(account?.is_in) }),
      // Only the owner can send it again or revoke it.
      ...(!row.accepted_at && claims?.user_id ? { owner_only: ownersAlone.has(claims.user_id) } : {}),
    };
  });
}

/** Whether an invitation still has this link: not revoked, not accepted, not given a newer one. */
async function inviteLinkStands(token: string): Promise<boolean> {
  const [invite] = await db.select({ id: invites.id }).from(invites)
    .where(and(eq(invites.token, token), isNull(invites.accepted_at))).limit(1);
  return Boolean(invite);
}

function mapCountRows(rows: Array<Record<string, unknown>>, key = 'user_id') {
  const out = new Map<string, number>();
  for (const row of rows) {
    const id = row[key];
    const count = row.count;
    if (typeof id === 'string') out.set(id, Number(count ?? 0));
  }
  return out;
}

function mapTaskRows(rows: Array<Record<string, unknown>>) {
  const out = new Map<string, { open: number; total: number }>();
  for (const row of rows) {
    const id = row.user_id;
    if (typeof id === 'string') {
      out.set(id, { open: Number(row.open ?? 0), total: Number(row.total ?? 0) });
    }
  }
  return out;
}

// Count only spaces, tasks and wiki pages the viewer may read.
async function loadPeopleStats(orgId: string, userIds: string[], viewerId: string) {
  if (userIds.length === 0) {
    return {
      spaces: new Map<string, number>(),
      tasks: new Map<string, { open: number; total: number }>(),
      projects: new Map<string, number>(),
      wiki: new Map<string, number>(),
      mcp: new Map<string, number>(),
      api: new Map<string, number>(),
      oauth: new Map<string, number>(),
    };
  }

  const [
    spaceRows,
    taskRows,
    projectRows,
    wikiRows,
    mcpRows,
    apiRows,
    oauthRows,
  ] = await Promise.all([
    db.select({
      user_id: spaceMembers.user_id,
      count: sql<number>`count(*)::int`,
    })
      .from(spaceMembers)
      .innerJoin(spaces, eq(spaces.id, spaceMembers.space_id))
      .where(and(eq(spaces.org_id, orgId), inArray(spaceMembers.user_id, userIds), readableSpaceSql(viewerId, spaceMembers.space_id, sql`${orgId}`)))
      .groupBy(spaceMembers.user_id),
    db.select({
      user_id: tasks.assignee_id,
      open: sql<number>`count(*) filter (where ${tasks.status} not in ('done', 'cancelled') and ${tasks.is_deleted} = false)::int`,
      total: sql<number>`count(*) filter (where ${tasks.is_deleted} = false)::int`,
    })
      .from(tasks)
      .where(and(eq(tasks.org_id, orgId), inArray(tasks.assignee_id, userIds), visibleTaskSql(viewerId, undefined, orgId)))
      .groupBy(tasks.assignee_id),
    db.select({
      user_id: projects.lead_id,
      count: sql<number>`count(*) filter (where ${projects.is_deleted} = false)::int`,
    })
      .from(projects)
      // A guest counts only the projects connected to what they can see (lib/project-visibility.ts).
      .where(and(eq(projects.org_id, orgId), inArray(projects.lead_id, userIds), visibleListedProjectSql(viewerId, orgId)))
      .groupBy(projects.lead_id),
    db.select({
      user_id: wikiPages.user_id,
      count: sql<number>`count(*) filter (where ${wikiPages.is_deleted} = false)::int`,
    })
      .from(wikiPages)
      .where(and(eq(wikiPages.org_id, orgId), inArray(wikiPages.user_id, userIds), visibleWikiPageCondition(viewerId, orgId)))
      .groupBy(wikiPages.user_id),
    db.select({
      user_id: mcpTokens.user_id,
      count: sql<number>`count(*) filter (where ${mcpTokens.revoked_at} is null)::int`,
    })
      .from(mcpTokens)
      .where(and(eq(mcpTokens.org_id, orgId), inArray(mcpTokens.user_id, userIds)))
      .groupBy(mcpTokens.user_id),
    db.select({
      user_id: apiKeys.created_by,
      count: sql<number>`count(*) filter (where ${apiKeys.is_active} = true)::int`,
    })
      .from(apiKeys)
      .where(and(eq(apiKeys.org_id, orgId), inArray(apiKeys.created_by, userIds)))
      .groupBy(apiKeys.created_by),
    db.select({
      user_id: oauthGrants.user_id,
      count: sql<number>`count(*) filter (where ${oauthGrants.revoked_at} is null)::int`,
    })
      .from(oauthGrants)
      .where(and(eq(oauthGrants.org_id, orgId), inArray(oauthGrants.user_id, userIds)))
      .groupBy(oauthGrants.user_id),
  ]);

  return {
    spaces: mapCountRows(spaceRows as Array<Record<string, unknown>>),
    tasks: mapTaskRows(taskRows as Array<Record<string, unknown>>),
    projects: mapCountRows(projectRows as Array<Record<string, unknown>>),
    wiki: mapCountRows(wikiRows as Array<Record<string, unknown>>),
    mcp: mapCountRows(mcpRows as Array<Record<string, unknown>>),
    api: mapCountRows(apiRows as Array<Record<string, unknown>>),
    oauth: mapCountRows(oauthRows as Array<Record<string, unknown>>),
  };
}

memberRoutes.get('/', async (c) => {
  try {
    const user = c.get('user');
    // A guest sees only the people who share a space with them, without
    // their email addresses (lib/people-visibility.ts).
    const verifiedRole = hasVerifiedPeopleRole(user) ? user.role : undefined;
    const viewer = verifiedRole
      ? peopleViewerFromUser({ id: user.id, org_id: user.org_id, role: verifiedRole })
      : await peopleViewer(user.org_id, user.id);

    const members = await db.select({
      id: users.id,
      name: users.name,
      email: users.email,
      kind: users.kind,
      avatar_url: avatarColumn(c),
      status_emoji: users.status_emoji,
      status_text: users.status_text,
      status_expires_at: users.status_expires_at,
      role: orgMembers.role,
      agent_employee_id: agentEmployees.id,
      agent_slug: agentEmployees.slug,
      agent_wake_mode: agentEmployees.wake_mode,
      agent_is_active: agentEmployees.is_active,
      agent_runtime_kind: agentEmployees.runtime_kind,
      agent_creator: employeeOwnerSql(user.org_id),
      agent_heartbeat_overrides: agentEmployees.heartbeat_overrides,
      agent_channel_status: agentChannelConnections.status,
      agent_channel_last_seen_at: agentChannelConnections.last_seen_at,
      agent_connected_as: agentChannelConnections.metadata,
    })
      .from(orgMembers)
      .innerJoin(users, eq(orgMembers.user_id, users.id))
      .leftJoin(
        agentEmployees,
        and(
          eq(agentEmployees.user_id, users.id),
          eq(agentEmployees.org_id, user.org_id),
          eq(agentEmployees.is_deleted, false),
        ),
      )
      .leftJoin(
        agentChannelConnections,
        and(
          eq(agentChannelConnections.agent_employee_id, agentEmployees.id),
          eq(agentChannelConnections.org_id, user.org_id),
        ),
      )
      .where(
        and(
          eq(orgMembers.org_id, user.org_id),
          eq(orgMembers.is_active, true),
          visibleLiveMemberForOrg(orgMembers.org_id),
          personVisibleSql(viewer, users.id),
        )
      );

    // Clear expired statuses
    const now = new Date();
    const channelConnectedWindowMs = 5 * 60_000;
    // Evaluate only visible members. Neither the policy nor its audience leaves this route.
    const policies = members.map(m => readAgentAccessPolicy({
      runtime_kind: m.agent_runtime_kind, heartbeat_overrides: m.agent_heartbeat_overrides,
    }));
    const needsTeams = policies.some(policy => policy.preset === 'team');
    const needsOwnerLeft = user.role === 'owner' || user.role === 'admin';
    const needsPersonalOn = members.some((m) => isPersonalAgent(m.agent_heartbeat_overrides));
    const [actorTeamIds, ownerLeft, personalOn] = await Promise.all([
      needsTeams
        ? db.select({ id: teamMembers.team_id }).from(teamMembers)
            .innerJoin(teams, eq(teams.id, teamMembers.team_id))
            .where(and(eq(teamMembers.org_id, user.org_id), eq(teamMembers.user_id, user.id),
              eq(teams.org_id, user.org_id), eq(teams.is_archived, false)))
            .then(rows => rows.map(team => team.id))
        : Promise.resolve<string[]>([]),
      // An owner the viewer cannot see may still be an active workspace member.
      needsOwnerLeft
        ? agentsWhoseOwnerLeft(user.org_id, members.flatMap((m) =>
            m.agent_employee_id ? [{ id: m.agent_employee_id }] : []))
        : Promise.resolve(null),
      needsPersonalOn ? personalAgentsOnFor(user.org_id, db) : Promise.resolve(false),
    ]);
    // Whom to ask about an agent this person may not use: its owner, when they are in this very list.
    const peopleNames = new Map(members
      .filter((member) => member.kind === 'human' && ['owner', 'admin', 'member'].includes(member.role))
      .map((member) => [member.id, member.name]));
    const expiredStatusUserIds: string[] = [];
    const result = members.map(({ agent_employee_id, agent_creator, agent_heartbeat_overrides, agent_channel_status, agent_channel_last_seen_at, agent_connected_as, ...member }, index) => {
      // is_defty is read before a guest's view hides the email address.
      // @claude never means somebody else's own agent.
      const personalAgent = isPersonalAgent(agent_heartbeat_overrides);
      const agentHandleAliases = personalAgent && agent_creator !== user.id ? [] : readAgentHandleAliases(agent_heartbeat_overrides);
      const isEmployeeAgent = Boolean(member.agent_slug);
      const lastSeenMs = agent_channel_last_seen_at ? new Date(agent_channel_last_seen_at).getTime() : 0;
      const agentChannelConnected = isEmployeeAgent
        ? Boolean(
            agent_channel_status === 'connected'
            && Number.isFinite(lastSeenMs)
            && lastSeenMs > 0
            && (now.getTime() - lastSeenMs) <= channelConnectedWindowMs,
          )
        : undefined;
      const ownerAlone = isEmployeeAgent && isOnlyForItsOwner(
        { runtime_kind: member.agent_runtime_kind, heartbeat_overrides: agent_heartbeat_overrides }, isPersonalProgram(agent_connected_as),
      );
      const canInvoke = isEmployeeAgent && (!personalAgent || personalOn) && (!ownerAlone || agent_creator === user.id) && canUserInvokeAgent({
        policy: policies[index]!, ownerUserId: agent_creator ?? '', actorUserId: user.id, actorTeamIds,
      });
      const m = {
        ...member,
        // How an agent is woken is part of its setup (lib/agent-diagnostics.ts agentForGuest). Whether it is there now is not.
        ...(viewer.guest && agent_creator !== user.id && { agent_wake_mode: undefined }),
        email: emailFor(viewer, member.id, member.email),
        is_defty: member.email === DEFTY_EMAIL,
        ...(agentHandleAliases.length > 0 ? { agent_handle_aliases: agentHandleAliases } : {}),
        ...(isEmployeeAgent ? {
          agent_can_invoke: canInvoke,
          ...(ownerLeft && { owner_left: ownerLeft.has(agent_employee_id ?? '') }),
          owner_name: peopleNames.get(agent_creator ?? '') ?? null,
        } : {}),
        ...(isEmployeeAgent && !canInvoke ? { agent_ask_for_access: (ownerAlone && agent_creator ? answersOnly : askForAccess)(peopleNames.get(agent_creator ?? '')) } : {}),
        ...(agentChannelConnected !== undefined ? { agent_channel_connected: agentChannelConnected } : {}),
      };
      if (m.status_expires_at && new Date(m.status_expires_at) < now) {
        expiredStatusUserIds.push(m.id);
        return { ...m, status_emoji: null, status_text: null, status_expires_at: null };
      }
      return m;
    });
    if (expiredStatusUserIds.length > 0) {
      // Auto-clear expired statuses in one batched fire-and-forget DB update
      db.update(users).set({ status_emoji: null, status_text: null, status_expires_at: null })
        .where(inArray(users.id, expiredStatusUserIds)).catch(() => {});
    }

    return c.json(result);
  } catch (err) {
    console.error('Failed to fetch members:');
    return c.json({ error: 'Failed to fetch members', code: 'INTERNAL_ERROR' }, 500);
  }
});

// GET /api/members/:id — get single member profile
// GET /api/members/directory - people directory with lifecycle + work stats.
memberRoutes.get('/directory', async (c) => {
  try {
    const user = c.get('user');
    const verifiedRole = hasVerifiedPeopleRole(user) ? user.role : undefined;
    const [currentMembership, viewer] = verifiedRole
      ? [{ role: verifiedRole }, peopleViewerFromUser({ id: user.id, org_id: user.org_id, role: verifiedRole })]
      : await Promise.all([
          getCurrentMembership(user.org_id, user.id),
          peopleViewer(user.org_id, user.id),
        ]);
    const isAdmin = currentMembership?.role === 'owner' || currentMembership?.role === 'admin';

    const rows = await db.select({
      membership_id: orgMembers.id,
      member_id: users.id,
      name: users.name,
      email: users.email,
      kind: users.kind,
      avatar_url: avatarColumn(c),
      title: users.title,
      profile_summary: users.profile_summary,
      expertise_tags: users.expertise_tags,
      timezone: users.timezone,
      status_emoji: users.status_emoji,
      status_text: users.status_text,
      status_expires_at: users.status_expires_at,
      last_seen_at: users.last_seen_at,
      email_verified: users.email_verified,
      password_hash: users.password_hash,
      role: orgMembers.role,
      is_active: orgMembers.is_active,
      joined_at: orgMembers.joined_at,
      agent_employee_id: agentEmployees.id,
      agent_name: agentEmployees.name,
      agent_role: agentEmployees.role,
      trust_level: agentEmployees.trust_level,
      runtime_kind: agentEmployees.runtime_kind,
      certification_status: agentEmployees.certification_status,
      agent_is_active: agentEmployees.is_active,
      unhealthy: agentEmployees.unhealthy,
      last_mcp_call_at: agentEmployees.last_mcp_call_at,
      last_heartbeat_at: agentEmployees.last_heartbeat_at,
    })
      .from(orgMembers)
      .innerJoin(users, eq(orgMembers.user_id, users.id))
      .leftJoin(agentEmployees, and(
        eq(agentEmployees.user_id, users.id),
        eq(agentEmployees.org_id, orgMembers.org_id),
        eq(agentEmployees.is_deleted, false),
      ))
      .where(and(
        eq(orgMembers.org_id, user.org_id),
        isAdmin ? sql`true` : eq(orgMembers.is_active, true),
        visibleLiveMemberForOrg(orgMembers.org_id),
        personVisibleSql(viewer, users.id),
      ))
      .orderBy(desc(orgMembers.is_active), users.name);

    const userIds = rows.map((row) => row.member_id);
    const [stats, inviteRows] = await Promise.all([
      loadPeopleStats(user.org_id, userIds, user.id),
      isAdmin ? listOrgInvites(user.org_id) : Promise.resolve([]),
    ]);

    // By the account too: another one may have the address in other capital letters.
    const invited = (email: string, userId: string | null) => `${email.toLowerCase()} ${userId ?? ''}`;
    const activePendingInvites = new Map<string, (typeof inviteRows)[number]>();
    for (const invite of inviteRows) {
      if (invite.status === 'pending' && invite.email) {
        activePendingInvites.set(invited(invite.email, invite.user_id), invite);
      }
    }

    const now = new Date();
    const members = rows.map((row) => {
      const invite = row.email ? activePendingInvites.get(invited(row.email, row.member_id)) ?? activePendingInvites.get(invited(row.email, null)) : undefined;
      const statusExpired = row.status_expires_at && new Date(row.status_expires_at) < now;
      const taskStats = stats.tasks.get(row.member_id) ?? { open: 0, total: 0 };
      const lifecycle_status = row.is_active
        ? (row.kind === 'agent' ? 'active' : (invite || !row.password_hash ? 'pending' : 'active'))
        : 'inactive';

      return {
        id: row.member_id,
        membership_id: row.membership_id,
        name: row.name,
        email: emailFor(viewer, row.member_id, row.email),
        kind: row.kind,
        avatar_url: row.avatar_url,
        title: row.title,
        profile_summary: row.profile_summary,
        expertise_tags: row.expertise_tags ?? [],
        timezone: row.timezone,
        status_emoji: statusExpired ? null : row.status_emoji,
        status_text: statusExpired ? null : row.status_text,
        status_expires_at: statusExpired ? null : compactDate(row.status_expires_at),
        last_seen_at: compactDate(row.last_seen_at),
        email_verified: row.email_verified,
        role: row.role,
        is_active: row.is_active,
        joined_at: compactDate(row.joined_at),
        lifecycle_status,
        pending_invite_id: invite?.id ?? null,
        pending_invite_expires_at: invite?.expires_at ?? null,
        stats: {
          spaces: stats.spaces.get(row.member_id) ?? 0,
          assigned_tasks_open: taskStats.open,
          assigned_tasks_total: taskStats.total,
          led_projects: stats.projects.get(row.member_id) ?? 0,
          wiki_pages: stats.wiki.get(row.member_id) ?? 0,
          // Not for a guest: they rise when the person connects something, for whichever customer.
          ...(viewer.guest && row.member_id !== user.id ? {} : {
            active_mcp_tokens: stats.mcp.get(row.member_id) ?? 0,
            active_api_keys: stats.api.get(row.member_id) ?? 0,
            active_oauth_grants: stats.oauth.get(row.member_id) ?? 0,
          }),
        },
        agent: row.agent_employee_id ? agentBesidePeople({
          id: row.agent_employee_id,
          name: row.agent_name,
          role: row.agent_role,
          trust_level: row.trust_level,
          runtime_kind: row.runtime_kind,
          certification_status: row.certification_status,
          is_active: row.agent_is_active,
          unhealthy: row.unhealthy,
          last_mcp_call_at: compactDate(row.last_mcp_call_at),
          last_heartbeat_at: compactDate(row.last_heartbeat_at),
        }, viewer) : null,
      };
    });

    return c.json({
      members,
      invites: inviteRows,
      summary: {
        active: members.filter((m) => m.lifecycle_status === 'active').length,
        pending: members.filter((m) => m.lifecycle_status === 'pending').length,
        inactive: members.filter((m) => m.lifecycle_status === 'inactive').length,
        agents: members.filter((m) => m.kind === 'agent').length,
      },
    });
  } catch (err) {
    console.error('Failed to fetch people directory:');
    return c.json({ error: 'Failed to fetch people directory', code: 'INTERNAL_ERROR' }, 500);
  }
});

// GET /api/members/seats — seats in use, the paid limit (hosted cells) and
// whether adding people is frozen and why. Read-only; admins and owners.
memberRoutes.get('/seats', async (c) => {
  try {
    const currentUser = c.get('user');
    let callerRole: string;
    try {
      callerRole = (await requireOrgAdminOrOwner(currentUser.org_id, currentUser.id)).role;
    } catch (err) {
      return adminForbidden(c, err);
    }
    const status = await getSeatStatus(currentUser.org_id);
    // Buying seats does not unfreeze growth, so a frozen cell shows no link.
    return c.json({ ...status, buy_seats_url: status.growth_frozen ? null : buySeatsUrlFor(callerRole) });
  } catch (err) {
    console.error('Failed to read seat status:');
    return c.json({ error: 'Failed to read seat status', code: 'INTERNAL_ERROR' }, 500);
  }
});

// GET /api/members/invites - admin invite ledger.
memberRoutes.get('/invites', async (c) => {
  try {
    const user = c.get('user');
    try {
      await requireOrgAdminOrOwner(user.org_id, user.id);
    } catch (err) {
      return adminForbidden(c, err);
    }

    return c.json({ invites: await listOrgInvites(user.org_id) });
  } catch (err) {
    console.error('Failed to fetch invites:');
    return c.json({ error: 'Failed to fetch invites', code: 'INTERNAL_ERROR' }, 500);
  }
});

// GET /api/members/invites/email-status - what became of the emails of the
// pending invites, by invite id. Empty on a self-hosted Deft.
memberRoutes.get('/invites/email-status', async (c) => {
  try {
    const user = c.get('user');
    try {
      await requireOrgAdminOrOwner(user.org_id, user.id);
    } catch (err) {
      return adminForbidden(c, err);
    }

    // Open links, also of somebody who is in already: the page says whether the email to them arrived.
    const pending = await db.select({ id: invites.id, token: invites.token }).from(invites).where(and(
      eq(invites.org_id, user.org_id),
      isNull(invites.accepted_at),
      or(isNull(invites.expires_at), gte(invites.expires_at, new Date())),
    ));
    return c.json({ states: await inviteMailStates(pending) });
  } catch (err) {
    console.error('Failed to fetch invite email status:');
    return c.json({ error: 'Failed to fetch invite email status', code: 'INTERNAL_ERROR' }, 500);
  }
});

// GET /api/members/general-guests - guests in the workspace's general room nobody decided on yet.
memberRoutes.get('/general-guests', async (c) => {
  try {
    const user = c.get('user');
    try {
      await requireOrgAdminOrOwner(user.org_id, user.id);
    } catch (err) {
      return adminForbidden(c, err);
    }
    const { guests, ...answer } = await generalGuestsFor(user.org_id, user.id);
    return c.json({ ...answer, guests: guests.map((guest) => ({ ...guest, avatar_url: avatarFor(c, guest.id, guest.avatar_url) })) });
  } catch (err) {
    console.error('Failed to fetch guests in the general room:');
    return c.json({ error: 'Failed to fetch guests', code: 'INTERNAL_ERROR' }, 500);
  }
});

// POST /api/members/general-guests/keep - these guests stay, for the whole workspace.
const keepGuestsSchema = z.object({
  room_id: z.string().min(1).max(200),
  guest_ids: z.array(z.string().min(1).max(200)).min(1).max(10_000),
}).strict();
memberRoutes.post('/general-guests/keep', async (c) => {
  try {
    const user = c.get('user');
    try {
      await requireOrgAdminOrOwner(user.org_id, user.id);
    } catch (err) {
      return adminForbidden(c, err);
    }
    const parsed = keepGuestsSchema.safeParse(await jsonBody(c));
    if (!parsed.success) return c.json({ error: 'Invalid input', code: 'VALIDATION_ERROR' }, 400);
    const kept = await keepGeneralGuests({ orgId: user.org_id, actorId: user.id, roomId: parsed.data.room_id, guestIds: parsed.data.guest_ids });
    if (!kept) return c.json({ error: 'The general room has changed. Reload the page.', code: 'ROOM_CHANGED' }, 409);
    return c.json({ success: true });
  } catch (err) {
    console.error('Failed to keep guests in the general room:');
    return c.json({ error: 'Failed to save your choice', code: 'INTERNAL_ERROR' }, 500);
  }
});

// GET /api/members/leading-guests - guests who lead a project or a team, with what they lead.
memberRoutes.get('/leading-guests', async (c) => {
  try {
    const user = c.get('user');
    try {
      await requireOrgAdminOrOwner(user.org_id, user.id);
    } catch (err) {
      return adminForbidden(c, err);
    }
    const guests = await guestsWhoLead(user.org_id);
    return c.json({ guests: guests.map((guest) => ({ ...guest, avatar_url: avatarFor(c, guest.id, guest.avatar_url) })) });
  } catch (err) {
    console.error('Failed to fetch guests who lead:');
    return c.json({ error: 'Failed to fetch guests', code: 'INTERNAL_ERROR' }, 500);
  }
});

// POST /api/members/:id/end-leads - this guest leads nothing any more. Tasks that name them, and their places in teams, stay.
memberRoutes.post('/:id/end-leads', async (c) => {
  try {
    const user = c.get('user');
    const guestId = c.req.param('id');
    try {
      await requireOrgAdminOrOwner(user.org_id, user.id);
    } catch (err) {
      return adminForbidden(c, err);
    }
    const ended = await againAfterDeadlock(() => db.transaction(async (tx) => {
      const { membership } = await lockMembership(tx, { orgId: user.org_id, targetUserId: guestId });
      if (!membership?.is_active || membership.role !== 'guest') return false;
      await endLeadsInTx(tx, user.org_id, guestId);
      return true;
    }));
    if (!ended) return c.json({ error: 'This person is not a guest any more. Reload the page.', code: 'NOT_A_GUEST' }, 409);
    return c.json({ success: true });
  } catch (err) {
    console.error('Failed to end the leads of a guest:');
    return c.json({ error: 'Failed to end the lead', code: 'INTERNAL_ERROR' }, 500);
  }
});

// GET /api/members/:id/detail - deeper admin/member profile context.
memberRoutes.get('/:id/detail', async (c) => {
  try {
    const user = c.get('user');
    const memberId = c.req.param('id');
    const verifiedRole = hasVerifiedPeopleRole(user) ? user.role : undefined;
    const [currentMembership, viewer] = verifiedRole
      ? [{ role: verifiedRole }, peopleViewerFromUser({ id: user.id, org_id: user.org_id, role: verifiedRole })]
      : await Promise.all([
          getCurrentMembership(user.org_id, user.id),
          peopleViewer(user.org_id, user.id),
        ]);
    const isAdmin = currentMembership?.role === 'owner' || currentMembership?.role === 'admin';

    const [member] = await db.select({
      id: users.id,
      name: users.name,
      email: users.email,
      kind: users.kind,
      avatar_url: avatarColumn(c),
      title: users.title,
      profile_summary: users.profile_summary,
      expertise_tags: users.expertise_tags,
      timezone: users.timezone,
      status_emoji: users.status_emoji,
      status_text: users.status_text,
      status_expires_at: users.status_expires_at,
      last_seen_at: users.last_seen_at,
      email_verified: users.email_verified,
      password_hash: users.password_hash,
      role: orgMembers.role,
      is_active: orgMembers.is_active,
      joined_at: orgMembers.joined_at,
      agent_employee_id: agentEmployees.id,
      agent_name: agentEmployees.name,
      agent_role: agentEmployees.role,
      trust_level: agentEmployees.trust_level,
      runtime_kind: agentEmployees.runtime_kind,
      certification_status: agentEmployees.certification_status,
      agent_is_active: agentEmployees.is_active,
      unhealthy: agentEmployees.unhealthy,
      last_mcp_call_at: agentEmployees.last_mcp_call_at,
      last_heartbeat_at: agentEmployees.last_heartbeat_at,
    })
      .from(orgMembers)
      .innerJoin(users, eq(orgMembers.user_id, users.id))
      .leftJoin(agentEmployees, and(
        eq(agentEmployees.user_id, users.id),
        eq(agentEmployees.org_id, orgMembers.org_id),
        eq(agentEmployees.is_deleted, false),
      ))
      .where(and(
        eq(orgMembers.org_id, user.org_id),
        eq(users.id, memberId),
        isAdmin ? sql`true` : eq(orgMembers.is_active, true),
        visibleLiveMemberForOrg(orgMembers.org_id),
        personVisibleSql(viewer, users.id),
      ))
      .limit(1);

    if (!member) {
      return c.json({ error: 'Member not found', code: 'NOT_FOUND' }, 404);
    }

    const [stats, inviteRows, memberSpaces, openTasks, ledProjects, recentMcpTokens, recentOauthGrants] = await Promise.all([
      loadPeopleStats(user.org_id, [memberId], user.id),
      isAdmin ? listOrgInvites(user.org_id) : Promise.resolve([]),
      db.select({
        id: spaces.id,
        name: spaces.name,
        type: spaces.type,
        is_default: spaces.is_default,
        joined_at: spaceMembers.joined_at,
      })
        .from(spaceMembers)
        .innerJoin(spaces, eq(spaces.id, spaceMembers.space_id))
        .where(and(
          eq(spaces.org_id, user.org_id),
          eq(spaceMembers.user_id, memberId),
          // Use the outer membership key so the helper's spaces subquery stays correlated.
          readableSpaceSql(user.id, spaceMembers.space_id, sql`${user.org_id}`),
        ))
        .orderBy(desc(spaceMembers.joined_at))
        .limit(12),
      db.select({
        id: tasks.id,
        title: tasks.title,
        status: tasks.status,
        priority: tasks.priority,
        due_date: tasks.due_date,
        updated_at: tasks.updated_at,
        project_id: tasks.project_id,
      })
        .from(tasks)
        .where(and(
          eq(tasks.org_id, user.org_id),
          eq(tasks.assignee_id, memberId),
          writableTaskCondition(),
          sql`${tasks.status} NOT IN ('done', 'cancelled')`,
          visibleTaskSql(user.id),
        ))
        .orderBy(desc(tasks.updated_at))
        .limit(8),
      db.select({
        id: projects.id,
        name: projects.name,
        prefix: projects.prefix,
        is_archived: projects.is_archived,
      })
        .from(projects)
        // A guest sees only connected projects (lib/project-visibility.ts).
        .where(and(eq(projects.org_id, user.org_id), eq(projects.lead_id, memberId), eq(projects.is_deleted, false), visibleProjectSql(user.id)))
        .orderBy(desc(projects.updated_at))
        .limit(8),
      isAdmin ? db.select({
        id: mcpTokens.id,
        name: mcpTokens.name,
        token_prefix: mcpTokens.token_prefix,
        scopes: mcpTokens.scopes,
        last_used_at: mcpTokens.last_used_at,
        created_at: mcpTokens.created_at,
      })
        .from(mcpTokens)
        .where(and(eq(mcpTokens.org_id, user.org_id), eq(mcpTokens.user_id, memberId), sql`${mcpTokens.revoked_at} IS NULL`))
        .orderBy(desc(mcpTokens.created_at))
        .limit(5) : Promise.resolve([]),
      isAdmin ? db.select({
        id: oauthGrants.id,
        app_name: oauthGrants.app_name,
        connector_profile: oauthGrants.connector_profile,
        scopes: oauthGrants.scopes,
        created_at: oauthGrants.created_at,
        updated_at: oauthGrants.updated_at,
      })
        .from(oauthGrants)
        .where(and(eq(oauthGrants.org_id, user.org_id), eq(oauthGrants.user_id, memberId), sql`${oauthGrants.revoked_at} IS NULL`))
        .orderBy(desc(oauthGrants.created_at))
        .limit(5) : Promise.resolve([]),
    ]);

    const taskStats = stats.tasks.get(memberId) ?? { open: 0, total: 0 };
    const pendingInvites = inviteRows.filter((invite) => {
      return invite.status === 'pending' && (
        invite.user_id === memberId ||
        (!invite.user_id && member.email && invite.email.toLowerCase() === member.email.toLowerCase())
      );
    });

    return c.json({
      member: {
        id: member.id,
        name: member.name,
        email: emailFor(viewer, member.id, member.email),
        kind: member.kind,
        avatar_url: member.avatar_url,
        title: member.title,
        profile_summary: member.profile_summary,
        expertise_tags: member.expertise_tags ?? [],
        timezone: member.timezone,
        status_emoji: member.status_expires_at && new Date(member.status_expires_at) < new Date() ? null : member.status_emoji,
        status_text: member.status_expires_at && new Date(member.status_expires_at) < new Date() ? null : member.status_text,
        last_seen_at: compactDate(member.last_seen_at),
        email_verified: member.email_verified,
        role: member.role,
        // Is or was owner or admin (a person or an agent): only the owner
        // changes, removes or recovers this membership (lib/membership-guard.ts).
        owner_only: await isProtectedMembership(db, user.org_id, member.id, member.role),
        is_active: member.is_active,
        joined_at: compactDate(member.joined_at),
        lifecycle_status: member.is_active
          ? (member.kind === 'agent' ? 'active' : (pendingInvites.length > 0 || !member.password_hash ? 'pending' : 'active'))
          : 'inactive',
        stats: {
          spaces: stats.spaces.get(memberId) ?? 0,
          assigned_tasks_open: taskStats.open,
          assigned_tasks_total: taskStats.total,
          led_projects: stats.projects.get(memberId) ?? 0,
          wiki_pages: stats.wiki.get(memberId) ?? 0,
          // Not for a guest: they rise when the person connects something, for whichever customer.
          ...(viewer.guest && memberId !== user.id ? {} : {
            active_mcp_tokens: stats.mcp.get(memberId) ?? 0,
            active_api_keys: stats.api.get(memberId) ?? 0,
            active_oauth_grants: stats.oauth.get(memberId) ?? 0,
          }),
        },
        agent: member.agent_employee_id ? agentBesidePeople({
          id: member.agent_employee_id,
          name: member.agent_name,
          role: member.agent_role,
          trust_level: member.trust_level,
          runtime_kind: member.runtime_kind,
          certification_status: member.certification_status,
          is_active: member.agent_is_active,
          unhealthy: member.unhealthy,
          last_mcp_call_at: compactDate(member.last_mcp_call_at),
          last_heartbeat_at: compactDate(member.last_heartbeat_at),
        }, viewer) : null,
      },
      spaces: memberSpaces.map((space) => ({ ...space, joined_at: compactDate(space.joined_at) })),
      open_tasks: openTasks.map((task) => ({
        ...task,
        due_date: compactDate(task.due_date),
        updated_at: compactDate(task.updated_at),
      })),
      led_projects: ledProjects,
      pending_invites: pendingInvites,
      mcp_tokens: recentMcpTokens.map((token) => ({
        ...token,
        last_used_at: compactDate(token.last_used_at),
        created_at: compactDate(token.created_at),
      })),
      oauth_grants: recentOauthGrants.map((grant) => ({
        ...grant,
        created_at: compactDate(grant.created_at),
        updated_at: compactDate(grant.updated_at),
      })),
    });
  } catch (err) {
    console.error('Failed to fetch member detail:');
    return c.json({ error: 'Failed to fetch member detail', code: 'INTERNAL_ERROR' }, 500);
  }
});

memberRoutes.get('/:id/offboarding-preview', async (c) => {
  try {
    const currentUser = c.get('user');
    const memberId = c.req.param('id');

    try {
      await requireOrgAdminOrOwner(currentUser.org_id, currentUser.id);
    } catch (err) {
      return adminForbidden(c, err);
    }

    const [targetMembership] = await db.select({ role: orgMembers.role })
      .from(orgMembers)
      .where(and(
        eq(orgMembers.org_id, currentUser.org_id),
        eq(orgMembers.user_id, memberId),
        eq(orgMembers.is_active, true),
      ))
      .limit(1);

    if (!targetMembership) {
      return c.json({ error: 'Member not found', code: 'NOT_FOUND' }, 404);
    }

    if (targetMembership.role === 'owner') {
      return c.json({ error: 'Cannot remove the org owner', code: 'FORBIDDEN' }, 403);
    }

    return c.json(await buildOffboardingPreview(currentUser.org_id, memberId, currentUser.id));
  } catch (err) {
    console.error('Failed to build offboarding preview:');
    return c.json({ error: 'Failed to build offboarding preview', code: 'INTERNAL_ERROR' }, 500);
  }
});

memberRoutes.get('/:id', async (c) => {
  try {
    const user = c.get('user');
    const memberId = c.req.param('id');
    const verifiedRole = hasVerifiedPeopleRole(user) ? user.role : undefined;
    const viewer = verifiedRole
      ? peopleViewerFromUser({ id: user.id, org_id: user.org_id, role: verifiedRole })
      : await peopleViewer(user.org_id, user.id);

    const [member] = await db.select({
      id: users.id,
      name: users.name,
      email: users.email,
      kind: users.kind,
      avatar_url: avatarColumn(c),
      title: users.title,
      profile_summary: users.profile_summary,
      expertise_tags: users.expertise_tags,
      timezone: users.timezone,
      status_emoji: users.status_emoji,
      status_text: users.status_text,
      status_expires_at: users.status_expires_at,
      last_seen_at: users.last_seen_at,
      role: orgMembers.role,
    })
      .from(orgMembers)
      .innerJoin(users, eq(orgMembers.user_id, users.id))
      .where(and(
        eq(orgMembers.org_id, user.org_id),
        eq(orgMembers.is_active, true),
        eq(users.id, memberId),
        visibleLiveMemberForOrg(orgMembers.org_id),
        personVisibleSql(viewer, users.id),
      ))
      .limit(1);

    if (!member) {
      return c.json({ error: 'Member not found', code: 'NOT_FOUND' }, 404);
    }

    return c.json({ ...withoutEndedStatus(member), email: emailFor(viewer, member.id, member.email) });
  } catch (err) {
    console.error('Failed to fetch member:');
    return c.json({ error: 'Failed to fetch member', code: 'INTERNAL_ERROR' }, 500);
  }
});

// POST /api/members/invite — invite a new member to the org
const inviteSchema = z.object({
  email: z.string().email(),
  role: z.enum(['admin', 'member', 'guest']).default('member'),
});

memberRoutes.post('/invite', async (c) => {
  try {
    const currentUser = c.get('user');

    let callerRole: string;
    try {
      callerRole = (await requireOrgAdminOrOwner(currentUser.org_id, currentUser.id)).role;
    } catch (err) {
      return adminForbidden(c, err);
    }

    const body = await c.req.json();
    const parsed = inviteSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: 'Invalid input', code: 'VALIDATION_ERROR' }, 400);
    }

    const { email, role } = parsed.data;
    // Defty's email is reserved for Defty, in any letter case.
    if (isReservedAccountEmail(email)) {
      return c.json({ error: 'Invalid input', code: 'VALIDATION_ERROR' }, 400);
    }

    // The seat check and the membership write share one transaction (and, on
    // a hosted cell, one seat lock), so two invites cannot both take the last seat.
    const added = await withSeatRetry(() => againAfterDeadlock(() => db.transaction(async (tx) => {
      // The one locked path (lib/membership-guard.ts): account, membership,
      // the owner-only rule (a person who is or was an owner or admin is the
      // owner's; an admin may grant admin to someone never privileged), then
      // the writes, the record of the grant and the link, all under the same
      // locks. Membership row before the seat lock.
      // One invite at a time for an address, whatever its letter case: the
      // unique rule on email would let "Kofi@" and "kofi@" both be created.
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`invite-email:${email.toLowerCase()}`}, 0))`);
      const { account: byEmail, ambiguous } = await findAccountByEmail(tx, email);
      if (ambiguous) return { ambiguousEmail: true as const };
      const locked = byEmail ? await lockMembership(tx, { orgId: currentUser.org_id, targetUserId: byEmail.id }) : null;
      // An agent or system account is never invited: it never takes a password.
      if (locked?.account && !canSignIn(locked.account.kind)) return { notAPerson: true as const };
      if (locked?.membership?.is_active) {
        // Whoever can sign in is in, whatever link of theirs is still open.
        const open = locked.account && !isIn(locked) && await newestOpenInvite(tx, currentUser.org_id, locked.account);
        if (!open || locked.membership.role === 'owner') return { alreadyMember: true as const };
        // Its id only for who may send it again: the same rule as POST /invites/:id/reissue.
        const notTheirs = await authorizeMembershipOperation(tx, {
          orgId: currentUser.org_id, actor: { userId: currentUser.id }, locked, targetUserId: locked.account!.id, resultingRole: locked.membership.role,
        });
        return { alreadyInvited: { role: locked.membership.role, inviteId: notTheirs ? null : open.id } };
      }
      const refusal = await authorizeMembershipOperation(tx, {
        orgId: currentUser.org_id, actor: { userId: currentUser.id }, locked: { protected: locked?.protected ?? false }, targetUserId: byEmail?.id ?? null, resultingRole: role,
      });
      if (refusal) return { guardRefusal: refusal };

      // A guest takes no seat.
      if (role !== 'guest') {
        const seat = await reserveSeat(tx, currentUser.org_id);
        if (!seat.ok) return { seatRefusal: seat };
      }

      let userId = locked?.account?.id ?? null;
      let generation = locked?.account?.password_version ?? 0;
      let notice = null;
      if (locked?.account) {
        await returnToAgentsInTx(tx, currentUser.org_id, locked.account.id);
        // Nothing they scheduled before goes out, and whoever comes back is
        // named again. This also covers older departures.
        await cancelPendingScheduledMessages(tx, { orgId: currentUser.org_id, userId: locked.account.id, wait: true });
        await lockNamedDrivesInTx(tx, currentUser.org_id, locked.account.id);
        await endNamedDocumentAccessInTx(tx, currentUser.org_id, locked.account.id);
        await endLeadsInTx(tx, currentUser.org_id, locked.account.id);
        await endNotificationsHereInTx(tx, currentUser.org_id, locked.account.id);
      }
      if (locked?.account && locked.membership) {
        ({ generation, notice } = await recordMembershipChange(tx, {
          orgId: currentUser.org_id, targetUserId: locked.account.id, locked, change: { isActive: true, role },
        }));
        await tx.update(orgMembers)
          .set({ is_active: true, role })
          .where(eq(orgMembers.id, locked.membership.id));
      }
      if (!userId) {
        // Create the user with no password — they'll set one when accepting.
        const [newUser] = await tx.insert(users).values({
          name: email.split('@')[0]!,
          email,
          password_hash: null,
        }).returning();
        userId = newUser!.id;
        generation = newUser!.password_version;
      }

      // Add to org
      if (!locked?.membership) {
        await tx.insert(orgMembers).values({
          org_id: currentUser.org_id,
          user_id: userId,
          role,
        });
        // A first grant of admin is recorded with the generation its link carries.
        if (role === 'admin') await recordPrivilege(tx, { orgId: currentUser.org_id, userId, generation });
      }

      // The invite link, made under the same locks: it carries the account's
      // generation, so any later role or active-state change makes it stale.
      // The `member.joined` trigger fires on accept, not here. It names the
      // address the account has, which is how a removal finds and ends it.
      const accountEmail = locked?.account?.email ?? email;
      const inviteToken = jwt.sign(
        {
          purpose: 'invite-accept',
          password_version: generation,
          user_id: userId,
          org_id: currentUser.org_id,
          email: accountEmail,
          inviter_id: currentUser.id,
          role,
          nonce: crypto.randomUUID(),
        },
        env.JWT_SECRET,
        { expiresIn: INVITE_TTL },
      );
      const decoded = jwt.decode(inviteToken) as { exp?: number } | null;
      const expiresAtDate = decoded?.exp ? new Date(decoded.exp * 1000) : null;
      await tx.insert(invites).values({
        org_id: currentUser.org_id,
        email: accountEmail,
        token: inviteToken,
        type: 'email',
        invited_by: currentUser.id,
        expires_at: expiresAtDate ?? undefined,
      });
      return { userId, inviteToken, expiresAtDate, notice, signsIn: Boolean(locked?.account?.password_hash) };
    })), (result) => ('seatRefusal' in result && result.seatRefusal ? result.seatRefusal : null));

    if ('notAPerson' in added) {
      return c.json({ error: 'Invalid input', code: 'VALIDATION_ERROR' }, 400);
    }
    if ('alreadyMember' in added) {
      return c.json({ error: 'User is already a member', code: 'ALREADY_MEMBER' }, 409);
    }
    if ('alreadyInvited' in added && added.alreadyInvited) {
      const { role: invitedAs, inviteId } = added.alreadyInvited;
      return c.json({
        error: `Already invited as ${invitedAs === 'admin' ? 'an admin' : `a ${invitedAs}`}, and not here yet.`, code: 'ALREADY_INVITED', invite_id: inviteId,
      }, 409);
    }
    if ('ambiguousEmail' in added) {
      return c.json({ error: 'Two accounts have this email, with different capital letters. Type it exactly as one of them does.', code: 'EMAIL_AMBIGUOUS' }, 409);
    }
    if ('guardRefusal' in added) {
      return c.json({ error: added.guardRefusal, code: 'FORBIDDEN' }, 403);
    }
    if ('seatRefusal' in added && added.seatRefusal) {
      return seatRefused(c, added.seatRefusal, callerRole);
    }
    await finishMembershipNotice(added.notice);
    await joinDefaultSpaces(currentUser.org_id, added.userId);
    // Someone who has a password accepts nothing: their chat with Defty is made now, not in routes/invites.ts.
    if (added.signsIn && !(await afterCommitStep(() => ensureDeftyDm(currentUser.org_id, added.userId)))) {
      console.error('[members] making the chat with Defty after an invitation failed');
    }

    // The invitation stands whatever comes of its email.
    const mail = await sendInviteMail({
      personId: added.userId, to: email, token: added.inviteToken, expiresAt: added.expiresAtDate, linkStands: () => inviteLinkStands(added.inviteToken),
    });
    return c.json(
      {
        success: true,
        message: 'Invitation created',
        user_id: added.userId,
        invite_url: buildInviteUrl(added.inviteToken),
        expires_at: added.expiresAtDate?.toISOString() ?? null,
        ...mail,
      },
      201,
    );
  } catch (err) {
    // Two invites for the same new address at once: the second finds the
    // first's account (unique email) and is told so.
    const code = (err as { code?: string; cause?: { code?: string } })?.code ?? (err as { cause?: { code?: string } })?.cause?.code;
    if (code === '23505') return c.json({ error: 'User is already a member', code: 'ALREADY_MEMBER' }, 409);
    console.error('Failed to invite member:');
    return c.json({ error: 'Failed to invite member', code: 'INTERNAL_ERROR' }, 500);
  }
});

// POST /api/members/:id/recovery-url — admin-only password recovery URL.
// Returns a short-lived password-reset link the admin shares out of band.
// Self-hosted Deft has no email; admin recovery is the supported path.
// POST /api/members/invites/:id/reissue - refresh a pending invite link.
memberRoutes.post('/invites/:id/reissue', async (c) => {
  try {
    const currentUser = c.get('user');
    const inviteId = c.req.param('id');

    try {
      await requireOrgAdminOrOwner(currentUser.org_id, currentUser.id);
    } catch (err) {
      return adminForbidden(c, err);
    }

    const result = await db.transaction(async (tx) => {
      // Find the person, then the one locked path (lib/membership-guard.ts):
      // account, membership, invite; the owner-only rule; then the new link,
      // made from the generation and role read under those locks.
      const [found] = await tx.select().from(invites)
        .where(and(eq(invites.org_id, currentUser.org_id), eq(invites.id, inviteId)))
        .limit(1);
      if (!found) return { failure: 'NOT_FOUND' as const };
      const claims = decodeInviteClaims(found.token);
      let userId = claims?.user_id ?? null;
      const email = found.email ?? claims?.email;
      if (!userId && email) {
        userId = (await findAccountByEmail(tx, email)).account?.id ?? null;
      }
      if (!userId || !email) return { failure: 'INVITE_INVALID' as const };
      const locked = await lockMembership(tx, { orgId: currentUser.org_id, targetUserId: userId });
      const [invite] = await tx.select().from(invites)
        .where(and(eq(invites.org_id, currentUser.org_id), eq(invites.id, inviteId)))
        .for('update');
      if (!invite) return { failure: 'NOT_FOUND' as const };
      if (invite.accepted_at || isIn(locked)) return { failure: 'INVITE_ACCEPTED' as const };
      if (!locked.account || !canSignIn(locked.account.kind) || !locked.membership) return { failure: 'INVITE_INVALID' as const };
      const refusal = await authorizeMembershipOperation(tx, {
        orgId: currentUser.org_id, actor: { userId: currentUser.id }, locked, targetUserId: userId, resultingRole: locked.membership.role,
      });
      if (refusal) return { failure: 'GUARD' as const, error: refusal };

      const inviteToken = jwt.sign({
        purpose: 'invite-accept', password_version: locked.account.password_version, user_id: userId, org_id: currentUser.org_id, email,
        inviter_id: currentUser.id, role: locked.membership.role, nonce: crypto.randomUUID(),
      }, env.JWT_SECRET, { expiresIn: INVITE_TTL });
      const decoded = jwt.decode(inviteToken) as { exp?: number } | null;
      const expiresAtDate = decoded?.exp ? new Date(decoded.exp * 1000) : null;
      await tx.update(invites).set({ token: inviteToken, invited_by: currentUser.id, expires_at: expiresAtDate ?? undefined, updated_at: new Date() })
        .where(eq(invites.id, inviteId));
      return { userId, email, inviteToken, expiresAtDate };
    });
    if ('failure' in result) {
      if (result.failure === 'NOT_FOUND') return c.json({ error: 'Invite not found', code: 'NOT_FOUND' }, 404);
      if (result.failure === 'INVITE_ACCEPTED') return c.json({ error: 'Accepted invites cannot be reissued', code: 'INVITE_ACCEPTED' }, 409);
      if (result.failure === 'GUARD') return c.json({ error: result.error, code: 'FORBIDDEN' }, 403);
      return c.json({ error: 'Invite payload is incomplete', code: 'INVITE_INVALID' }, 409);
    }

    // The old link stopped working, so the new one is emailed too: to the invitation's own address.
    const mail = await sendInviteMail({
      personId: result.userId, to: result.email, token: result.inviteToken, expiresAt: result.expiresAtDate, linkStands: () => inviteLinkStands(result.inviteToken),
    });
    return c.json({
      success: true,
      invite_url: buildInviteUrl(result.inviteToken),
      expires_at: result.expiresAtDate?.toISOString() ?? null,
      ...mail,
    });
  } catch (err) {
    console.error('Failed to reissue invite:');
    return c.json({ error: 'Failed to reissue invite', code: 'INTERNAL_ERROR' }, 500);
  }
});

// DELETE /api/members/invites/:id - revoke a pending invite.
memberRoutes.delete('/invites/:id', async (c) => {
  try {
    const currentUser = c.get('user');
    const inviteId = c.req.param('id');

    try {
      await requireOrgAdminOrOwner(currentUser.org_id, currentUser.id);
    } catch (err) {
      return adminForbidden(c, err);
    }

    const revokedAt = new Date();
    const result = await againAfterDeadlock(() => db.transaction(async (tx) => {
      // Find the person first, then lock account -> invite -> membership ->
      // sessions: the membership guard's order (account, membership, invites).
      const [found] = await tx.select().from(invites)
        .where(and(eq(invites.org_id, currentUser.org_id), eq(invites.id, inviteId)))
        .limit(1);
      if (!found) return { failure: 'NOT_FOUND' as const };
      const claims = decodeInviteClaims(found.token);
      let userId = claims?.user_id ?? null;
      const email = found.email ?? claims?.email;
      if (!userId && email) {
        userId = (await findAccountByEmail(tx, email)).account?.id ?? null;
      }
      // DFX2: the person's room-access lock first (lib/room-access-lock.ts).
      if (userId) await lockRoomAccessChange(tx, currentUser.org_id, userId);
      // The one locked path: account, membership, invite; the owner-only rule.
      const locked = userId ? await lockMembership(tx, { orgId: currentUser.org_id, targetUserId: userId }) : null;
      const [invite] = await tx.select().from(invites)
        .where(and(eq(invites.org_id, currentUser.org_id), eq(invites.id, inviteId)))
        .for('update');
      if (!invite) return { failure: 'NOT_FOUND' as const };
      if (invite.accepted_at) return { failure: 'INVITE_ACCEPTED' as const };
      if (locked?.membership) {
        const refusal = await authorizeMembershipOperation(tx, { orgId: currentUser.org_id, actor: { userId: currentUser.id }, locked, targetUserId: userId });
        if (refusal) return { failure: 'GUARD' as const, error: refusal };
      }
      // A very old invitation has no address, so the list does not say its person is in: it can be taken off.
      if (invite.email && isIn(locked)) return { failure: 'IS_IN' as const };

      const revokedSessionIds: string[] = [];
      const closedActions: string[] = [];
      const documentLosses: PendingAccessLoss[] = [];
      const stoppedWork: DepartureWork[] = [];
      let deactivatedUserId: string | null = null;
      if (userId && locked) {
        const user = locked.account;
        const membership = locked.membership;
        if (user && membership?.is_active && !isIn(locked) && membership.role !== 'owner') {
          const linksThatStay = await stayingLinks(tx, currentUser.org_id, userId);
          await recordMembershipChange(tx, { orgId: currentUser.org_id, targetUserId: userId, locked, change: { isActive: false } });
          await tx.update(orgMembers).set({ is_active: false, updated_at: revokedAt }).where(eq(orgMembers.id, membership.id));
          // Every access ends here, under the same locks: nothing runs later
          // that could reach a membership the owner restored in between.
          revokedSessionIds.push(...await endWorkspaceAccess(tx, currentUser.org_id, userId, revokedAt, linksThatStay, closedActions, documentLosses, stoppedWork));
          deactivatedUserId = userId;
        }
      }
      await tx.delete(invites).where(eq(invites.id, inviteId));
      return { revokedSessionIds, deactivatedUserId, closedActions, documentLosses, stoppedWork };
    }));
    if ('failure' in result) {
      if (result.failure === 'NOT_FOUND') return c.json({ error: 'Invite not found', code: 'NOT_FOUND' }, 404);
      if (result.failure === 'GUARD') return c.json({ error: result.error, code: 'FORBIDDEN' }, 403);
      return c.json({
        error: result.failure === 'IS_IN' ? 'This person is in the workspace already. To take them out, open them in People and remove them.' : 'Accepted invites cannot be revoked here',
        code: 'INVITE_ACCEPTED',
      }, 409);
    }
    if (result.deactivatedUserId) {
      await afterWorkspaceAccessEnded(
        currentUser.org_id, result.deactivatedUserId, result.revokedSessionIds, result.closedActions, result.documentLosses, [], result.stoppedWork,
      );
    } else {
      emitWebSessionRevocations(result.revokedSessionIds);
    }

    return c.json({ success: true });
  } catch (err) {
    console.error('Failed to revoke invite:');
    return c.json({ error: 'Failed to revoke invite', code: 'INTERNAL_ERROR' }, 500);
  }
});

memberRoutes.post('/:id/recovery-url', async (c) => {
  try {
    const currentUser = c.get('user');
    const memberId = c.req.param('id');

    try {
      await requireOrgAdminOrOwner(currentUser.org_id, currentUser.id);
    } catch (err) {
      return adminForbidden(c, err);
    }

    // A recovery link sets a new password, so it follows the owner-only rule:
    // for a person who is or was an owner or admin, only the owner makes one.
    // It is made under the one locked path and carries the generation read
    // there. It never removes two-step verification: a code is still needed.
    const made = await db.transaction(async (tx) => {
      const locked = await lockMembership(tx, { orgId: currentUser.org_id, targetUserId: memberId });
      // An agent or system account never gets one: the answer an unknown member gets.
      if (!locked.account || !canSignIn(locked.account.kind) || !locked.membership?.is_active) return { failure: 'NOT_FOUND' as const };
      const refusal = await authorizeMembershipOperation(tx, { orgId: currentUser.org_id, actor: { userId: currentUser.id }, locked, targetUserId: memberId });
      if (refusal) return { failure: 'GUARD' as const, error: refusal };
      if (awaitsInvitation(locked.account)) return { failure: 'INVITE_NOT_ACCEPTED' as const };
      return {
        token: jwt.sign(
          // issued_by: redemption checks again that someone who is or was an
          // owner or admin is recovered only with the owner's link.
          { id: locked.account.id, email: locked.account.email, org_id: currentUser.org_id, purpose: 'password-reset', password_version: locked.account.password_version, issued_by: currentUser.id },
          env.JWT_SECRET,
          { expiresIn: RECOVERY_TTL },
        ),
      };
    });
    if ('failure' in made) {
      if (made.failure === 'NOT_FOUND') return c.json({ error: 'Member not found', code: 'NOT_FOUND' }, 404);
      if (made.failure === 'INVITE_NOT_ACCEPTED') {
        return c.json({ error: 'This person has not accepted their invitation yet. Make a fresh invite link for them instead.', code: 'INVITE_NOT_ACCEPTED' }, 409);
      }
      return c.json({ error: made.error, code: 'FORBIDDEN' }, 403);
    }
    const resetToken = made.token;

    const decoded = jwt.decode(resetToken) as { exp?: number } | null;
    const expiresAt = decoded?.exp ? new Date(decoded.exp * 1000).toISOString() : null;

    return c.json({
      recovery_url: buildRecoveryUrl(resetToken),
      expires_at: expiresAt,
    });
  } catch (err) {
    console.error('Failed to generate recovery URL:');
    return c.json({ error: 'Failed to generate recovery URL', code: 'INTERNAL_ERROR' }, 500);
  }
});

// PATCH /api/members/:id — update member role
const roleUpdateSchema = z.object({
  role: z.enum(['admin', 'member', 'guest']),
});

memberRoutes.patch('/:id', async (c) => {
  try {
    const currentUser = c.get('user');
    const memberId = c.req.param('id');

    let callerRole: string;
    try {
      callerRole = (await requireOrgAdminOrOwner(currentUser.org_id, currentUser.id)).role;
    } catch (err) {
      return adminForbidden(c, err);
    }

    const body = await c.req.json();
    const parsed = roleUpdateSchema.safeParse(body);

    // Read, seat check and role change share one transaction (and, on a
    // hosted cell, one seat lock): a guest becoming a member takes a seat.
    let closedOnRoleChange: string[] = [];
    let documentLoss: PendingAccessLoss | null = null;
    let stoppedWork: StoppedAgentWork | null = null;
    const changed = await withSeatRetry(() => againAfterDeadlock(() => db.transaction(async (tx) => {
      closedOnRoleChange = [];
      documentLoss = null;
      stoppedWork = null;
      // DFX2: the person's room-access lock first (lib/room-access-lock.ts);
      // a demotion to guest ends their unjoined public rooms.
      await lockRoomAccessChange(tx, currentUser.org_id, memberId);
      // The one locked path (lib/membership-guard.ts): account, membership.
      const locked = await lockMembership(tx, { orgId: currentUser.org_id, targetUserId: memberId });
      // Can't change owner role
      const [targetMembership] = await tx.select({ role: orgMembers.role, id: orgMembers.id, kind: users.kind })
        .from(orgMembers)
        .innerJoin(users, eq(users.id, orgMembers.user_id))
        .where(and(eq(orgMembers.org_id, currentUser.org_id), eq(orgMembers.user_id, memberId), eq(orgMembers.is_active, true)))
        .limit(1)
        .for('update', { of: orgMembers });

      if (!targetMembership) return { failure: 'NOT_FOUND' as const };
      if (targetMembership.role === 'owner') return { failure: 'OWNER' as const };
      if (!parsed.success) return { failure: 'INVALID' as const };
      // Owner-only for a person who is or was an owner or admin; an admin may promote a member or guest.
      // Someone's personal agent is changed by its own owner.
      const refusal = await authorizeMembershipOperation(tx, {
        orgId: currentUser.org_id, actor: { userId: currentUser.id }, locked, targetUserId: memberId, resultingRole: parsed.data.role,
      });
      if (refusal) return { failure: 'ADMIN' as const, error: refusal };

      // Hosted mode: the admin role takes effect only for someone who already
      // has two-step verification on, so no credential they hold (a web
      // session or a connected app's token) ever carries the role without it.
      // The row lock is the one disableTwoStep takes: either this sees
      // two-step still on, or turning it off sees the new role and is refused.
      if (roleMustHaveSecondStep(parsed.data.role)) {
        const [twoStep] = await tx.select({ confirmed_at: userTwoStep.confirmed_at })
          .from(userTwoStep)
          .where(eq(userTwoStep.user_id, memberId))
          .for('share');
        if (!twoStep?.confirmed_at) return { failure: 'TWO_STEP' as const };
      }

      if (targetMembership.role === 'guest' && parsed.data.role !== 'guest' && targetMembership.kind === 'human') {
        const seat = await reserveSeat(tx, currentUser.org_id);
        if (!seat.ok) return { seatRefusal: seat };
      }

      if (targetMembership.role === 'guest' && parsed.data.role !== 'guest') {
        await rememberDepartedOwnerInTx(tx, currentUser.org_id, memberId);
      }
      const { notice } = await recordMembershipChange(tx, {
        orgId: currentUser.org_id, targetUserId: memberId, locked, change: { role: parsed.data.role },
      });
      await tx.update(orgMembers)
        .set({ role: parsed.data.role })
        .where(eq(orgMembers.id, targetMembership.id));
      const becomingGuest = parsed.data.role === 'guest' && targetMembership.role !== 'guest';
      // Projects and teams before agents, as when one of them is archived.
      if (becomingGuest) await endLeadsInTx(tx, currentUser.org_id, memberId);
      const { pausedAccounts, pausedEmployeeIds, stoppedSchedules } = becomingGuest
        ? await endAgentsOfDepartedInTx(tx, currentUser.org_id, memberId, new Date(), true)
        : { pausedAccounts: [], pausedEmployeeIds: [], stoppedSchedules: [] };
      // A guest joins no default room, so the general one goes with the role.
      // What they had through it, or as a lead, ends below with everything else.
      const leftRoomId = becomingGuest ? (await generalRoomOf(tx, currentUser.org_id, memberId))?.id : undefined;
      if (leftRoomId) await takeSeatInTx(tx, { orgId: currentUser.org_id, spaceId: leftRoomId, userId: memberId });
      // As on removal, lock agents before requests, then proposals. A guest
      // loses unjoined public rooms and open drives. An admin made a member
      // loses full access on open drives.
      if (becomingGuest || (parsed.data.role === 'member' && targetMembership.role === 'admin')) {
        stoppedWork = await closeStoppedAgentWorkInTx(tx, { orgId: currentUser.org_id, askerId: memberId });
        closedOnRoleChange = becomingGuest
          ? await closeLostRoomActionsInTx(tx, { orgId: currentUser.org_id, requesterId: memberId })
          : [];
        const change = { orgId: currentUser.org_id, userIds: [memberId, ...pausedAccounts] };
        documentLoss = { change, result: await applyAccessLossInTx(tx, change) };
      }
      if (becomingGuest) {
        await endMemberFileLinksInTx(tx, currentUser.org_id, memberId, 'maker_became_guest');
        await endMemberExportsInTx(tx, currentUser.org_id, memberId, 'became_guest');
      }
      return { previousRole: targetMembership.role, role: parsed.data.role, kind: targetMembership.kind, pausedEmployeeIds, stoppedSchedules, leftRoomId, notice };
    })), (result) => ('seatRefusal' in result && result.seatRefusal ? result.seatRefusal : null));

    if ('failure' in changed) {
      if (changed.failure === 'NOT_FOUND') return c.json({ error: 'Member not found', code: 'NOT_FOUND' }, 404);
      if (changed.failure === 'OWNER') return c.json({ error: 'Cannot change owner role', code: 'FORBIDDEN' }, 403);
      if (changed.failure === 'ADMIN') return c.json({ error: changed.error, code: 'FORBIDDEN' }, 403);
      if (changed.failure === 'TWO_STEP') {
        return c.json({
          error: 'This person must turn on two-step verification (Settings, Profile) before they can be made an admin',
          code: 'TWO_STEP_NOT_ENROLLED',
        }, 409);
      }
      return c.json({ error: 'Invalid input', code: 'VALIDATION_ERROR' }, 400);
    }
    if ('seatRefusal' in changed && changed.seatRefusal) {
      return seatRefused(c, changed.seatRefusal, callerRole);
    }
    await finishMembershipNotice(changed.notice);
    // The downloads they made go from the disk now.
    if (changed.role === 'guest') await kickMemberExports();
    for (const id of changed.pausedEmployeeIds) await refreshDeliveryLines(currentUser.org_id, id);
    await tellSchedulesStopped(changed.stoppedSchedules);
    const leftRoomId = changed.leftRoomId;
    if (leftRoomId && !(await afterCommitStep(() => evictActiveHuddleParticipants({
      orgId: currentUser.org_id, spaceId: leftRoomId, userId: memberId, reason: 'space_membership_revoked',
    })))) console.error('[members] closing the general room after a role change failed');
    if (changed.role !== changed.previousRole) {
      // One that fails holds up none of the notices below.
      const huddlesEnded = await afterCommitStep(() => evictActiveHuddleParticipants({
        orgId: currentUser.org_id,
        userId: memberId,
        reason: 'org_role_changed',
      }));
      if (!huddlesEnded) console.error('[members] ending huddles after a role change failed');
    }
    await finishLostRoomCancellations(currentUser.org_id, closedOnRoleChange);
    const stopped = stoppedWork as StoppedAgentWork | null;
    if (stopped) {
      await finishStoppedAgentWork(stopped);
      await refreshDeliveryLines(currentUser.org_id, { userId: memberId });
    }
    // A lowered role finishes its document access loss; a raised one (guest
    // to member, member to admin) is an access change live editing re-checks.
    const loss = documentLoss as PendingAccessLoss | null;
    if (loss) await finishAccessLoss(loss.change, loss.result);
    else if (changed.role !== changed.previousRole) emitDocumentAccessChanged({ orgId: currentUser.org_id, userIds: [memberId] });
    // Their invite left a guest out of the default spaces; a member belongs in them.
    if (changed.previousRole === 'guest' && changed.role !== 'guest' && changed.kind === 'human') {
      for (const spaceId of await joinDefaultSpaces(currentUser.org_id, memberId)) emitSpaceMemberAdded(currentUser.org_id, memberId, spaceId);
    }

    return c.json({ success: true });
  } catch (err) {
    console.error('Failed to update member role:');
    return c.json({ error: 'Failed to update role', code: 'INTERNAL_ERROR' }, 500);
  }
});

// DELETE /api/members/:id — remove member from org (soft deactivate)
memberRoutes.delete('/:id', async (c) => {
  try {
    const currentUser = c.get('user');
    const memberId = c.req.param('id');
    const rawBody = await c.req.json().catch(() => ({}));
    const parsedBody = offboardingPayloadSchema.safeParse(rawBody);
    if (!parsedBody.success) {
      return c.json({ error: 'Invalid offboarding payload', code: 'VALIDATION_ERROR' }, 400);
    }
    const replacementUserId = parsedBody.data.replacement_user_id?.trim() || null;
    const personalDrive = parsedBody.data.personal_drive;
    if (personalDrive === 'hand_over' && !replacementUserId) {
      return c.json({ error: 'Choose a replacement to hand the personal drive to', code: 'VALIDATION_ERROR' }, 400);
    }

    // Can't remove yourself
    if (memberId === currentUser.id) {
      return c.json({ error: 'Cannot remove yourself', code: 'FORBIDDEN' }, 403);
    }

    if (replacementUserId === memberId) {
      return c.json({ error: 'Replacement cannot be the removed member', code: 'VALIDATION_ERROR' }, 400);
    }

    try {
      await requireOrgAdminOrOwner(currentUser.org_id, currentUser.id);
    } catch (err) {
      return adminForbidden(c, err);
    }

    // Can't remove owner
    const [targetMembership] = await db.select({ role: orgMembers.role })
      .from(orgMembers)
      .where(and(eq(orgMembers.org_id, currentUser.org_id), eq(orgMembers.user_id, memberId), eq(orgMembers.is_active, true)))
      .limit(1);

    if (!targetMembership) {
      return c.json({ error: 'Member not found', code: 'NOT_FOUND' }, 404);
    }

    if (targetMembership.role === 'owner') {
      return c.json({ error: 'Cannot remove the org owner', code: 'FORBIDDEN' }, 403);
    }
    // Only the owner removes an admin, and only its owner someone's personal
    // agent (lib/membership-guard.ts), checked here
    // before any work is reassigned and again, under lock, at the write.
    const notRemovable = await checkMembershipOperation(db, { orgId: currentUser.org_id, targetUserId: memberId, actor: { userId: currentUser.id } });
    if (notRemovable) return c.json({ error: notRemovable, code: 'FORBIDDEN' }, 403);

    const preview = await buildOffboardingPreview(currentUser.org_id, memberId, currentUser.id);
    let reassigned: Reassigned;
    try {
      reassigned = await revokeMemberWorkspaceAccess(
        currentUser.org_id, memberId, { userId: currentUser.id }, replacementUserId, personalDrive !== 'freeze',
      );
    } catch (err) {
      if (err instanceof MemberAlreadyRemovedError) return c.json({ error: 'Member not found', code: 'NOT_FOUND' }, 404);
      if (err instanceof MembershipGuardError) return c.json({ error: err.message, code: 'FORBIDDEN' }, 403);
      if (err instanceof AssigneeRefusedError) return c.json(err.refusal.body, err.refusal.status);
      if (err instanceof ReassignmentError) return c.json({ error: err.message, code: 'VALIDATION_ERROR' }, 400);
      if (err instanceof PrincipalCannotHoldAccessError) {
        return c.json({ error: 'The replacement can’t be given this person’s personal drive; choose someone else', code: err.code }, 400);
      }
      throw err;
    }
    const remaining = await buildOffboardingPreview(currentUser.org_id, memberId, currentUser.id);

    return c.json({
      success: true,
      receipt: {
        revoked_at: new Date().toISOString(),
        revoked: preview.revoke_now,
        reassigned,
        remaining_reassignment: remaining.needs_reassignment,
        remaining_counts: {
          primary_open_tasks: remaining.counts.primary_open_tasks,
          led_projects: remaining.counts.led_projects,
          led_teams: remaining.counts.led_teams,
        },
      },
    });
  } catch (err) {
    console.error('Failed to remove member:');
    return c.json({ error: 'Failed to remove member', code: 'INTERNAL_ERROR' }, 500);
  }
});
