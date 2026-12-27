import { createHash, createHmac, createSecretKey, randomUUID, type KeyObject } from 'node:crypto';
import { EventEmitter } from 'node:events';
import jwt from 'jsonwebtoken';
import { z } from 'zod';
import { and, eq, inArray, isNull, sql, type Placeholder } from 'drizzle-orm';
import { webSessions, users, revokedTokens, orgMembers, webPushSubscriptions } from '@deft/db/schema';
import { userTwoStep } from '@deft/db/two-step';
import { webSessionRenewals } from '@deft/db/web-session-renewals';
import { db } from './db.js';
import { env } from './env.js';
import { isHostedMode } from './hosted-mode.js';
import { activeOrgMembershipWhere, OrgMembershipError } from './org-membership.js';
import {
  hostedSecondStepRoles, roleMustHaveSecondStep, SecondStepRequiredError, secondStepPolicy,
  secondStepPolicyForEnrolment, sessionMeetsSecondStep,
} from './two-step-policy.js';
import { isProtectedMembership, linkMakerStillCounts } from './membership-guard.js';
import { awaitsInvitation, canSignIn } from './account-sign-in.js';
import { closeOpenInvites } from './open-invites.js';

const claimsSchema = z.object({
  id: z.string().min(1).max(256), email: z.string(), org_id: z.string().min(1).max(256),
  sid: z.string().uuid(), jti: z.string().uuid(),
  purpose: z.enum(['web-access', 'web-refresh']), exp: z.number(),
});
type Identity = { id: string; email: string; org_id: string };
const hash = (token: string) => createHash('sha256').update(token).digest('hex');
export const webSessionEvents = new EventEmitter();
export class WebCredentialsChangedError extends Error {}
/** The session itself is refused: its token is not valid, or it is over. Anything else that fails says nothing about it. */
export class WebSessionRefusedError extends Error {}

export function emitWebSessionRevocations(sessionIds: readonly string[]) {
  for (const sessionId of sessionIds) webSessionEvents.emit('revoked', sessionId);
}

/** One key object for each secret: making it costs more than checking a signature. */
const secretKeys = new Map<string, KeyObject>();
function keyOf(secret: string): KeyObject | string {
  // An empty secret stays what it is: jsonwebtoken refuses it.
  if (!secret) return secret;
  let key = secretKeys.get(secret);
  if (!key) {
    if (secretKeys.size >= 4) secretKeys.clear();
    key = createSecretKey(Buffer.from(secret));
    secretKeys.set(secret, key);
  }
  return key;
}

function claims(token: string, purpose: 'web-access' | 'web-refresh') {
  const value = claimsSchema.parse(jwt.verify(token, keyOf(purpose === 'web-access' ? env.JWT_SECRET : env.JWT_REFRESH_SECRET), { algorithms: ['HS256'] }));
  if (value.purpose !== purpose) throw new Error('Invalid token purpose');
  return value;
}

function accessTokenFor(identity: Identity, sid: string, expiresAt: Date) {
  const remaining = Math.floor((expiresAt.getTime() - Date.now()) / 1000);
  if (remaining <= 0) throw new WebSessionRefusedError('Session expired');
  return jwt.sign({ ...identity, sid, jti: randomUUID(), purpose: 'web-access' }, env.JWT_SECRET, { algorithm: 'HS256', expiresIn: Math.min(900, remaining) });
}

/** Carries no issue time, so the same claims always give the same token. */
function refreshTokenFor(identity: Identity, sid: string, jti: string, expiresAt: Date) {
  return jwt.sign({ ...identity, sid, jti, purpose: 'web-refresh', exp: Math.floor(expiresAt.getTime() / 1000) }, env.JWT_REFRESH_SECRET, { algorithm: 'HS256', noTimestamp: true });
}

/** How long the refresh token that was replaced last is still answered. */
const RENEWAL_RETRY_MS = 60_000;

