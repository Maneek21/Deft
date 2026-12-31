import { renamePersonalAgents } from '../lib/personal-agents.js';
import { isDatabaseFailure } from '../lib/database-connection-errors.js';
import { comparePassword, hashPassword, passwordLineFull, PASSWORDS_BUSY, PasswordsBusyError } from '../lib/password-hashing.js';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import { KEYWORD_TAG_ERROR, notificationKeywordsSchema } from '../lib/keyword-text.js';
import jwt from 'jsonwebtoken';
import { eq, and } from 'drizzle-orm';
import { createHash } from 'node:crypto';
import { db } from '../lib/db.js';
import { logRouteFailure } from '../lib/log-metadata.js';
import {
  DEFAULT_NOTIFICATION_PREFERENCES,
  users,
  orgs,
  orgMembers,
  spaces,
  spaceMembers,
  onboardingState,
  type UserNotificationPreferences,
} from '@deft/db/schema';
import { appearanceUpdateSchema, loadAppearance, saveAppearance, startNewAccountLook } from '../lib/user-appearance.js';
import { env } from '../lib/env.js';
import { countOrgs, lockFirstWorkspaceCreation, SINGLE_ORG_ERROR } from '../lib/single-org-guard.js';
import { isHostedMode } from '../lib/hosted-mode.js';
import { isSetupTokenValid, SETUP_TOKEN_ERROR, SETUP_TOKEN_MAX_LENGTH, SETUP_UNAVAILABLE_ERROR } from '../lib/setup-token.js';
import { isSetupTokenUsed, markSetupTokenUsed, SetupTokenUseError } from '../lib/setup-token-use.js';
import { ensureDeftyEmployeeRow, ensureDeftyDm } from '../lib/ensure-defty-membership.js';
import { DEFTY_EMAIL } from '../lib/defty-identity.js';
import { canSignIn, findAccountByEmail, isReservedAccountEmail } from '../lib/account-sign-in.js';
import { OrgMembershipError, requireActiveOrgMembership } from '../lib/org-membership.js';
import { revokeWebSession, changeWebPassword, verifyWebAccess, WebCredentialsChangedError, WebSessionRefusedError } from '../lib/web-sessions.js';
import { issueSession, issuedSessionBody } from '../lib/session-issuance.js';
import { SecondStepRequiredError } from '../lib/two-step-policy.js';
import { pausedNotice } from '../lib/paused-start.js';
import { ownMailSettings } from '../lib/account-mail.js';
import { mailTarget } from '../lib/hosted-mail.js';
import { readPasswordResetLink, requestPasswordReset, resetPasswordByLink } from '../lib/password-reset-mail.js';
import { avatarColumn, isOwnAvatarAddress } from '../lib/avatar-address.js';
import { createRateLimitClientKey } from '../lib/invite-client-ip.js';
import { workspaceTimezoneSchema } from '../lib/workspace-identity.js';
import { reschedulePersonZone } from '../lib/event-reminders.js';
import { isInstallPingOn, sendInstallPing } from '../lib/telemetry/install-ping.js';
import { withoutEndedStatus } from '../lib/do-not-disturb.js';

export const authRoutes = new Hono();
authRoutes.use('*', bodyLimit({ maxSize: 64 * 1024, onError: (c) => c.json({ error: 'Request body is too large', code: 'VALIDATION_ERROR' }, 413) }));

const signupSchema = z.object({
  name: z.string().min(1).max(160),
  email: z.string().email().max(320),
  password: z.string().min(8).max(1024),
  org_name: z.string().min(1).max(160),
  // The browser's zone. One that cannot be used is left out: it never stops a sign-up.
  timezone: workspaceTimezoneSchema.optional().catch(undefined),
});

// Hosted mode only: the one-time token from the setup link. Parsed apart from
// signupSchema so a self-hosted signup is validated exactly as before.
const setupTokenSchema = z.object({
  setup_token: z.string().min(1).max(SETUP_TOKEN_MAX_LENGTH),
});

const loginSchema = z.object({
  email: z.string().email().max(320),
  password: z.string().min(1).max(1024),
});

const loginAttempts = new Map<string, { count: number; resetAt: number }>();
export function allowAccountLoginAttempt(email: string): boolean {
  const now = Date.now();
  if (loginAttempts.size > 10_000) {
    for (const [key, attempt] of loginAttempts) {
      if (attempt.resetAt <= now) loginAttempts.delete(key);
    }
  }
  const key = createHash('sha256').update(email.trim().toLowerCase()).digest('hex');
  const current = loginAttempts.get(key);
  if (!current || current.resetAt <= now) {
    if (!current && loginAttempts.size >= 10_000) return false;
    loginAttempts.set(key, { count: 1, resetAt: now + 60_000 });
    return true;
  }
  current.count += 1;
  return current.count <= 10;
}

