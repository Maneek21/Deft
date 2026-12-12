/**
 * Incoming channel webhooks (167 HOOKS H1). See lib/channel-hooks.ts.
 *
 * channelHookAdminRoutes, mounted at /api/spaces behind the session:
 *   GET    /:spaceId/hooks           list (never the token or its hash)
 *   POST   /:spaceId/hooks           make one; the URL is answered once
 *   DELETE /:spaceId/hooks/:hookId   revoke
 * Owners and admins only; a private channel only for one who is in it.
 *
 * publicChannelHookRoutes, mounted at /api/hooks with no session
 * (SESSION_EXEMPT_ROUTES) behind channelHookIpLimiter:
 *   POST /:id/:token
 * Order: per-IP limit, 1 MiB body cap, token, per-hook and per-workspace
 * limits, channel state, parse, insert.
 */
import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { requireOrgAdmin } from '../lib/org-admin-guard.js';
import {
  CHANNEL_NOT_FOUND,
  HOOK_NOT_FOUND,
  channelForHookAdmin,
  checkHookName,
  createChannelHook,
  drainedHookAnswer,
  findChannelHook,
  hookChannelState,
  listChannelHooks,
  markChannelHookIpStrike,
  postToChannelHook,
  revokeChannelHook,
  takeChannelHookAllowance,
} from '../lib/channel-hooks.js';

export const CHANNEL_HOOK_MAX_BODY_BYTES = 1024 * 1024;

export const channelHookAdminRoutes = new Hono();

async function adminChannel(c: Context) {
  const refused = requireOrgAdmin(c);
  if (refused) return { refused };
  const user = c.get('user') as { id: string; org_id: string };
  const space = await channelForHookAdmin(user.org_id, user.id, c.req.param('spaceId')!);
  if (!space) return { refused: c.json({ error: CHANNEL_NOT_FOUND.error, code: CHANNEL_NOT_FOUND.code }, 404) };
  return { user, space };
}

channelHookAdminRoutes.get('/:spaceId/hooks', async (c) => {
  try {
    const found = await adminChannel(c);
    if (found.refused) return found.refused;
    c.header('Cache-Control', 'no-store');
    return c.json({ hooks: await listChannelHooks(found.user.org_id, found.space.id) });
  } catch {
    console.error('[channel-hooks] list failed');
    return c.json({ error: 'Failed to list webhooks', code: 'INTERNAL_ERROR' }, 500);
  }
});

channelHookAdminRoutes.post('/:spaceId/hooks', async (c) => {
  try {
    const found = await adminChannel(c);
    if (found.refused) return found.refused;
    if (found.space.is_archived) return c.json({ error: 'This channel is archived', code: 'CHANNEL_ARCHIVED' }, 410);
    const body = await c.req.json().catch(() => null) as { name?: unknown } | null;
    const named = await checkHookName(found.user.org_id, body?.name);
    if ('code' in named) return c.json({ error: named.error, code: named.code }, named.status);
    const made = await createChannelHook({ orgId: found.user.org_id, spaceId: found.space.id, name: named.name, actorId: found.user.id });
    c.header('Cache-Control', 'no-store');
    return c.json(made, 201);
  } catch {
    console.error('[channel-hooks] create failed');
    return c.json({ error: 'Failed to make the webhook', code: 'INTERNAL_ERROR' }, 500);
  }
});

channelHookAdminRoutes.delete('/:spaceId/hooks/:hookId', async (c) => {
  try {
    const found = await adminChannel(c);
    if (found.refused) return found.refused;
    const revoked = await revokeChannelHook({
      orgId: found.user.org_id, spaceId: found.space.id, hookId: c.req.param('hookId'), actorId: found.user.id,
    });
    if (!revoked) return c.json({ error: HOOK_NOT_FOUND.error, code: HOOK_NOT_FOUND.code }, 404);
    return c.json({ ok: true });
  } catch {
    console.error('[channel-hooks] revoke failed');
    return c.json({ error: 'Failed to revoke the webhook', code: 'INTERNAL_ERROR' }, 500);
  }
});

export const publicChannelHookRoutes = new Hono();

publicChannelHookRoutes.post(
  '/:id/:token',
  bodyLimit({
    maxSize: CHANNEL_HOOK_MAX_BODY_BYTES,
    onError: (c) => {
      markChannelHookIpStrike(c.req.raw);
      return c.json({ error: 'Webhook payload too large (max 1MB)', code: 'PAYLOAD_TOO_LARGE' }, 413);
    },
  }),
  async (c) => {
    c.header('Cache-Control', 'no-store');
    try {
      const early = drainedHookAnswer(c.req.param('id'), c.req.param('token'));
      if (early && !early.ok) {
        c.header('Retry-After', String(early.retryAfterSeconds));
        return c.json({ error: 'Webhook rate limit hit.', code: 'RATE_LIMITED' }, 429);
      }

      const hook = await findChannelHook(c.req.param('id'), c.req.param('token'));
      if (!hook) {
        markChannelHookIpStrike(c.req.raw);
        return c.json({ error: HOOK_NOT_FOUND.error, code: HOOK_NOT_FOUND.code }, 404);
      }

      const allowance = takeChannelHookAllowance(hook);
      if (!allowance.ok) {
        c.header('Retry-After', String(allowance.retryAfterSeconds));
        return c.json({ error: 'Webhook rate limit hit.', code: 'RATE_LIMITED' }, 429);
      }

      const state = await hookChannelState(hook);
      // A gone channel answers like a wrong token, and counts like one.
      if (state?.status === 404) markChannelHookIpStrike(c.req.raw);
      if (state) return c.json({ error: (state as { error: string }).error, code: (state as { code: string }).code }, state.status as 404 | 410);

      const payload = parsePayload(c.req.header('content-type') ?? '', await c.req.text());
      const answer = await postToChannelHook(hook, payload);
      if (answer.status === 200) return c.text('ok');
      // Revoked or gone while this post waited: counts like any failed lookup.
      if (answer.status === 404) markChannelHookIpStrike(c.req.raw);
      return c.json({ error: answer.error, code: answer.code }, answer.status);
    } catch {
      // Never the path: it holds the token.
      console.error('[channel-hooks] post failed');
      return c.json({ error: 'Failed to post', code: 'INTERNAL_ERROR' }, 500);
    }
  },
);

/** JSON, or a form with a `payload=` field (Slack's older senders). Anything
 * else is undefined, which converts to nothing to post. */
function parsePayload(contentType: string, raw: string): unknown {
  try {
    if (/application\/x-www-form-urlencoded/i.test(contentType)) {
      const field = new URLSearchParams(raw).get('payload');
      return field === null ? undefined : JSON.parse(field);
    }
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}