/**
 * The replacement of a refresh token is worked out from that token with the
 * server's secret, so a retry with the token before gets the very same
 * replacement and nothing but the current token's hash and the time it was
 * set (refresh_rotated_at) is stored. Only the token replaced last leads to
 * the current hash, so any older token, or that one after RENEWAL_RETRY_MS,
 * still ends the session.
 */
function replacementFor(token: string, identity: Identity, sid: string, expiresAt: Date) {
  const digest = createHmac('sha256', env.JWT_REFRESH_SECRET).update(`deft-refresh-replacement:${token}`).digest('hex');
  // Part of the digest, in the shape of a random UUID.
  const jti = `${digest.slice(0, 8)}-${digest.slice(8, 12)}-4${digest.slice(13, 16)}-a${digest.slice(17, 20)}-${digest.slice(20, 32)}`;
  return refreshTokenFor(identity, sid, jti, expiresAt);
}

/**
 * The only place a web session is created. It enforces the second-step policy
 * itself, inside the transaction that also checks the password and the
 * membership: a person with two-step verification gets a session only when
 * the caller has just verified a code (`secondStep: 'verified'`, passed only
 * by session-issuance.ts) against the password and authenticator still in
 * force (`verified`), and in hosted mode an owner or admin who has not
 * enrolled gets none. Routes call issueSession() in session-issuance.ts, which
 * turns the refusal into a challenge.
 */
type SecondStepVerified = { secondStep: 'verified'; verified: { passwordVersion: number; confirmedAt: Date } };
export async function createWebSession(identity: Identity, expectedPasswordHash?: string, options: SecondStepVerified | { secondStep?: undefined } = {}) {
  const sid = randomUUID();
  const expiresAt = new Date(Date.now() + 30 * 86400_000);
  const pair = { accessToken: accessTokenFor(identity, sid, expiresAt), refreshToken: refreshTokenFor(identity, sid, randomUUID(), expiresAt) };
  await db.transaction(async (tx) => {
    // Serialize issuance with password reset/change so an old-password login
    // cannot create a family after that change has revoked earlier families.
    const [user] = await tx.select().from(users).where(eq(users.id, identity.id)).for('share');
    // Only a person's account holds a session (lib/account-sign-in.ts).
    if (!user || !canSignIn(user.kind) || (expectedPasswordHash !== undefined && user.password_hash !== expectedPasswordHash)) throw new WebCredentialsChangedError('Credentials changed; sign in again');
    const [membership] = await tx.select({ id: orgMembers.id, role: orgMembers.role }).from(orgMembers).where(and(eq(orgMembers.org_id, identity.org_id), eq(orgMembers.user_id, identity.id), eq(orgMembers.is_active, true))).for('share');
    if (!membership) throw new OrgMembershipError('User is not an active member of this organization');
    const policy = await secondStepPolicy(tx, identity.id, membership.role);
    if (policy.requirement === 'enrolment' || (policy.requirement === 'code' && options.secondStep !== 'verified')) {
      throw new SecondStepRequiredError(policy.requirement, user.password_version);
    }
    // The code was checked in an earlier transaction. A password reset or a
    // new authenticator since then voids it.
    if (options.secondStep === 'verified' && (user.password_version !== options.verified.passwordVersion
      || policy.confirmedAt?.getTime() !== options.verified.confirmedAt.getTime())) {
      throw new WebCredentialsChangedError('Credentials changed; sign in again');
    }
    // clock_timestamp(), not the transaction's start: a session must never
    // look older than an enrolment that committed while this waited for it.
    await tx.insert(webSessions).values({ id: sid, user_id: identity.id, org_id: identity.org_id, refresh_token_hash: hash(pair.refreshToken), expires_at: expiresAt, created_at: sql`clock_timestamp()` });
    await closeOpenInvites(tx, identity.org_id, user);
  });
  return pair;
}