// GET /api/auth/has-workspace — public pre-check for the signup page
authRoutes.get('/has-workspace', async (c) => {
  const { countOrgs } = await import('../lib/single-org-guard.js');
  // install_ping (present only when true): the setup screen says that this
  // install sends the anonymous install ping (lib/telemetry/install-ping.ts).
  // password_email (present only when true): the Forgot password page can send an email.
  // open_signup (present only when true): anyone can create the first workspace here, without a setup link.
  const hasWorkspace = (await countOrgs()) > 0;
  return c.json({ hasWorkspace, ...(!hasWorkspace && !isHostedMode() ? { open_signup: true } : {}), ...(isInstallPingOn() ? { install_ping: true } : {}), ...(mailTarget() ? { password_email: true } : {}) });
});

// POST /api/auth/signup
authRoutes.post('/signup', async (c) => {
  const body = await c.req.json().catch(() => null);
  const parsed = signupSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: 'Invalid input', code: 'VALIDATION_ERROR' }, 400);
  }

  const { name, email, password, org_name, timezone } = parsed.data;
  // Defty's email is reserved for Defty, in any letter case.
  if (isReservedAccountEmail(email)) {
    return c.json({ error: 'Invalid input', code: 'VALIDATION_ERROR' }, 400);
  }

  // Hosted mode — the first signup makes its caller the owner of a paid
  // workspace, so it must carry the one-time setup token. This fails closed:
  // no configured hash, no token, a wrong token and an expired token all get
  // the same refusal. See apps/api/src/lib/setup-token.ts.
  //
  // The token works once. Its use is recorded as a marker file on the
  // uploads volume, written just before the transaction below commits, so a
  // lost or emptied database cannot be claimed again with the same link.
  // See apps/api/src/lib/setup-token-use.ts.
  let setupTokenHash: string | null = null;
  if (isHostedMode()) {
    const presented = setupTokenSchema.safeParse(body);
    const configuredHash = process.env.DEFT_SETUP_TOKEN_SHA256;
    const valid = isSetupTokenValid(
      presented.success ? presented.data.setup_token : undefined,
      configuredHash,
      process.env.DEFT_SETUP_TOKEN_EXPIRES_AT,
    );
    if (!valid || !configuredHash) {
      console.warn('[signup] refused: hosted mode needs a valid, unexpired setup token');
      return c.json(SETUP_TOKEN_ERROR, 403);
    }
    setupTokenHash = configuredHash;
    let used: boolean;
    try {
      used = await isSetupTokenUsed(setupTokenHash);
    } catch {
      console.error('[signup] refused: could not check whether the setup token was used');
      return c.json(SETUP_UNAVAILABLE_ERROR, 503);
    }
    if (used) {
      console.warn('[signup] refused: the setup token was already used');
      return c.json(SETUP_TOKEN_ERROR, 403);
    }
  }

  // Self-hosted v1 — only the first signup can create a workspace. Once
  // an org exists, new accounts must arrive through an invite flow that
  // joins the existing org. See apps/api/src/lib/single-org-guard.ts.
  // This first look is only a cheap early exit; the decision that counts is
  // made again under the lock below.
  if ((await countOrgs()) > 0) {
    return c.json(SINGLE_ORG_ERROR, 403);
  }

  let passwordHash: string;
  try {
    passwordHash = await hashPassword(password);
  } catch (error) {
    if (error instanceof PasswordsBusyError) return c.json(PASSWORDS_BUSY, 429);
    throw error;
  }

  // One transaction, under the first-workspace lock: confirm no workspace
  // exists, then create the first user, the org and the owner membership.
  // Two signups arriving together cannot both pass the check — the second
  // waits for the lock and then finds the first one's workspace.
  const created = await db.transaction(async (tx) => {
    await lockFirstWorkspaceCreation(tx);

    if ((await countOrgs(tx)) > 0) return 'workspace_exists' as const;

    const existing = await tx.select({ id: users.id }).from(users).where(eq(users.email, email)).limit(1);
    if (existing.length > 0) return 'email_exists' as const;

    // Create user. Self-hosted Deft has no outbound email — the bootstrap user
    // is implicitly verified (they own the instance). Subsequent accounts go
    // through invites, which flip the flag on acceptance.
    const [user] = await tx.insert(users).values({
      name,
      email,
      password_hash: passwordHash,
      email_verified: true,
    }).returning();

    // Create org
    const slug = org_name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
    const [org] = await tx.insert(orgs).values({
      name: org_name,
      slug: `${slug}-${user!.id.slice(0, 8)}`,
      ...(timezone ? { timezone } : {}),
    }).returning();

    // Add user as org owner
    await tx.insert(orgMembers).values({
      org_id: org!.id,
      user_id: user!.id,
      role: 'owner',
    });

    // Create #general space
    const [generalSpace] = await tx.insert(spaces).values({
      org_id: org!.id,
      name: 'general',
      description: 'General discussion',
      type: 'public',
      is_default: true,
      created_by: user!.id,
    }).returning();

    // Add user to #general
    await tx.insert(spaceMembers).values({
      space_id: generalSpace!.id,
      user_id: user!.id,
    });

    // Create onboarding state
    await tx.insert(onboardingState).values({
      user_id: user!.id,
      org_created: true,
    });

    // Last step before the commit: record the setup token as used. If the
    // marker cannot be written this throws, the transaction rolls back and
    // no owner is created.
    if (setupTokenHash) await markSetupTokenUsed(setupTokenHash);

    return { user: user!, org: org! };
  }).catch((error: unknown) => {
    if (error instanceof SetupTokenUseError) return error;
    throw error;
  });

  if (created instanceof SetupTokenUseError) {
    if (created.reason === 'used') {
      console.warn('[signup] refused: the setup token was already used');
      return c.json(SETUP_TOKEN_ERROR, 403);
    }
    console.error('[signup] refused: could not record the setup token as used');
    return c.json(SETUP_UNAVAILABLE_ERROR, 503);
  }
  if (created === 'workspace_exists') {
    return c.json(SINGLE_ORG_ERROR, 403);
  }
  if (created === 'email_exists') {
    return c.json({ error: 'Email already registered', code: 'EMAIL_EXISTS' }, 409);
  }
  const { user, org } = created;
  await startNewAccountLook(user.id);

  // Phase 1 invariant — ensure Defty system user has an org_members row in
  // every org — plus Defty's internal employee row, without which @-mention
  // search does not list Defty. Idempotent; on failure the startup backfill
  // (backfillDeftyEmployeeRows) makes the row on the next start.
  try {
    await ensureDeftyEmployeeRow(org.id);
  } catch (err) {
    console.error('[ensureDeftyEmployeeRow] failed for org');
  }

  // Materialize Defty's 1:1 DM so the user sees it in the sidebar
  // immediately. Failure must not block signup.
  try {
    await ensureDeftyDm(org.id, user.id);
  } catch (err) {
    console.error('[ensureDeftyDm] failed for org', 'user');
  }

  // Self-hosted: the anonymous install ping, once, now that the first owner
  // has set the workspace up (lib/telemetry/install-ping.ts). Not awaited.
  void sendInstallPing('installed', org.id);

  // In hosted mode the first owner gets an enrol-only token here, not a session.
  const issued = await issueSession({ via: 'signup', identity: { id: user.id, email: user.email!, org_id: org.id } });

  return c.json({
    user: { id: user.id, name: user.name, email: user.email },
    org: { id: org.id, name: org.name, slug: org.slug },
    ...issuedSessionBody(issued),
  }, 201);
});

