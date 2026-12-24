import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import { endOtherSignIns, endSignIn, listSignIns } from '../lib/sign-ins.js';
import { authenticateWebRequest } from '../middleware/auth.js';
import { signInChangeLimiter } from '../middleware/rate-limit.js';

/**
 * Where the caller is signed in, at /api/auth/sign-ins. The person is read
 * from their web session, so an agent's key or a personal connection never
 * reaches these, and nobody sees or ends another person's.
 */
export const signInRoutes = new Hono();
signInRoutes.use('*', bodyLimit({ maxSize: 4 * 1024, onError: (c) => c.json({ error: 'Request body is too large', code: 'VALIDATION_ERROR' }, 413) }));
signInRoutes.use('*', async (c, next) => {
  const result = await authenticateWebRequest(c.req.raw, false);
  if (!result.ok) return c.json({ error: result.error, code: result.code }, result.status);
  c.set('user', result.user);
  await next();
  c.header('Cache-Control', 'no-store');
});

const signedOut = { error: 'Invalid or expired token', code: 'INVALID_TOKEN' } as const;

// GET /api/auth/sign-ins — the caller's live sign-ins, newest first.
signInRoutes.get('/', async (c) => c.json({ sign_ins: await listSignIns(c.get('user')) }));

// POST /api/auth/sign-ins/end-others — end every one but the caller's.
const othersSchema = z.object({ this_browser_push: z.string().regex(/^[0-9a-f]{64}$/).nullable().optional() }).strict();
signInRoutes.post('/end-others', signInChangeLimiter, async (c) => {
  const parsed = othersSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: 'Invalid input', code: 'VALIDATION_ERROR' }, 400);
  const result = await endOtherSignIns(c.get('user'), parsed.data.this_browser_push);
  return result === 'signed_out' ? c.json(signedOut, 401) : c.json(result);
});

// DELETE /api/auth/sign-ins/:id — end one. Any id that is not one of the caller's live ones gets the same 404.
const idSchema = z.string().regex(/^[0-9a-f]{64}$/);
signInRoutes.delete('/:id', signInChangeLimiter, async (c) => {
  const id = idSchema.safeParse(c.req.param('id'));
  const result = id.success ? await endSignIn(c.get('user'), id.data) : 'not_found';
  if (result === 'signed_out') return c.json(signedOut, 401);
  if (result === 'not_found') return c.json({ error: 'Sign-in not found', code: 'NOT_FOUND' }, 404);
  if (result === 'current') return c.json({ error: 'This is the browser you are using. Choose Log out instead.', code: 'CURRENT_SIGN_IN' }, 409);
  return c.json({ success: true });
});