type SessionReader = Pick<typeof db, 'select'>;
/** The session check's statement, for one session's values or for placeholders of the same names. */
function sessionCheck(reader: SessionReader, hosted: boolean, claim: Record<'sid' | 'id' | 'org_id', string | Placeholder>) {
  // Keep the session even when membership has ended, so we can distinguish
  // an unavailable session from an inactive member before checking two-step.
  const query = reader.select({
    revoked_at: webSessions.revoked_at,
    expires_at: webSessions.expires_at,
    created_at: webSessions.created_at,
    role: orgMembers.role,
    confirmed_at: hosted ? userTwoStep.confirmed_at : sql<null>`null`,
  }).from(webSessions)
    .leftJoin(orgMembers, activeOrgMembershipWhere(webSessions.org_id, webSessions.user_id))
    .where(and(eq(webSessions.id, claim.sid), eq(webSessions.user_id, claim.id), eq(webSessions.org_id, claim.org_id)))
    .limit(1);
  return hosted ? query.leftJoin(userTwoStep, and(
    eq(userTwoStep.user_id, webSessions.user_id), inArray(orgMembers.role, [...hostedSecondStepRoles]),
  )) : query;
}
// The text of the statement, hosted or not, is built once; every check still
// asks the database. No name: it is not a prepared statement on the server,
// so a connection pooler may stand in between.
const buildSessionCheck = (hosted: boolean) => sessionCheck(db, hosted, {
  sid: sql.placeholder('sid'), id: sql.placeholder('id'), org_id: sql.placeholder('org_id'),
}).prepare('');
const builtSessionChecks = new Map<boolean, ReturnType<typeof buildSessionCheck>>();
function builtSessionCheck(hosted: boolean) {
  const built = builtSessionChecks.get(hosted) ?? buildSessionCheck(hosted);
  builtSessionChecks.set(hosted, built);
  return built;
}