// POST /api/auth/login
authRoutes.post('/login', async (c) => {
  const body = await c.req.json().catch(() => null);
  const parsed = loginSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: 'Invalid input', code: 'VALIDATION_ERROR' }, 400);
  }

  const { email, password } = parsed.data;

  if (!allowAccountLoginAttempt(email)) {
    return c.json({ error: 'Too many login attempts for this account. Try again in a minute.', code: 'RATE_LIMITED' }, 429);
  }

  const { account: user } = await findAccountByEmail(db, email);
  // An agent or system account never signs in: the answer an unknown account gets.
  if (!user || !user.password_hash || !canSignIn(user.kind)) {
    // While the line is full, every address gets the same answer.
    if (passwordLineFull()) return c.json(PASSWORDS_BUSY, 429);
    return c.json({ error: 'Invalid credentials', code: 'INVALID_CREDENTIALS' }, 401);
  }

  let valid: boolean;
  try {
    valid = await comparePassword(password, user.password_hash);
  } catch (error) {
    if (error instanceof PasswordsBusyError) return c.json(PASSWORDS_BUSY, 429);
    throw error;
  }
  if (!valid) {
    return c.json({ error: 'Invalid credentials', code: 'INVALID_CREDENTIALS' }, 401);
  }

  // Private-alpha gate: block sign-in until the account has been verified.
  // Set by the signup handler (first user -> owner) and invite acceptance. An admin can flip it manually via SQL for locked-out users.
  if (!user.email_verified) {
    return c.json({
      error: 'Please verify your email before signing in. Ask an owner or admin in your workspace for a verification link.',
      code: 'EMAIL_NOT_VERIFIED',
    }, 403);
  }

  // Get user's org
  const [membership] = await db
    .select()
    .from(orgMembers)
    .where(and(eq(orgMembers.user_id, user.id), eq(orgMembers.is_active, true)))
    .limit(1);
  if (!membership) {
    return c.json({ error: 'No active organization membership found', code: 'ORG_MEMBERSHIP_INACTIVE' }, 403);
  }

  // A correct password alone gives a session only when the policy asks for
  // nothing more; otherwise the answer carries a challenge and no tokens.
  let issued;
  try {
    issued = await issueSession({ via: 'login', identity: { id: user.id, email: user.email!, org_id: membership.org_id }, expectedPasswordHash: user.password_hash });
  } catch (error) {
    if (error instanceof WebCredentialsChangedError) return c.json({ error: 'Credentials changed. Please sign in again.', code: 'INVALID_CREDENTIALS' }, 401);
    if (error instanceof OrgMembershipError) return c.json({ error: error.message, code: error.code }, 403);
    throw error;
  }

  return c.json({
    user: { id: user.id, name: user.name, email: user.email },
    org_id: membership.org_id,
    ...issuedSessionBody(issued),
  });
});

