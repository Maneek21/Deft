import { logNumber } from '../lib/log-metadata.js';
import { Hono } from 'hono';
import { bodyLimit } from '../lib/request-body.js';
import type { Context } from 'hono';
import { z } from 'zod';
import { hashPassword, PASSWORDS_BUSY, PasswordsBusyError } from '../lib/password-hashing.js';
import jwt from 'jsonwebtoken';
import { eq, and } from 'drizzle-orm';
import { db } from '../lib/db.js';
import { users, orgs, orgMembers, invites } from '@deft/db/schema';
import { env } from '../lib/env.js';
import { ensureDeftyMembership, ensureDeftyDm } from '../lib/ensure-defty-membership.js';
import { WebCredentialsChangedError } from '../lib/web-sessions.js';
import { issueSession, issuedSessionBody } from '../lib/session-issuance.js';
import { isProtectedMembership, linkMakerStillCounts } from '../lib/membership-guard.js';
import { canSignIn } from '../lib/account-sign-in.js';
import { closeOpenInvites } from '../lib/open-invites.js';
import { sendInstallPing } from '../lib/telemetry/install-ping.js';
import { startNewAccountLook } from '../lib/user-appearance.js';
import { workspaceLogoResponse } from '../lib/workspace-identity.js';

export const inviteRoutes = new Hono();
inviteRoutes.use('*', bodyLimit({
  maxSize: 64 * 1024,
  onError: (c) => c.json({ error: 'Request body is too large', code: 'VALIDATION_ERROR' }, 413),
}));

type InvitePayload = {
  user_id: string;
  org_id: string;
  email: string;
  inviter_id: string;
  role: 'admin' | 'member' | 'guest';
  purpose: 'invite-accept';
  /** The account's password generation when the link was made; absent on links made before it existed. */
  password_version?: number;
  iat?: number;
  exp?: number;
};

// Invite tokens are signed with HS256 in routes/members.ts; never accept any
// other algorithm when verifying them.
function verifyInviteToken(token: string): InvitePayload {
  return jwt.verify(token, env.JWT_SECRET, { algorithms: ['HS256'] }) as InvitePayload;
}

const previewSchema = z.object({ token: z.string().min(1).max(8192) });

// POST /api/invites/preview — public preview of an invite, token in the body.
// Used by the accept page to render "Sara invited you to Acme". The token
// travels in the body so it never appears in a request log.
inviteRoutes.post('/preview', async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const parsed = previewSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: 'Invalid input', code: 'VALIDATION_ERROR' }, 400);
  }
  return previewInvite(c, parsed.data.token);
});

// GET /api/invites/preview/:token — legacy preview. No current page calls it:
// both the new `/invite#token=` page and the old `/invite/<token>` page use
// POST /preview. It serves only browser bundles cached from before that
// change, and should be removed after the next deploy. The request logger
// redacts this path.
inviteRoutes.get('/preview/:token', async (c) => previewInvite(c, c.req.param('token')));

// POST /api/invites/logo — the logo of the workspace an open invitation is
// for, token in the body as for the preview. The invitation is the only thing
// that names a workspace here, so nobody can ask for another one's.
inviteRoutes.post('/logo', async (c) => {
  const parsed = previewSchema.safeParse(await c.req.json().catch(() => ({})));
  if (!parsed.success) {
    return c.json({ error: 'Invalid input', code: 'VALIDATION_ERROR' }, 400);
  }
  const found = await readInvite(parsed.data.token);
  if ('failure' in found) return c.json(found.failure, 400);
  const response = found.accepted ? null : await workspaceLogoResponse(found.payload.org_id);
  return response ?? c.json({ error: 'Logo not found', code: 'NOT_FOUND' }, 404);
});

const INVITE_FAILURES = {
  expired: { error: 'expired', code: 'INVITE_EXPIRED' },
  invalid: { error: 'invalid', code: 'INVITE_INVALID' },
} as const;

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * Whether an open invitation still counts for the account it is for. Asked
 * when it is shown and again, with `lock`, in the transaction that accepts it.
 */
