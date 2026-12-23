import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import { confirmAddress, makeMailLink, sendMailLink } from '../lib/account-mail.js';
import { isDatabaseFailure } from '../lib/database-connection-errors.js';
import { mailTarget } from '../lib/hosted-mail.js';
import { recordUse, setMissedMail, switchOffMissedMail } from '../lib/missed-mail.js';
import { OrgMembershipError } from '../lib/org-membership.js';
import { verifyWebAccess } from '../lib/web-sessions.js';

/**
 * A person's own emails on a hosted workspace, at /api/auth/email. The routes
 * a signed-in person uses read the person from their web session, so an
 * agent's key or a workspace credential never reaches them. The routes an
 * email's page uses take the signed token of its link in the body and need no
 * session. On a self-hosted Deft every one of them answers 404.
 */
export const accountMailRoutes = new Hono();
accountMailRoutes.use('*', bodyLimit({ maxSize: 64 * 1024, onError: (c) => c.json({ error: 'Request body is too large', code: 'VALIDATION_ERROR' }, 413) }));
accountMailRoutes.use('*', async (c, next) => {
  if (!mailTarget()) return c.json({ error: 'This workspace sends no email', code: 'NOT_FOUND' }, 404);
  return next();
});

type Person = Awaited<ReturnType<typeof verifyWebAccess>>;

function signedIn(run: (c: Context, person: Person) => Promise<Response>) {
  return async (c: Context): Promise<Response> => {
    const header = c.req.header('Authorization');
    if (!header?.startsWith('Bearer ')) return c.json({ error: 'Unauthorized', code: 'NO_TOKEN' }, 401);
    let person: Person;
    try {
      // The session, the membership and two-step verification.
      person = await verifyWebAccess(header.slice(7));
    } catch (err) {
      if (isDatabaseFailure(err)) return c.json({ error: 'Database unavailable', code: 'DATABASE_UNAVAILABLE' }, 503);
      if (err instanceof OrgMembershipError) return c.json({ error: err.message, code: err.code }, err.status as 403);
      return c.json({ error: 'Invalid token', code: 'INVALID_TOKEN' }, 401);
    }
    return run(c, person);
  };
}

const tokenSchema = z.object({ token: z.string().min(1).max(8192) });
const invalidInput = { error: 'Invalid input', code: 'VALIDATION_ERROR' } as const;
const deadLink = { error: 'This link no longer works.', code: 'LINK_INVALID' } as const;

// POST /api/auth/email/confirm-request — email the caller a link that confirms their address.
accountMailRoutes.post('/confirm-request', signedIn(async (c, person) => {
  const link = await makeMailLink('confirm', { userId: person.id, orgId: person.org_id });
  if (link === 'already_confirmed') return c.json({ error: 'Your email is already confirmed.', code: 'ALREADY_CONFIRMED' }, 409);
  if (link === 'limited') return c.json({ error: 'You can ask for three emails an hour. Try again later.', code: 'RATE_LIMITED' }, 429);
  if (link === 'not_allowed') return c.json({ error: 'Your account has no address to confirm.', code: 'NO_ADDRESS' }, 409);
  if (await sendMailLink('confirm', link) !== 'queued') {
    return c.json({ error: 'The email could not be sent. Try again later.', code: 'MAIL_UNAVAILABLE' }, 503);
  }
  return c.json({ status: 'queued' }, 202);
}));

// POST /api/auth/email/confirm — the button of the page a confirmation email links to.
accountMailRoutes.post('/confirm', async (c) => {
  const parsed = tokenSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json(invalidInput, 400);
  return await confirmAddress(parsed.data.token) ? c.json({ success: true }) : c.json(deadLink, 400);
});

// PATCH /api/auth/email/missed — the switch "Email me about messages I missed", the caller's own.
const missedSchema = z.object({ enabled: z.boolean() }).strict();
accountMailRoutes.patch('/missed', signedIn(async (c, person) => {
  const parsed = missedSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json(invalidInput, 400);
  await setMissedMail(person.id, parsed.data.enabled);
  return c.json({ missed_messages: parsed.data.enabled });
}));

// POST /api/auth/email/missed-off — the button of the page the email about missed messages links to.
accountMailRoutes.post('/missed-off', async (c) => {
  const parsed = tokenSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json(invalidInput, 400);
  return await switchOffMissedMail(parsed.data.token) ? c.json({ success: true }) : c.json(deadLink, 400);
});

// POST /api/auth/email/used — the web app says that the caller is at it, at most once a minute.
accountMailRoutes.post('/used', signedIn(async (c, person) => {
  await recordUse(person.id);
  return c.json({ success: true });
}));
