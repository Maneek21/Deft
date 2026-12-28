import { and, arrayOverlaps, eq, inArray, isNotNull, isNull, or } from 'drizzle-orm';
import { invites, mcpTokens, type notifications, oauthAuditEvents, oauthAuthorizationCodes, orgMembers, users } from '@deft/db/schema';
import { orgMemberPrivilegeHistory } from '@deft/db/two-step';
import { personalAccountRefusal } from './agent-management.js';
import type { db } from './db.js';
import { personalTokenRevocation, revokeGrantsInTx } from './oauth-mcp.js';

/**
 * Who may manage whom in a workspace, and the one locked path every such
 * operation takes.
 *
 * THE RULE (owner's decision, 17 Nov), for every membership: a person's or
 * an agent's. Granting admin is open to admins: an admin may invite a
 * brand-new person as admin, promote a member or guest (or a member-level
 * agent), or (re-)invite as admin someone whose membership has never been
 * owner or admin. Everything else about a membership that is or ever was
 * owner or admin, a pending admin invite included, is the owner's alone (or
 * a server operator's, `src/scripts/make-recovery-url.ts`), with no
 * exceptions: demote, remove, deactivate, reactivate, re-invite, reissue or
 * revoke its invite, recovery link. The grant is a one-way door: once a
 * membership is admin, even pending, only the owner touches it.
 *
 * An agent employee's own credentials, state, authority and wake-ups follow
 * the same rule through one choke point, `lib/agent-management.ts`
 * (`manageAgent`), which uses `isProtectedMembership` below. The account
 * behind someone's personal agent is its owner's: whoever may manage a
 * membership under the rule above, the workspace owner included, changes or
 * removes this one only if they own the agent (`personalAccountRefusal`).
 *
 * "Was" comes from `org_member_privilege_history`, written at the first
 * grant (or the first time a role leaves owner or admin) in the same locked
 * transaction, plus the current role (active or not). Memberships demoted
 * before upgrade 0.3.0-preview.149 are not known.
 *
 * ONE LOCKED PATH. Every such operation, inside one transaction:
 *   1. lockMembership: the target's account row, then their membership row
 *      (FOR UPDATE), and whether the membership is protected;
 *   2. authorizeMembershipOperation: the rule above, under that lock;
 *   3. its own reads and writes, using the generation read under the lock;
 *   4. recordMembershipChange for a role or active-state write: moves
 *      `users.password_version` on (the one stamp), records privilege
 *      history, and on removal deletes the person's pending invites.
 * Lock order everywhere: account, membership, invites.
 *
 * LINKS. An invite link or a recovery link carries the generation it was made
 * at and is refused if the generation has moved at all since, whoever made it
 * (routes/invites.ts, lib/web-sessions.ts changeWebPassword). An invite link
 * without a generation (made before this) is refused once the generation has
 * left its starting value 0.
 *
 * Operations, each with a test (apps/api/test/two-step-db.test.ts, including a
 * table over actor role x the target's past and present role x operation):
 *   PATCH  /api/members/:id                  change role
 *   DELETE /api/members/:id                  remove
 *   POST   /api/members/invite               invite, or re-invite / reactivate
 *   POST   /api/members/invites/:id/reissue  reissue an invite
 *   DELETE /api/members/invites/:id          revoke an invite
 *   POST   /api/members/:id/recovery-url     make a recovery link
 *
 * Not on this path, by design: inserts of brand-new membership rows for a
 * member, guest or agent (signup's owner row is the workspace's first), and
 * operator scripts with database access (`src/scripts/seed-pilot-workspace.ts`,
 * `scripts/pilot-workspace-hygiene.ts`).
 */
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Reader = Pick<Tx, 'select'>;

export type MembershipActor = { userId: string } | 'operator';
export type LockedMembership = {
  account: { id: string; password_version: number; email: string | null; password_hash: string | null; email_verified: boolean; kind: string } | null;
  membership: { id: string; role: string; is_active: boolean } | null;
  /** Is or was owner or admin. */
  protected: boolean;
};

export class MembershipGuardError extends Error {
  readonly code = 'FORBIDDEN';
  constructor(message: string) {
    super(message);
    this.name = 'MembershipGuardError';
  }
}

const privilegedRole = (role: string | null | undefined) => role === 'owner' || role === 'admin';

/**
 * Is or was this membership owner or admin, for the rule above? (A person's
 * or an agent's alike.)
 */
async function readProtection(reader: Reader, orgId: string, userId: string, role: string | null | undefined): Promise<boolean> {
  if (privilegedRole(role)) return true;
  const [history] = await reader.select({ org_id: orgMemberPrivilegeHistory.org_id }).from(orgMemberPrivilegeHistory)
    .where(and(eq(orgMemberPrivilegeHistory.org_id, orgId), eq(orgMemberPrivilegeHistory.user_id, userId))).limit(1);
  return Boolean(history);
}