async function inviteStillCounts(reader: Pick<Tx, 'select'>, payload: InvitePayload, user: { password_version: number }, lock = false): Promise<boolean> {
  const read = reader
    .select({ id: orgMembers.id, role: orgMembers.role })
    .from(orgMembers)
    .where(and(eq(orgMembers.user_id, payload.user_id), eq(orgMembers.org_id, payload.org_id), eq(orgMembers.is_active, true)));
  const [membership] = await (lock ? read.for('share') : read);
  if (!membership) return false;
  // A link is refused if the account's generation has moved at all since
  // it was made, whoever made it (lib/membership-guard.ts moves it on at
  // every role or active-state change). A link made before links carried a
  // generation is refused once the generation has left its starting value 0.
  const madeAt = payload.password_version ?? 0;
  if (madeAt !== user.password_version) return false;
  // And whoever made it must still count (lib/membership-guard.ts): for
  // someone who is or was an owner or admin, the current owner's link, or
  // the first-grant link an admin made when inviting someone never
  // privileged as admin; for anyone else, a link whose maker is still an
  // active owner or admin. A pending admin invite an admin made before this
  // release cannot be shown to be a first grant and stops working: the
  // owner re-sends it.
  const targetProtected = await isProtectedMembership(reader, payload.org_id, payload.user_id, membership.role);
  return linkMakerStillCounts(reader, {
    orgId: payload.org_id, targetUserId: payload.user_id, makerUserId: payload.inviter_id, targetProtected,
    firstGrant: { role: payload.role, generation: payload.password_version, currentGeneration: user.password_version },
  });
}

/** The invitation a link carries, with the account it is for, or why it cannot be shown. */
async function readInvite(token: string) {
  let payload: InvitePayload;
  try {
    payload = verifyInviteToken(token);
  } catch (err) {
    return { failure: INVITE_FAILURES[err instanceof Error && err.name === 'TokenExpiredError' ? 'expired' : 'invalid'] };
  }

  if (payload.purpose !== 'invite-accept') return { failure: INVITE_FAILURES.invalid };

  const [invite] = await db
    .select({
      id: invites.id,
      accepted_at: invites.accepted_at,
      expires_at: invites.expires_at,
    })
    .from(invites)
    .where(and(eq(invites.token, token), eq(invites.org_id, payload.org_id)))
    .limit(1);

  if (!invite) return { failure: INVITE_FAILURES.invalid };
  if (invite.expires_at && invite.expires_at < new Date()) return { failure: INVITE_FAILURES.expired };

  const [user] = await db
    .select({ id: users.id, email: users.email, name: users.name, password_hash: users.password_hash, kind: users.kind, password_version: users.password_version })
    .from(users)
    .where(eq(users.id, payload.user_id))
    .limit(1);

  // An agent or system account is never invited: the answer a link that is no good gets.
  if (!user || !canSignIn(user.kind)) return { failure: INVITE_FAILURES.invalid };

  const accepted = Boolean(invite.accepted_at ?? user.password_hash);
  if (!accepted && !await inviteStillCounts(db, payload, user)) return { failure: INVITE_FAILURES.invalid };
  return { payload, invite, accepted };
}

async function previewInvite(c: Context, token: string) {
  const found = await readInvite(token);
  if ('failure' in found) return c.json(found.failure, 400);
  const { payload, invite, accepted } = found;

  const [org] = await db
    .select({ name: orgs.name, slug: orgs.slug, logo_url: orgs.logo_url })
    .from(orgs)
    .where(eq(orgs.id, payload.org_id))
    .limit(1);

  const [inviter] = await db
    .select({ name: users.name })
    .from(users)
    .where(eq(users.id, payload.inviter_id))
    .limit(1);

  return c.json({
    org_name: org?.name ?? 'this workspace',
    org_slug: org?.slug ?? '',
    // Read with POST /logo while the invitation is open.
    has_logo: !accepted && Boolean(org?.logo_url),
    inviter_name: inviter?.name ?? 'an admin',
    email: payload.email,
    role: payload.role,
    already_accepted: accepted,
    expires_at: invite.expires_at?.toISOString() ?? (payload.exp ? new Date(payload.exp * 1000).toISOString() : null),
  });
}

// POST /api/invites/accept — finalize an invite and log the user in
const acceptSchema = z.object({
  token: z.string().min(1).max(8192),
  name: z.string().min(1).max(120).optional(),
  password: z.string().min(8),
});

