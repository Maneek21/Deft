import { Hono } from 'hono';
import { and, eq, inArray, or } from 'drizzle-orm';
import { z } from 'zod';
import { appIntegrationNotificationPolicies, orgMembers, webPushSubscriptions } from '@deft/db/schema';
import { db } from '../lib/db.js';
import { env } from '../lib/env.js';
import { activeOrgMembershipWhere } from '../lib/org-membership.js';
import { protectPushSubscription, pushEndpointHash } from '../lib/push-subscription.js';
import { sendPushTest, webPushConfigured } from '../lib/web-push.js';
import { isPhoneEndpoint, PushEndpointRefusedError, PUSH_ENDPOINT_REFUSED, resolvePushEndpoint } from '../lib/push-endpoint.js';

export const pushRoutes = new Hono();

const subscriptionSchema = z.object({
  endpoint: z.string().url().max(4096),
  keys: z.object({
    p256dh: z.string().min(16).max(1024),
    auth: z.string().min(8).max(512),
  }),
  device_name: z.string().trim().min(1).max(120).optional(),
  /** Endpoints a phone had under accounts that were signed in on it before (mobile/CONTRACT.md). */
  replaces: z.array(z.string().url().max(4096)).max(20).optional(),
  /** The hash of this account's endpoint that this one takes the place of. Refused when that one has been removed. */
  renews: z.string().regex(/^[0-9a-f]{64}$/).optional(),
});

pushRoutes.get('/status', async (c) => {
  const user = c.get('user') as { id: string; org_id: string };
  const rows = await db
    .select({
      is_active: webPushSubscriptions.is_active,
      id: webPushSubscriptions.id,
      endpoint_hash: webPushSubscriptions.endpoint_hash,
      device_name: webPushSubscriptions.device_name,
      user_agent: webPushSubscriptions.user_agent,
      last_used_at: webPushSubscriptions.last_used_at,
      created_at: webPushSubscriptions.created_at,
    })
    .from(webPushSubscriptions)
    .where(and(
      eq(webPushSubscriptions.org_id, user.org_id),
      eq(webPushSubscriptions.user_id, user.id),
    ));
  // Mail alerts come only from an app this person let tell them about new mail.
  const [mailAlerts] = await db.select({ id: appIntegrationNotificationPolicies.id }).from(appIntegrationNotificationPolicies)
    .where(and(
      eq(appIntegrationNotificationPolicies.org_id, user.org_id),
      eq(appIntegrationNotificationPolicies.owner_user_id, user.id),
      eq(appIntegrationNotificationPolicies.enabled, true),
    )).limit(1);
  // Of every workspace the person is active in: a browser with a subscription that is not here holds one that has to go.
  const own = await db.select({ endpoint_hash: webPushSubscriptions.endpoint_hash }).from(webPushSubscriptions)
    .innerJoin(orgMembers, activeOrgMembershipWhere(webPushSubscriptions.org_id, webPushSubscriptions.user_id))
    .where(and(eq(webPushSubscriptions.user_id, user.id), eq(webPushSubscriptions.is_active, true)));
  return c.json({
    configured: webPushConfigured(),
    public_key: webPushConfigured() ? env.VAPID_PUBLIC_KEY : null,
    // Whether alerts here may show message text at all; each person can then turn it off.
    message_previews: env.PUSH_MESSAGE_PREVIEWS_ENABLED,
    mail_alerts: Boolean(mailAlerts),
    devices: rows.filter((row) => row.is_active).map(({ is_active: _, ...device }) => device),
    // Endpoint hashes of phones whose device token ended. One that is in neither list was removed by its person.
    expired: rows.filter((row) => !row.is_active).map((row) => row.endpoint_hash),
    own_endpoint_hashes: own.map((row) => row.endpoint_hash),
  });
});