/** Step 1: the target's account row, then their membership row, locked. */
export async function lockMembership(tx: Tx, input: { orgId: string; targetUserId: string }): Promise<LockedMembership> {
  const [account] = await tx.select({
    id: users.id, password_version: users.password_version, email: users.email, password_hash: users.password_hash,
    email_verified: users.email_verified, kind: users.kind,
  }).from(users).where(eq(users.id, input.targetUserId)).for('update');
  const [membership] = await tx.select({ id: orgMembers.id, role: orgMembers.role, is_active: orgMembers.is_active }).from(orgMembers)
    .where(and(eq(orgMembers.org_id, input.orgId), eq(orgMembers.user_id, input.targetUserId))).for('update');
  return {
    account: account ?? null,
    membership: membership ?? null,
    protected: membership ? await readProtection(tx, input.orgId, input.targetUserId, membership.role) : false,
  };
}

/** Is or was this membership owner or admin? (Also used where a link is redeemed.) */
export function isProtectedMembership(reader: Reader, orgId: string, userId: string, role: string | null | undefined) {
  return readProtection(reader, orgId, userId, role);
}

/** Which of these accounts have a membership here that is or was owner or admin. */
export async function protectedMemberIds(reader: Reader, orgId: string, userIds: string[]): Promise<Set<string>> {
  if (userIds.length === 0) return new Set();
  const rows = await reader.select({ id: orgMembers.user_id }).from(orgMembers)
    .leftJoin(orgMemberPrivilegeHistory, and(eq(orgMemberPrivilegeHistory.org_id, orgMembers.org_id), eq(orgMemberPrivilegeHistory.user_id, orgMembers.user_id)))
    .where(and(eq(orgMembers.org_id, orgId), inArray(orgMembers.user_id, userIds),
      or(inArray(orgMembers.role, ['owner', 'admin']), isNotNull(orgMemberPrivilegeHistory.user_id))));
  return new Set(rows.map((row) => row.id));
}

/**
 * Step 2: the rule, under the lock from step 1. `resultingRole` is the role
 * the target would hold after the operation (the invited role, the new role),
 * if any. Returns the refusal, or null.
 */
export async function authorizeMembershipOperation(
  reader: Reader,
  input: {
    orgId: string; actor: MembershipActor; locked: Pick<LockedMembership, 'protected'>; resultingRole?: string | null;
    /** The account the membership is of. Null for an address nobody has an account at. */
    targetUserId: string | null;
  },
): Promise<string | null> {
  if (input.actor === 'operator') return null;
  const [acting] = await reader.select({ role: orgMembers.role }).from(orgMembers)
    .where(and(eq(orgMembers.org_id, input.orgId), eq(orgMembers.user_id, input.actor.userId), eq(orgMembers.is_active, true)))
    .limit(1);
  if (acting?.role !== 'owner') {
    if (acting?.role !== 'admin') return 'Only the owner or an admin can manage members';
    // An admin may grant admin to someone never privileged (resultingRole), but
    // never act on a human membership that is or was owner or admin.
    if (input.locked.protected) return 'Only the owner can manage someone who is or was an owner or admin';
  }
  return input.targetUserId ? personalAccountRefusal(reader, input.orgId, [input.targetUserId], input.actor.userId, 'membership') : null;
}

/**
 * The same decision without locks, for a refusal before other work (the
 * locked check in the write's transaction is the one that counts).
 */
export async function checkMembershipOperation(
  reader: Reader,
  input: { orgId: string; targetUserId: string; actor: MembershipActor; resultingRole?: string | null },
): Promise<string | null> {
  const [membership] = await reader.select({ role: orgMembers.role }).from(orgMembers)
    .where(and(eq(orgMembers.org_id, input.orgId), eq(orgMembers.user_id, input.targetUserId))).limit(1);
  const locked = { protected: membership ? await readProtection(reader, input.orgId, input.targetUserId, membership.role) : false };
  return authorizeMembershipOperation(reader, { ...input, locked });
}

/**
 * The first time a membership is granted owner or admin (or first leaves it),
 * record it with the account's generation at that moment. Later grants keep
 * the first row. Call it inside the locked transaction of the grant.
 */
export async function recordPrivilege(tx: Tx, input: { orgId: string; userId: string; generation: number }) {
  await tx.insert(orgMemberPrivilegeHistory)
    .values({ org_id: input.orgId, user_id: input.userId, first_generation: input.generation })
    .onConflictDoNothing();
}

/**
 * Step 4: a role or active-state write is about to happen (call it in the
 * same transaction, after step 2). Return the generation for invite links
 * and any notice to copy to attention after the transaction commits.
 */