inviteRoutes.post('/accept', async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const parsed = acceptSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: 'Invalid input', code: 'VALIDATION_ERROR' }, 400);
  }

  let payload: InvitePayload;
  try {
    payload = verifyInviteToken(parsed.data.token);
  } catch (err) {
    const isExpired = err instanceof Error && err.name === 'TokenExpiredError';
    return c.json({ error: isExpired ? 'expired' : 'invalid', code: isExpired ? 'INVITE_EXPIRED' : 'INVITE_INVALID' }, 400);
  }

  if (payload.purpose !== 'invite-accept') {
    return c.json({ error: 'invalid', code: 'INVITE_INVALID' }, 400);
  }

  let passwordHash: string;
  try {
    passwordHash = await hashPassword(parsed.data.password);
  } catch (error) {
    if (error instanceof PasswordsBusyError) return c.json(PASSWORDS_BUSY, 429);
    throw error;
  }
  const updates: Record<string, unknown> = {
    password_hash: passwordHash,
    email_verified: true,
  };
  if (parsed.data.name) updates.name = parsed.data.name;

  type AcceptanceFailure = 'INVITE_INVALID' | 'INVITE_ALREADY_ACCEPTED' | 'INVITE_EXPIRED' | 'INVITE_REVOKED';
  const accepted = await db.transaction(async (tx) => {
    // The account row first, then the invite: the order the membership guard
    // takes (account, membership, invites), so a removal and an acceptance
    // cannot deadlock. The invite lock lets exactly one concurrent acceptance
    // set the password and mint a session from this token.
    const [user] = await tx.select().from(users).where(eq(users.id, payload.user_id)).for('update');
    const [invite] = await tx
      .select({ id: invites.id, accepted_at: invites.accepted_at, expires_at: invites.expires_at })
      .from(invites)
      .where(and(eq(invites.token, parsed.data.token), eq(invites.org_id, payload.org_id)))
      .for('update');
    if (!invite) return { failure: 'INVITE_INVALID' as AcceptanceFailure };
    if (invite.accepted_at) return { failure: 'INVITE_ALREADY_ACCEPTED' as AcceptanceFailure };
    if (invite.expires_at && invite.expires_at < new Date()) return { failure: 'INVITE_EXPIRED' as AcceptanceFailure };

    // An agent or system account never takes a password (lib/account-sign-in.ts).
    if (!user || !canSignIn(user.kind)) return { failure: 'INVITE_INVALID' as AcceptanceFailure };
    // An invite-created account has no password until its one accepted invite
    // establishes credentials. Never let a stale pending invite replace
    // credentials established by another invite or an admin recovery.
    if (user.password_hash) return { failure: 'INVITE_ALREADY_ACCEPTED' as AcceptanceFailure };
    if (!await inviteStillCounts(tx, payload, user, true)) return { failure: 'INVITE_REVOKED' as AcceptanceFailure };

    await tx.update(users).set({ ...updates, password_version: user.password_version + 1 }).where(eq(users.id, payload.user_id));
    await tx.update(invites)
      .set({ accepted_by: payload.user_id, accepted_at: new Date() })
      .where(and(eq(invites.id, invite.id), eq(invites.org_id, payload.org_id)));
    await closeOpenInvites(tx, payload.org_id, user);
    return { user };
  });

  if ('failure' in accepted) {
    const messages: Record<AcceptanceFailure, string> = {
      INVITE_INVALID: 'invalid',
      INVITE_ALREADY_ACCEPTED: 'already accepted',
      INVITE_EXPIRED: 'expired',
      INVITE_REVOKED: 'invalid',
    };
    const failure = accepted.failure as AcceptanceFailure;
    return c.json({ error: messages[failure], code: failure }, 400);
  }
  const user = accepted.user;
  // The account had no password until now: it is new.
  await startNewAccountLook(user.id);

  // Ensure Defty is in the org and materialize the 1:1 DM so the new
  // member sees it in their sidebar immediately. Both are idempotent;
  // failure must not block sign-in.
  try {
    await ensureDeftyMembership(payload.org_id);
  } catch (err) {
    console.error('[ensureDeftyMembership] failed for org');
  }
  try {
    await ensureDeftyDm(payload.org_id, payload.user_id);
  } catch (err) {
    console.error('[ensureDeftyDm] failed for org', 'user');
  }

  // Self-hosted: the anonymous install ping says a person joined (no name,
  // address or count). Not awaited (lib/telemetry/install-ping.ts).
  void sendInstallPing('person_added');

  // Fire member.joined trigger now that the user has actually joined.
  // Fire-and-forget — a failing subscriber must not block sign-in.
  (async () => {
    try {
      const { emitMemberJoinedTrigger } = await import('../lib/member-joined-trigger.js');
      const count = await emitMemberJoinedTrigger({
        org_id: payload.org_id,
        new_user_id: payload.user_id,
        inviter_user_id: payload.inviter_id,
        role: payload.role,
      });
      if (count > 0) {
        console.log(`[invites] Fired member.joined trigger to ${logNumber(count)} employee(s)`);
      }
    } catch (err) {
      console.warn('[invites] member.joined trigger failed:');
    }
  })();

  // Same policy as login: in hosted mode a new admin gets an enrol-only token.
  let issued;
  try {
    issued = await issueSession({ via: 'invite', identity: { id: user.id, email: user.email!, org_id: payload.org_id }, expectedPasswordHash: passwordHash });
  } catch (error) {
    if (error instanceof WebCredentialsChangedError) {
      return c.json({ error: 'Credentials changed; sign in again', code: 'CREDENTIALS_CHANGED' }, 409);
    }
    throw error;
  }

  return c.json({
    user: { id: user.id, name: parsed.data.name ?? user.name, email: user.email },
    org_id: payload.org_id,
    ...issuedSessionBody(issued),
  });
});