pushRoutes.post('/subscribe', async (c) => {
  if (!webPushConfigured()) {
    return c.json({ error: 'Browser notifications are not configured on this server', code: 'PUSH_NOT_CONFIGURED' }, 503);
  }
  const user = c.get('user') as { id: string; org_id: string };
  const parsed = subscriptionSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return c.json({ error: 'Invalid push subscription', code: 'VALIDATION_ERROR' }, 400);
  }
  const { replaces = [], renews } = parsed.data;
  // Only from one phone subscription to another. A browser keeps its endpoint through a change of account, so whoever
  // used it before knows it, and must not be able to end the next person's alerts.
  if (replaces.length > 0 && ![parsed.data.endpoint, ...replaces].every(isPhoneEndpoint)) {
    return c.json({ error: 'Only a phone replaces other subscriptions', code: 'VALIDATION_ERROR' }, 400);
  }
  // The server will send requests to this address: https, public addresses
  // only, and in hosted mode a known browser push service.
  try {
    await resolvePushEndpoint(parsed.data.endpoint);
  } catch (error) {
    if (!(error instanceof PushEndpointRefusedError)) throw error;
    return c.json({ error: error.message, code: PUSH_ENDPOINT_REFUSED }, 400);
  }
  const protectedSubscription = protectPushSubscription({
    endpoint: parsed.data.endpoint,
    p256dh: parsed.data.keys.p256dh,
    auth: parsed.data.keys.auth,
  });
  const [existing] = await db
    .select({ id: webPushSubscriptions.id, org_id: webPushSubscriptions.org_id, user_id: webPushSubscriptions.user_id })
    .from(webPushSubscriptions)
    .where(eq(webPushSubscriptions.endpoint_hash, protectedSubscription.endpoint_hash))
    .limit(1);
  if (existing && (existing.org_id !== user.org_id || existing.user_id !== user.id)) {
    const error = existing.user_id === user.id
      ? 'Notifications in this browser are on for another workspace of yours.'
      : 'This browser subscription belongs to another account';
    return c.json({ error, code: 'SUBSCRIPTION_CONFLICT' }, 409);
  }

  const values = {
    org_id: user.org_id,
    user_id: user.id,
    ...protectedSubscription,
    device_name: parsed.data.device_name ?? null,
    user_agent: c.req.header('user-agent')?.slice(0, 500) ?? null,
    is_active: true,
    failure_count: 0,
    updated_at: new Date(),
  };
  // A renewal changes its row in one step, so a removal on another device counts whenever it comes. When the answer to
  // an earlier try was lost, the row has the new endpoint already.
  const [device] = renews
    ? await db.update(webPushSubscriptions).set(values).where(and(
      existing ? eq(webPushSubscriptions.id, existing.id) : eq(webPushSubscriptions.endpoint_hash, renews),
      eq(webPushSubscriptions.org_id, user.org_id),
      eq(webPushSubscriptions.user_id, user.id),
    )).returning()
    : existing
      ? await db.update(webPushSubscriptions).set(values).where(eq(webPushSubscriptions.id, existing.id)).returning()
      : await db.insert(webPushSubscriptions).values(values).returning();
  if (renews && !device) return c.json({ error: 'This phone was removed on another device', code: 'DEVICE_REMOVED' }, 409);
  // In whatever workspace they are: a phone has one device token for everybody who uses it, so it would still be sent
  // their notifications. The endpoint itself is the proof that it was this phone's: it cannot be guessed, and no answer
  // of this server has it, also not for its own account (`/status` gives a hash, which is refused here).
  const replaced = replaces.filter((endpoint) => endpoint !== parsed.data.endpoint).map(pushEndpointHash);
  if (replaced.length > 0) await db.delete(webPushSubscriptions).where(inArray(webPushSubscriptions.endpoint_hash, replaced));
  return c.json({ device }, existing || renews ? 200 : 201);
});

// A browser whose person logs out. Only their own, in whichever workspace it was turned on; none is fine too.
pushRoutes.post('/unsubscribe', async (c) => {
  const user = c.get('user') as { id: string; org_id: string };
  const parsed = z.object({ endpoint_hash: z.string().regex(/^[0-9a-f]{64}$/) }).safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: 'Invalid push subscription', code: 'VALIDATION_ERROR' }, 400);
  await db.delete(webPushSubscriptions)
    .where(and(eq(webPushSubscriptions.endpoint_hash, parsed.data.endpoint_hash), eq(webPushSubscriptions.user_id, user.id)));
  return c.json({ success: true });
});

/** By its id, or by its endpoint's hash: a phone may never have had the answer with the id. */
pushRoutes.delete('/:id', async (c) => {
  const user = c.get('user') as { id: string; org_id: string };
  const id = c.req.param('id');
  const [removed] = await db
    .delete(webPushSubscriptions)
    .where(and(
      or(eq(webPushSubscriptions.id, id), eq(webPushSubscriptions.endpoint_hash, id)),
      eq(webPushSubscriptions.org_id, user.org_id),
      eq(webPushSubscriptions.user_id, user.id),
    ))
    .returning({ id: webPushSubscriptions.id });
  if (!removed) return c.json({ error: 'Device not found', code: 'NOT_FOUND' }, 404);
  return c.json({ success: true });
});

pushRoutes.post('/test', async (c) => {
  const user = c.get('user') as { id: string; org_id: string };
  const result = await sendPushTest({ orgId: user.org_id, userId: user.id });
  if (!result.configured) {
    return c.json({ error: 'Browser notifications are not configured on this server', code: 'PUSH_NOT_CONFIGURED' }, 503);
  }
  return c.json(result);
});