export async function recordMembershipChange(
  tx: Tx,
  input: { orgId: string; targetUserId: string; locked: LockedMembership; change: { role?: string; isActive?: boolean } },
): Promise<{ generation: number; notice: typeof notifications.$inferSelect | null }> {
  const { account, membership } = input.locked;
  if (!account || !membership) return { generation: account?.password_version ?? 0, notice: null };
  const roleChanges = input.change.role !== undefined && input.change.role !== membership.role;
  const activeChanges = input.change.isActive !== undefined && input.change.isActive !== membership.is_active;
  if (!roleChanges && !activeChanges) return { generation: account.password_version, notice: null };
  const next = account.password_version + 1;
  let notice = null;
  await tx.update(users).set({ password_version: next }).where(eq(users.id, input.targetUserId));
  if (roleChanges && membership.role === 'guest') {
    // Workspace write also lets a member decide approvals. Require fresh
    // consent on promotion, including for legacy tokens and unspent codes.
    const approvals = ['approve:actions', 'write:workspace'];
    const now = new Date();
    const tokens = await tx.update(mcpTokens).set({ revoked_at: now, updated_at: now }).where(and(
      eq(mcpTokens.org_id, input.orgId), eq(mcpTokens.user_id, input.targetUserId), eq(mcpTokens.principal_kind, 'human'),
      isNull(mcpTokens.revoked_at), arrayOverlaps(mcpTokens.scopes, approvals),
    )).returning({ id: mcpTokens.id });
    if (tokens.length) {
      await tx.insert(oauthAuditEvents).values(tokens.map(token =>
        personalTokenRevocation(input.orgId, input.targetUserId, token.id, 'role_changed')));
    }
    await tx.update(oauthAuthorizationCodes).set({ used_at: now }).where(and(
      eq(oauthAuthorizationCodes.org_id, input.orgId), eq(oauthAuthorizationCodes.user_id, input.targetUserId),
      isNull(oauthAuthorizationCodes.used_at), arrayOverlaps(oauthAuthorizationCodes.scopes, approvals),
    ));
    const revokedGrants = await revokeGrantsInTx(tx, input.orgId, input.targetUserId,
      { scopes: approvals, reason: 'role_changed' }, now);
    if (tokens.length || revokedGrants) {
      const { createNotificationIfAllowed } = await import('./notification-policy.js');
      notice = await createNotificationIfAllowed({
        org_id: input.orgId, user_id: input.targetUserId, type: 'system',
        title: 'Reconnect your AI apps',
        body: 'Your role changed, so we disconnected AI apps with workspace editing or approval access. Connect again from Settings > Personal AI connections to use your new permissions.',
        link: '/settings/mcp-access',
        metadata: { kind: 'mcp_connections_revoked', reason: 'role_changed' },
      }, { bypassUserPreferences: true }, tx);
    }
  }
  if (privilegedRole(membership.role) || privilegedRole(input.change.role)) {
    await recordPrivilege(tx, { orgId: input.orgId, userId: input.targetUserId, generation: next });
  }
  if (input.change.isActive === false && membership.is_active && account.email) {
    // Removal kills the person's pending invites (by the address they were sent to).
    await tx.delete(invites).where(and(eq(invites.org_id, input.orgId), eq(invites.email, account.email), isNull(invites.accepted_at)));
  }
  return { generation: next, notice };
}

/**
 * At redemption: does whoever made this invite or recovery link still count?
 * For someone who is or was an owner or admin, only a link the current owner
 * made works; for anyone else, the maker must still be an active owner or
 * admin (a removed admin's links die with their role). A link with no
 * recorded maker counts for no one. (A recovery link from the server
 * operator script is accepted by the caller before this is asked.)
 */
export async function linkMakerStillCounts(
  reader: Reader,
  input: {
    orgId: string; targetUserId: string; makerUserId: string | null | undefined; targetProtected: boolean;
    /** For an invite link: the role and generation it was made for, to recognise the first-grant link. */
    firstGrant?: { role: string | null | undefined; generation: number | undefined; currentGeneration: number };
  },
): Promise<boolean> {
  if (!input.makerUserId) return false;
  const [maker] = await reader.select({ role: orgMembers.role }).from(orgMembers)
    .where(and(eq(orgMembers.org_id, input.orgId), eq(orgMembers.user_id, input.makerUserId), eq(orgMembers.is_active, true)))
    .limit(1);
  const makerIsOwner = maker?.role === 'owner';
  const makerIsAdmin = makerIsOwner || maker?.role === 'admin';
  if (!input.targetProtected) return makerIsAdmin;
  if (makerIsOwner) return true;
  // The first-grant link: an admin invited someone never privileged as admin.
  // Recognised only from stored data: the link was made for the admin role at
  // exactly the generation recorded at the first grant, and the generation has
  // not moved since. A link without a generation (made before this release)
  // is never one.
  const grant = input.firstGrant;
  if (!makerIsAdmin || !grant || grant.role !== 'admin' || grant.generation === undefined) return false;
  if (grant.generation !== grant.currentGeneration) return false;
  const [history] = await reader.select({ first_generation: orgMemberPrivilegeHistory.first_generation }).from(orgMemberPrivilegeHistory)
    .where(and(eq(orgMemberPrivilegeHistory.org_id, input.orgId), eq(orgMemberPrivilegeHistory.user_id, input.targetUserId))).limit(1);
  return history?.first_generation === grant.generation;
}