/** `reader`: the caller's transaction, to ask on its own connection. */
export async function verifyWebAccess(token: string, reader: SessionReader = db) {
  const payload = claims(token, 'web-access');
  const hosted = isHostedMode();
  const [session] = await (reader === db
    ? builtSessionCheck(hosted).execute({ sid: payload.sid, id: payload.id, org_id: payload.org_id })
    : sessionCheck(reader, hosted, payload));
  if (!session || session.revoked_at || session.expires_at.getTime() <= Date.now()) throw new Error('Session unavailable');
  if (!session.role) throw new OrgMembershipError();
  if (roleMustHaveSecondStep(session.role)) {
    const policy = secondStepPolicyForEnrolment(session.role, session.confirmed_at);
    if (!sessionMeetsSecondStep(policy, session.created_at)) throw new SecondStepRequiredError(policy.requirement === 'code' ? 'code' : 'enrolment');
  }
  return { ...payload, role: session.role };
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
/** Whether this session's token was replaced within RENEWAL_RETRY_MS. A time ahead of the clock counts by its distance. */
async function replacedJustNow(tx: Tx, session: { id: string; org_id: string }): Promise<boolean> {
  const [row] = await tx.select({ at: webSessionRenewals.refresh_rotated_at }).from(webSessionRenewals)
    .where(and(eq(webSessionRenewals.id, session.id), eq(webSessionRenewals.org_id, session.org_id))).limit(1);
  return Boolean(row?.at) && Math.abs(Date.now() - row!.at!.getTime()) <= RENEWAL_RETRY_MS;
}

export async function rotateWebSession(token: string) {
  let payload: ReturnType<typeof claims>;
  try { payload = claims(token, 'web-refresh'); } catch { throw new WebSessionRefusedError('Invalid refresh token'); }
  const result = await db.transaction(async (tx) => {
    const [session] = await tx.select().from(webSessions).where(and(eq(webSessions.id, payload.sid), eq(webSessions.user_id, payload.id), eq(webSessions.org_id, payload.org_id))).for('update');
    if (!session || session.revoked_at || session.expires_at.getTime() <= Date.now()) return null;
    const identity = { id: payload.id, email: payload.email, org_id: payload.org_id };
    const replacement = replacementFor(token, identity, session.id, session.expires_at);
    const isCurrent = session.refresh_token_hash === hash(token);
    if (!isCurrent && !(session.refresh_token_hash === hash(replacement) && await replacedJustNow(tx, session))) {
      // Return rather than throw so revocation commits before the denial.
      await tx.update(webSessions).set({ revoked_at: new Date() }).where(and(eq(webSessions.id, session.id), eq(webSessions.org_id, session.org_id)));
      return null;
    }
    // An account that is no longer a person's keeps no session: revoked, not rotated.
    const [account] = await tx.select({ id: users.id, email: users.email, kind: users.kind }).from(users).where(eq(users.id, payload.id)).limit(1);
    if (!account || !canSignIn(account.kind)) {
      await tx.update(webSessions).set({ revoked_at: new Date() }).where(and(eq(webSessions.id, session.id), eq(webSessions.org_id, session.org_id)));
      return null;
    }
    // Keep this check on the connection holding the session lock: readers can
    // occupy every other ordinary-pool slot while waiting for that same row.
    const [membership] = await tx.select({ id: orgMembers.id, role: orgMembers.role }).from(orgMembers).where(and(eq(orgMembers.org_id, payload.org_id), eq(orgMembers.user_id, payload.id), eq(orgMembers.is_active, true))).limit(1);
    if (!membership) throw new OrgMembershipError('User is not an active member of this organization');
    // A refresh never upgrades a session past the second-step policy: a
    // session that no longer satisfies it is revoked, not rotated.
    const policy = await secondStepPolicy(tx, payload.id, membership.role);
    if (!sessionMeetsSecondStep(policy, session.created_at)) {
      await tx.update(webSessions).set({ revoked_at: new Date() }).where(and(eq(webSessions.id, session.id), eq(webSessions.org_id, session.org_id)));
      return { secondStep: policy.requirement === 'code' ? 'code' as const : 'enrolment' as const };
    }
    const pair = { accessToken: accessTokenFor(identity, session.id, session.expires_at), refreshToken: replacement };
    // A retry changes nothing: its minute runs from the replacement itself.
    if (isCurrent) {
      await tx.update(webSessionRenewals).set({ refresh_token_hash: hash(replacement), refresh_rotated_at: new Date() })
        .where(and(eq(webSessionRenewals.id, session.id), eq(webSessionRenewals.org_id, session.org_id)));
      // For someone who came in before signing in did this.
      await closeOpenInvites(tx, session.org_id, account, { skipLocked: true });
    }
    return pair;
  });
  if (!result) {
    webSessionEvents.emit('revoked', payload.sid);
    throw new WebSessionRefusedError('Session revoked or refresh reused');
  }
  if ('secondStep' in result) {
    webSessionEvents.emit('revoked', payload.sid);
    throw new SecondStepRequiredError(result.secondStep);
  }
  return result;
}

/** `endpointHash`: the notification subscription of the browser that logs out. It ends too, if it is this person's. */
export async function revokeWebSession(token: string, endpointHash?: string) {
  const payload = claims(token, 'web-refresh');
  await db.transaction(async (tx) => {
    // The account, the sign-ins, then the subscriptions: the order of everything that ends them together (lib/sign-ins.ts).
    if (endpointHash) await tx.select({ id: users.id }).from(users).where(eq(users.id, payload.id)).for('no key update');
    await tx.update(webSessions).set({ revoked_at: new Date() }).where(and(eq(webSessions.id, payload.sid), eq(webSessions.user_id, payload.id), eq(webSessions.org_id, payload.org_id), isNull(webSessions.revoked_at)));
    if (endpointHash) {
      await tx.delete(webPushSubscriptions).where(and(eq(webPushSubscriptions.endpoint_hash, endpointHash), eq(webPushSubscriptions.user_id, payload.id)));
    }
  });
  webSessionEvents.emit('revoked', payload.sid);
}

/** Who made a recovery link: a member's id, or OPERATOR_RECOVERY_ISSUER for a
 * link made on the server by `make-recovery-url`. Links made before this
 * claim existed carry null. */
type PasswordChangeAuthority = { expectedPasswordHash: string } | { resetToken: string; passwordVersion: number; orgId: string; issuedBy: string | null }
  /** An emailed reset link (lib/password-reset-mail.ts): uses the link up under the account's lock, or throws. */
  | { mailLink: (tx: Tx, account: typeof users.$inferSelect) => Promise<void> };
export const OPERATOR_RECOVERY_ISSUER = 'operator';
export async function changeWebPassword(userId: string, passwordHash: string, authority: PasswordChangeAuthority) {
  const sessions = await db.transaction(async (tx) => {
    const [user] = await tx.select().from(users).where(eq(users.id, userId)).for('update');
    // Only a person's account takes a password (lib/account-sign-in.ts).
    if (!user || !canSignIn(user.kind)) throw new WebCredentialsChangedError('Credentials changed');
    if ('mailLink' in authority) {
      await authority.mailLink(tx, user);
    } else if ('resetToken' in authority) {
      if (user.password_version !== authority.passwordVersion) throw new WebCredentialsChangedError('Reset link superseded');
      if (awaitsInvitation(user)) throw new WebCredentialsChangedError('Invitation not accepted');
      const [membership] = await tx.select({ id: orgMembers.id, role: orgMembers.role }).from(orgMembers).where(and(eq(orgMembers.org_id, authority.orgId), eq(orgMembers.user_id, userId), eq(orgMembers.is_active, true))).for('share');
      if (!membership) throw new OrgMembershipError('Reset membership is no longer active');
      // The maker must still count when the link is used (lib/membership-guard.ts
      // linkMakerStillCounts): the current owner for someone who is or was an
      // owner or admin, an active owner or admin for anyone else. The server
      // operator's link always counts.
      if (authority.issuedBy !== OPERATOR_RECOVERY_ISSUER) {
        const targetProtected = await isProtectedMembership(tx, authority.orgId, userId, membership.role);
        if (!await linkMakerStillCounts(tx, { orgId: authority.orgId, targetUserId: userId, makerUserId: authority.issuedBy, targetProtected })) {
          throw new WebCredentialsChangedError('Reset link is not valid for this account');
        }
      }
      const inserted = await tx.insert(revokedTokens).values({ token_hash: hash(authority.resetToken), user_id: userId }).onConflictDoNothing().returning({ id: revokedTokens.id });
      if (!inserted.length) throw new Error('Reset token already used');
    } else if (user.password_hash !== authority.expectedPasswordHash) {
      throw new WebCredentialsChangedError('Credentials changed');
    }
    await tx.update(users).set({ password_hash: passwordHash, password_version: user.password_version + 1 }).where(eq(users.id, userId));
    const ended = await tx.update(webSessions).set({ revoked_at: new Date() }).where(and(eq(webSessions.user_id, userId), isNull(webSessions.revoked_at))).returning({ id: webSessions.id });
    // Every browser of the person is signed out by this, in every workspace: their notifications end too.
    await tx.delete(webPushSubscriptions).where(eq(webPushSubscriptions.user_id, userId));
    return ended;
  });
  emitWebSessionRevocations(sessions.map(session => session.id));
}

export async function revokeMemberWebSessions(orgId: string, userId: string) {
  const sessions = await db.update(webSessions).set({ revoked_at: new Date() }).where(and(eq(webSessions.org_id, orgId), eq(webSessions.user_id, userId), isNull(webSessions.revoked_at))).returning({ id: webSessions.id });
  emitWebSessionRevocations(sessions.map(session => session.id));
}