// POST /api/auth/refresh
authRoutes.post('/refresh', async (c) => {
  const parsed = z.object({ refreshToken: z.string().min(1).max(8192) }).safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: 'Invalid input', code: 'VALIDATION_ERROR' }, 400);

  try {
    const issued = await issueSession({ via: 'refresh', refreshToken: parsed.data.refreshToken });
    return c.json(issuedSessionBody(issued));
  } catch (err) {
    if (err instanceof OrgMembershipError) {
      return c.json({ error: err.message, code: err.code }, err.status as 403);
    }
    // The session was revoked: a refresh never satisfies the second step.
    if (err instanceof SecondStepRequiredError) {
      return c.json({ error: err.message, code: err.code }, 401);
    }
    if (err instanceof WebSessionRefusedError) {
      return c.json({ error: 'Invalid refresh token', code: 'INVALID_TOKEN' }, 401);
    }
    // Anything else says nothing about the session: a browser takes a 401 as its end, and a 503 as "try again".
    if (!isDatabaseFailure(err)) console.error('[auth] a session renewal failed:', logRouteFailure('POST', '/api/auth/refresh', err));
    return c.json({ error: 'Database unavailable', code: 'DATABASE_UNAVAILABLE' }, 503);
  }
});

// POST /api/auth/logout — revoke the entire caller session, including access.
authRoutes.post('/logout', async (c) => {
  const parsed = z.object({
    refreshToken: z.string().min(1).max(8192).optional(),
    // This browser's notification subscription. One that is no hash never stops a log out.
    endpoint_hash: z.string().regex(/^[0-9a-f]{64}$/).optional().catch(undefined),
  }).safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: 'Invalid input', code: 'VALIDATION_ERROR' }, 400);
  try {
    const token = parsed.data.refreshToken;
    if (!token) return c.json({ ok: true }); // idempotent: nothing to revoke
    await revokeWebSession(token, parsed.data.endpoint_hash);
    return c.json({ ok: true });
  } catch (err) {
    if (isDatabaseFailure(err)) return c.json({ error: 'Database unavailable', code: 'DATABASE_UNAVAILABLE' }, 503);
    return c.json({ error: 'Invalid token', code: 'INVALID_TOKEN' }, 401);
  }
});

// GET /api/auth/me
authRoutes.get('/me', async (c) => {
  const authHeader = c.req.header('Authorization');
  if (!authHeader?.startsWith('Bearer ')) {
    return c.json({ error: 'Unauthorized', code: 'NO_TOKEN' }, 401);
  }

  const token = authHeader.slice(7);
  try {
    const payload = await verifyWebAccess(token);

    const [[user], [org], [defty], appearance, mail] = await Promise.all([
      db.select({
        id: users.id,
        name: users.name,
        email: users.email,
        // The short address for a client that asks for it, the stored photo for any other.
        avatar_url: avatarColumn(c, payload.org_id),
        title: users.title,
        profile_summary: users.profile_summary,
        expertise_tags: users.expertise_tags,
        timezone: users.timezone,
        status_emoji: users.status_emoji,
        status_text: users.status_text,
        status_expires_at: users.status_expires_at,
        notification_keywords: users.notification_keywords,
        notification_preferences: users.notification_preferences,
        show_read_receipts: users.show_read_receipts,
      }).from(users).where(eq(users.id, payload.id)).limit(1),
      db.select({
        id: orgs.id,
        name: orgs.name,
        slug: orgs.slug,
        logo_url: orgs.logo_url,
      }).from(orgs).where(eq(orgs.id, payload.org_id)).limit(1),
      // Defty's user id, for every signed-in viewer, guests included (M9 fix round 1, I2): Defty is the
      // workspace's assistant, not a person, so the web names it "Defty" even where the people rule hides
      // it (the M4 ruling). Found by its system email plus agent kind, as document-versions.ts does.
      db.select({ id: users.id }).from(users)
        .where(and(eq(users.email, DEFTY_EMAIL), eq(users.kind, 'agent'))).limit(1),
      // A look that cannot be read is no reason to fail the sign-in check.
      loadAppearance(payload.id).catch((error: unknown) => {
        // Without this line a missing table would look like "nobody chose anything". The database code is on the cause.
        console.error('[auth] the look-up of a saved look failed:', logRouteFailure('GET', '/api/auth/me', error));
        // Left out, not null: null says nothing is saved, and the page would ask about dark by mistake.
        return undefined;
      }),
      // Hosted only: the person's own email settings. Left out when they cannot be read.
      mailTarget() ? ownMailSettings(payload.id).catch(() => undefined) : undefined,
    ]);

    if (!user) {
      return c.json({ error: 'User not found', code: 'NOT_FOUND' }, 404);
    }

    // A paused install tells its signed-in people why, so the app can say so.
    // A payment is the workspace's own matter: a guest reads only that it is paused.
    const notice = pausedNotice();
    const paused = notice?.reason === 'billing' && payload.role === 'guest' ? { reason: 'read_only' as const } : notice;
    return c.json({
      user: { ...withoutEndedStatus(user), role: payload.role, appearance },
      org: org ? { ...org, defty_user_id: defty?.id ?? null } : org,
      ...(paused ? { paused } : {}),
      ...(mail ? { mail } : {}),
    });
  } catch (err) {
    if (isDatabaseFailure(err)) return c.json({ error: 'Database unavailable', code: 'DATABASE_UNAVAILABLE' }, 503);
    if (err instanceof OrgMembershipError) {
      return c.json({ error: err.message, code: err.code }, err.status as 403);
    }
    return c.json({ error: 'Invalid token', code: 'INVALID_TOKEN' }, 401);
  }
});

