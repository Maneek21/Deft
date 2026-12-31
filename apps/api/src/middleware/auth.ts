import { isDatabaseFailure } from '../lib/database-connection-errors.js';
import { createMiddleware } from 'hono/factory';
import type { MiddlewareHandler } from 'hono';
import { verifyWebAccess } from '../lib/web-sessions.js';
import { OrgMembershipError, type OrgRole } from '../lib/org-membership.js';
import { SecondStepRequiredError } from '../lib/two-step-policy.js';
import { isRecoveryResetToken, RECOVERY_RESET_REFUSAL } from '../lib/two-step.js';
import { markVerifiedPeopleRole } from '../lib/people-visibility.js';

export type AuthUser = {
  id: string;
  email: string;
  org_id: string;
  sid: string;
  role?: OrgRole;
  exp?: number;
};

declare module 'hono' {
  interface ContextVariableMap {
    user: AuthUser;
  }
}

export type WebAuthResult =
  | { ok: true; user: AuthUser }
  | { ok: false; status: 401 | 403 | 503; error: string; code: string };

// Holds a result only while one request is being answered (see
// releaseWebRequest), and only for the Authorization value it was computed from.
const authResults = new WeakMap<Request, { authorization: string | null; result: Promise<WebAuthResult> }>();

async function verifyRequest(request: Request): Promise<WebAuthResult> {
  const authHeader = request.headers.get('Authorization');
  if (!authHeader?.startsWith('Bearer ')) {
    return { ok: false, status: 401, error: 'Unauthorized', code: 'NO_TOKEN' };
  }
  // The token a recovery-code sign-in earns can only set up a new
  // authenticator (routes/two-step.ts). Refused here like any other
  // non-session token, with the reason.
  if (isRecoveryResetToken(authHeader.slice(7))) {
    return { ok: false, status: 401, ...RECOVERY_RESET_REFUSAL };
  }
  try {
    return { ok: true, user: markVerifiedPeopleRole(await verifyWebAccess(authHeader.slice(7))) };
  } catch (err) {
    if (isDatabaseFailure(err)) return { ok: false, status: 503, error: 'Session verification unavailable', code: 'DATABASE_UNAVAILABLE' };
    if (err instanceof OrgMembershipError) {
      return { ok: false, status: err.status as 403, error: err.message, code: err.code };
    }
    // Hosted mode: an owner or admin without two-step verification holds no
    // usable session. 401, so the web app treats it as a session that has
    // ended: its refresh is refused too, and it returns to sign-in, where the
    // password earns the enrol-only token.
    if (err instanceof SecondStepRequiredError) {
      return { ok: false, status: 401, error: err.message, code: err.code };
    }
    return { ok: false, status: 401, error: 'Invalid or expired token', code: 'INVALID_TOKEN' };
  }
}

/** Verifies the request's web session; callers within the same request reuse the result. */
export function authenticateWebRequest(request: Request, remember = true): Promise<WebAuthResult> {
  const authorization = request.headers.get('Authorization');
  const cached = authResults.get(request);
  if (cached && cached.authorization === authorization) return cached.result;
  const result = verifyRequest(request);
  if (remember) authResults.set(request, { authorization, result });
  return result;
}

export function releaseWebRequest(request: Request): void {
  authResults.delete(request);
}

export const authMiddleware: MiddlewareHandler = createMiddleware(async (c, next) => {
  // Skip auth for auth routes (they're mounted before this middleware)
  const path = c.req.path;
  if (path.startsWith('/api/auth/')) {
    return next();
  }

  const result = await authenticateWebRequest(c.req.raw, false);
  if (!result.ok) {
    return c.json({ error: result.error, code: result.code }, result.status);
  }
  c.set('user', result.user);
  return next();
});