// PATCH /api/auth/me/appearance — the caller's mode and highlight. It belongs
// to their account, so anyone signed in may save it, guests included.
authRoutes.patch('/me/appearance', async (c) => {
  const authHeader = c.req.header('Authorization');
  if (!authHeader?.startsWith('Bearer ')) {
    return c.json({ error: 'Unauthorized', code: 'NO_TOKEN' }, 401);
  }

  let userId: string;
  try {
    // verifyWebAccess checks the session, the membership and two-step verification.
    userId = (await verifyWebAccess(authHeader.slice(7))).id;
  } catch (err) {
    if (isDatabaseFailure(err)) return c.json({ error: 'Database unavailable', code: 'DATABASE_UNAVAILABLE' }, 503);
    if (err instanceof OrgMembershipError) {
      return c.json({ error: err.message, code: err.code }, err.status as 403);
    }
    return c.json({ error: 'Invalid token', code: 'INVALID_TOKEN' }, 401);
  }

  const parsed = appearanceUpdateSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return c.json({ error: 'Invalid input', code: 'VALIDATION_ERROR' }, 400);
  }

  // Outside the check above: a failed save must not read as a bad session.
  try {
    const saved = await saveAppearance(userId, parsed.data);
    if (saved) return c.json(saved);
    const current = await loadAppearance(userId) ?? { mode: null, accent: null, rev: 0 };
    return c.json({ error: 'Your look was changed somewhere else', code: 'STALE', appearance: current }, 409);
  } catch (err) {
    if (isDatabaseFailure(err)) return c.json({ error: 'Database unavailable', code: 'DATABASE_UNAVAILABLE' }, 503);
    throw err;
  }
});

const avatarValueSchema = z.string().trim().max(2_100_000).refine((value) => {
  if (value.startsWith('/avatars/')) return true;
  if (/^https:\/\/.+/i.test(value)) return true;
  if (/^data:image\/(png|jpeg|jpg|webp|gif);base64,[a-z0-9+/=]+$/i.test(value)) return true;
  return false;
}, 'Avatar must be a preset, HTTPS image URL, or image upload.');

// PATCH /api/auth/me — update user profile (name, timezone, avatar_url)
const notificationPreferencesSchema = z.object({
  keywords: notificationKeywordsSchema.optional(),
  channels: z.object({
    chat: z.boolean().optional(),
    tasks: z.boolean().optional(),
    approvals: z.boolean().optional(),
    calendar: z.boolean().optional(),
    agents: z.boolean().optional(),
  }).optional(),
  push: z.object({
    enabled: z.boolean().optional(),
    email: z.boolean().optional(),
    chat: z.boolean().optional(),
    tasks: z.boolean().optional(),
    approvals: z.boolean().optional(),
    calendar: z.boolean().optional(),
    agents: z.boolean().optional(),
    message_previews: z.boolean().optional(),
    quiet_hours: z.object({
      enabled: z.boolean().optional(),
      start: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).optional(),
      end: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).optional(),
    }).optional(),
  }).optional(),
});

const profileUpdateSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  title: z.string().trim().max(160).nullable().optional(),
  profile_summary: z.string().trim().max(1200).nullable().optional(),
  expertise_tags: z.array(z.string().trim().min(1).max(48)).max(20).optional(),
  timezone: z.string().trim().min(1).max(120).optional(),
  avatar_url: avatarValueSchema.nullable().optional(),
  notification_keywords: notificationKeywordsSchema.optional(),
  notification_preferences: notificationPreferencesSchema.optional(),
  show_read_receipts: z.boolean().optional(),
});

const passwordChangeSchema = z.object({
  current_password: z.string().min(1),
  new_password: z.string().min(8).max(128),
});

function normalizeNotificationPreferences(
  input?: z.infer<typeof notificationPreferencesSchema>,
  fallbackKeywords?: string[],
  previousValue?: unknown,
): UserNotificationPreferences {
  const previous = (previousValue ?? {}) as Partial<UserNotificationPreferences>;
  return {
    keywords: cleanStringArray(input?.keywords ?? fallbackKeywords ?? previous.keywords) ?? [],
    channels: {
      ...DEFAULT_NOTIFICATION_PREFERENCES.channels,
      ...(previous.channels ?? {}),
      ...(input?.channels ?? {}),
    },
    push: {
      ...DEFAULT_NOTIFICATION_PREFERENCES.push,
      ...(previous.push ?? {}),
      ...(input?.push ?? {}),
      quiet_hours: {
        ...DEFAULT_NOTIFICATION_PREFERENCES.push.quiet_hours,
        ...(previous.push?.quiet_hours ?? {}),
        ...(input?.push?.quiet_hours ?? {}),
      },
    },
  };
}

function cleanStringArray(values: string[] | undefined): string[] | undefined {
  if (!values) return undefined;
  return Array.from(new Set(values.map((value) => value.trim()).filter(Boolean)));
}

// POST /api/auth/forgot-password — self-hosted Deft has no outbound email.
// Returns a generic 200 so the public surface keeps the same shape, but no
// link is generated and no message is sent. Users locked out should ask an
// admin to generate a recovery URL via Settings → People.
//
// On a hosted workspace the person may get an email (lib/password-reset-mail.ts).
// The answer is always the same and comes before the address is looked at.
const forgotPasswordSchema = z.object({ email: z.string().trim().email().max(320) });
const callerKey = createRateLimitClientKey();

authRoutes.post('/forgot-password', async (c) => {
  if (mailTarget()) {
    const parsed = forgotPasswordSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: 'Enter an email address.', code: 'VALIDATION_ERROR' }, 400);
    requestPasswordReset(parsed.data.email, await callerKey(c));
    return c.json({
      success: true,
      message: 'If this address is confirmed in this workspace, an email is on its way. Otherwise ask an owner or admin for a recovery link.',
      self_service: true,
    });
  }
  return c.json({
    success: true,
    message: 'Password reset is handled by your workspace admin. Ask an admin to generate a recovery link from Settings → People (open the person, then Recovery link).',
    self_service: false,
  });
});

// POST /api/auth/reset-password — reset password with token
const resetPasswordSchema = z.object({
  token: z.string().min(1).max(8192),
  password: z.string().min(8).max(128),
});

authRoutes.post('/reset-password', async (c) => {
  const body = await c.req.json().catch(() => null);
  const parsed = resetPasswordSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: 'Invalid input', code: 'VALIDATION_ERROR' }, 400);
  }

  const { token, password } = parsed.data;

  try {
    // Such a link exists only where this workspace sends email.
    const mailed = mailTarget() ? readPasswordResetLink(token) : null;
    if (mailed) {
      await resetPasswordByLink(mailed, await hashPassword(password));
      return c.json({ success: true, message: 'Password has been reset. You can now log in.' });
    }
    const payload = z.object({ id: z.string().min(1), org_id: z.string().min(1), purpose: z.literal('password-reset'), password_version: z.number().int().nonnegative(), issued_by: z.string().min(1).max(256).optional() }).parse(jwt.verify(token, env.JWT_SECRET, { algorithms: ['HS256'] }));

    const passwordHash = await hashPassword(password);
    await changeWebPassword(payload.id, passwordHash, { resetToken: token, passwordVersion: payload.password_version, orgId: payload.org_id, issuedBy: payload.issued_by ?? null });

    return c.json({ success: true, message: 'Password has been reset. You can now log in.' });
  } catch (error) {
    if (error instanceof PasswordsBusyError) return c.json(PASSWORDS_BUSY, 429);
    return c.json({ error: 'Reset token is invalid or expired', code: 'INVALID_TOKEN' }, 400);
  }
});

// GET /api/auth/onboarding — fetch the caller's onboarding state, creating it lazily
// PATCH /api/auth/password - change own password
authRoutes.patch('/password', async (c) => {
  const authHeader = c.req.header('Authorization');
  if (!authHeader?.startsWith('Bearer ')) {
    return c.json({ error: 'Unauthorized', code: 'NO_TOKEN' }, 401);
  }

  const token = authHeader.slice(7);
  try {
    const payload = await verifyWebAccess(token);
    const body = await c.req.json().catch(() => null);
    const parsed = passwordChangeSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: 'Invalid input', code: 'VALIDATION_ERROR' }, 400);
    }

    const [user] = await db.select({
      id: users.id,
      password_hash: users.password_hash,
    }).from(users).where(eq(users.id, payload.id)).limit(1);

    if (!user?.password_hash) {
      return c.json({ error: 'Password sign-in is not configured for this account', code: 'PASSWORD_UNAVAILABLE' }, 400);
    }

    const valid = await comparePassword(parsed.data.current_password, user.password_hash);
    if (!valid) {
      return c.json({ error: 'Current password is incorrect', code: 'INVALID_PASSWORD' }, 403);
    }

    const passwordHash = await hashPassword(parsed.data.new_password);
    await changeWebPassword(payload.id, passwordHash, { expectedPasswordHash: user.password_hash });

    return c.json({ success: true });
  } catch (err) {
    if (err instanceof PasswordsBusyError) return c.json(PASSWORDS_BUSY, 429);
    if (isDatabaseFailure(err)) return c.json({ error: 'Database unavailable', code: 'DATABASE_UNAVAILABLE' }, 503);
    if (err instanceof OrgMembershipError) {
      return c.json({ error: err.message, code: err.code }, err.status as 403);
    }
    return c.json({ error: 'Invalid token', code: 'INVALID_TOKEN' }, 401);
  }
});

authRoutes.get('/onboarding', async (c) => {
  const authHeader = c.req.header('Authorization');
  if (!authHeader?.startsWith('Bearer ')) {
    return c.json({ error: 'Unauthorized', code: 'NO_TOKEN' }, 401);
  }
  const token = authHeader.slice(7);
  try {
    const payload = await verifyWebAccess(token);
    let [state] = await db.select().from(onboardingState).where(eq(onboardingState.user_id, payload.id)).limit(1);
    if (!state) {
      // First load sends several onboarding requests together; the unique
      // user_id makes every insert after the first a no-op.
      await db.insert(onboardingState).values({ user_id: payload.id })
        .onConflictDoNothing({ target: onboardingState.user_id });
      [state] = await db.select().from(onboardingState).where(eq(onboardingState.user_id, payload.id)).limit(1);
    }
    return c.json(state);
  } catch (err) {
    if (isDatabaseFailure(err)) return c.json({ error: 'Database unavailable', code: 'DATABASE_UNAVAILABLE' }, 503);
    if (err instanceof OrgMembershipError) {
      return c.json({ error: err.message, code: err.code }, err.status as 403);
    }
    return c.json({ error: 'Invalid token', code: 'INVALID_TOKEN' }, 401);
  }
});

// PATCH /api/auth/onboarding — set onboarding flags (profile_set, agent_tried, completed, …)
const onboardingUpdateSchema = z.object({
  profile_set: z.boolean().optional(),
  first_space_created: z.boolean().optional(),
  first_message_sent: z.boolean().optional(),
  first_invite_sent: z.boolean().optional(),
  first_task_created: z.boolean().optional(),
  agent_tried: z.boolean().optional(),
  completed: z.boolean().optional(),
});

authRoutes.patch('/onboarding', async (c) => {
  const authHeader = c.req.header('Authorization');
  if (!authHeader?.startsWith('Bearer ')) {
    return c.json({ error: 'Unauthorized', code: 'NO_TOKEN' }, 401);
  }
  const token = authHeader.slice(7);
  try {
    const payload = await verifyWebAccess(token);
    await requireActiveOrgMembership(payload.org_id, payload.id);
    const body = await c.req.json().catch(() => ({}));
    const parsed = onboardingUpdateSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: 'Invalid input', code: 'VALIDATION_ERROR' }, 400);
    }

    // Ensure the row exists (a no-op when another request made it first),
    // then apply the flags.
    await db.insert(onboardingState).values({ user_id: payload.id, ...parsed.data })
      .onConflictDoNothing({ target: onboardingState.user_id });
    if (Object.keys(parsed.data).length > 0) {
      await db.update(onboardingState).set(parsed.data).where(eq(onboardingState.user_id, payload.id));
    }

    const [refreshed] = await db.select().from(onboardingState).where(eq(onboardingState.user_id, payload.id)).limit(1);
    return c.json(refreshed);
  } catch (err) {
    if (isDatabaseFailure(err)) return c.json({ error: 'Database unavailable', code: 'DATABASE_UNAVAILABLE' }, 503);
    if (err instanceof OrgMembershipError) {
      return c.json({ error: err.message, code: err.code }, err.status as 403);
    }
    return c.json({ error: 'Invalid token', code: 'INVALID_TOKEN' }, 401);
  }
});

authRoutes.patch('/me', async (c) => {
  const authHeader = c.req.header('Authorization');
  if (!authHeader?.startsWith('Bearer ')) {
    return c.json({ error: 'Unauthorized', code: 'NO_TOKEN' }, 401);
  }

  const token = authHeader.slice(7);
  try {
    const payload = await verifyWebAccess(token);
    const body = await c.req.json().catch(() => null);
    // The web page may send back the short address it was given: the photo stays as it is.
    if (isOwnAvatarAddress(payload.id, body?.avatar_url)) delete body.avatar_url;
    const parsed = profileUpdateSchema.safeParse(body);
    if (!parsed.success) {
      const error = parsed.error.issues.some(issue => issue.message === KEYWORD_TAG_ERROR) ? KEYWORD_TAG_ERROR : 'Invalid input';
      return c.json({ error, code: 'VALIDATION_ERROR' }, 400);
    }

    // Under the row's lock: two windows saving different notification choices keep both.
    const updated = await db.transaction(async (tx) => {
      const updates: Record<string, string | string[] | boolean | null | UserNotificationPreferences> = {};
      const [existingProfile] = await tx
        .select({ notification_preferences: users.notification_preferences, timezone: users.timezone })
        .from(users)
        .where(eq(users.id, payload.id))
        .limit(1)
        .for('no key update');
      // The same zones as the workspace's. The one a person already has may be sent back with other fields.
      if (parsed.data.timezone !== undefined && parsed.data.timezone !== existingProfile?.timezone
        && !workspaceTimezoneSchema.safeParse(parsed.data.timezone).success) return 'unknown_zone' as const;
      if (parsed.data.name !== undefined) updates.name = parsed.data.name;
      if (parsed.data.title !== undefined) updates.title = parsed.data.title || null;
      if (parsed.data.profile_summary !== undefined) updates.profile_summary = parsed.data.profile_summary || null;
      if (parsed.data.expertise_tags !== undefined) updates.expertise_tags = cleanStringArray(parsed.data.expertise_tags) ?? [];
      if (parsed.data.timezone !== undefined) updates.timezone = parsed.data.timezone;
      if (parsed.data.avatar_url !== undefined) updates.avatar_url = parsed.data.avatar_url;
      if (parsed.data.notification_preferences !== undefined) {
        const normalized = normalizeNotificationPreferences(
          parsed.data.notification_preferences,
          parsed.data.notification_keywords,
          existingProfile?.notification_preferences,
        );
        updates.notification_preferences = normalized;
        updates.notification_keywords = normalized.keywords;
      } else if (parsed.data.notification_keywords !== undefined) {
        const keywords = cleanStringArray(parsed.data.notification_keywords) ?? [];
        updates.notification_keywords = keywords;
        updates.notification_preferences = normalizeNotificationPreferences(
          undefined,
          keywords,
          existingProfile?.notification_preferences,
        );
      }
      if (parsed.data.show_read_receipts !== undefined) updates.show_read_receipts = parsed.data.show_read_receipts;

      if (Object.keys(updates).length === 0) {
        return null;
      }

      const [row] = await tx.update(users).set(updates).where(eq(users.id, payload.id)).returning({
        id: users.id,
        name: users.name,
        email: users.email,
        avatar_url: users.avatar_url,
        title: users.title,
        profile_summary: users.profile_summary,
        expertise_tags: users.expertise_tags,
        timezone: users.timezone,
        status_emoji: users.status_emoji,
        status_text: users.status_text,
        status_expires_at: users.status_expires_at,
        notification_keywords: users.notification_keywords,
        notification_preferences: users.notification_preferences,
        show_read_receipts: users.show_read_receipts,
      });
      if (updates.timezone !== undefined) await reschedulePersonZone(payload.id, tx);
      return row!;
    });
    if (updated === 'unknown_zone') return c.json({ error: 'Choose a time zone from the list.', code: 'VALIDATION_ERROR' }, 400);
    if (!updated) return c.json({ error: 'No fields to update', code: 'EMPTY_UPDATE' }, 400);

    if (parsed.data.name !== undefined) await renamePersonalAgents(payload.id);

    return c.json({ success: true, user: { ...withoutEndedStatus(updated), role: payload.role } });
  } catch (err) {
    if (isDatabaseFailure(err)) return c.json({ error: 'Database unavailable', code: 'DATABASE_UNAVAILABLE' }, 503);
    if (err instanceof OrgMembershipError) {
      return c.json({ error: err.message, code: err.code }, err.status as 403);
    }
    return c.json({ error: 'Invalid token', code: 'INVALID_TOKEN' }, 401);
  }
});
