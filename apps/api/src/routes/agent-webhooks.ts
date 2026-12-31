/**
 * Block 3.3 — webhook-callable agents.
 *
 * Surface A (authenticated, inside the app; owner/admin only, scoped to
 * the caller's org):
 *   POST   /api/agent-webhooks        — create a webhook for an employee
 *   GET    /api/agent-webhooks?employee_id=… — list
 *   DELETE /api/agent-webhooks/:id    — revoke
 *
 * Surface B (public, no auth, HMAC-gated):
 *   POST   /api/agent-webhooks/:slug  — external trigger. Enqueues an
 *     employee-trigger with trigger_kind='webhook' so the agent's
 *     existing trigger playbook runs over the payload. A webhook that a
 *     schedule uses starts that schedule instead (lib/agent-schedules.ts).
 *
 * The slug in surface B is a short opaque id (nanoid-ish, not the
 * employee slug) so knowing the employee name doesn't help an attacker
 * guess the URL. Authentication is an HMAC-SHA256 signature of the raw body,
 * `x-deft-webhook-signature: sha256=<hex>`, keyed with the per-webhook
 * `hmac_key` issued once at creation.
 *
 * Webhooks made before release 158 were also issued a raw secret (stored as
 * an scrypt hash) and keep accepting it in `x-deft-webhook-secret` or
 * `Authorization: Bearer <secret>`, unchanged. A webhook made since has no
 * raw secret: its `secret_hash` is HMAC_ONLY_SECRET_HASH, so only a valid
 * signature dispatches it.
 */
import { promisify } from 'node:util';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import { boundedTextIdSchema, storableJsonText } from '../lib/input-text.js';
import crypto from 'node:crypto';
import { eq, and, desc, sql } from 'drizzle-orm';
import { db } from '../lib/db.js';
import { employeeNotPostingOnlyCondition } from '../lib/agent-posting-only.js';
import { acceptsTriggerSql } from '../lib/agent-trigger-authority.js';
import { currentDailyUsage } from '../lib/agent-daily-limit.js';
import { webhookCallCanWait } from '../lib/agent-webhook-waiting.js';
import { agentWebhooks, agentEmployees } from '@deft/db/schema';
import { enqueue, QUEUE_NAMES } from '../lib/queues.js';
import { encrypt, decrypt } from '../lib/encryption.js';
import { requireOrgAdmin } from '../lib/org-admin-guard.js';
import { manageAgent } from '../lib/agent-management.js';
import { queueWebhookRuns, webhookSchedulesSql, webhookStartsSchedule } from '../lib/agent-schedules.js';
import { outsideDataFrom, type OutsideData } from '../lib/agent-schedule-outside-data.js';

export const agentWebhookRoutes = new Hono();

function randomSlug(bytes = 16): string {
  return crypto.randomBytes(bytes).toString('base64url');
}
function randomHmacKey(bytes = 32): string {
  return crypto.randomBytes(bytes).toString('base64url');
}
/**
 * The `secret_hash` of a webhook made since release 158, which has no raw
 * secret. It is not an scrypt hash (not 64 hex characters), so no secret can
 * match it; the dispatcher also skips the raw-secret check for it.
 */
export const HMAC_ONLY_SECRET_HASH = 'hmac-only';

const scryptAsync = promisify(crypto.scrypt) as (
  password: crypto.BinaryLike,
  salt: crypto.BinaryLike,
  keylen: number,
) => Promise<Buffer>;

async function hashSecret(secret: string): Promise<string> {
  // scrypt is constant-time-verifiable + expensive enough to blunt
  // brute force, and matches lib/encryption.ts's primitive.
  const salt = 'deft-webhook-salt';
  return (await scryptAsync(secret, salt, 32)).toString('hex');
}
async function verifySecret(secret: string, hash: string): Promise<boolean> {
  const computed = await hashSecret(secret);
  try {
    return crypto.timingSafeEqual(Buffer.from(computed, 'hex'), Buffer.from(hash, 'hex'));
  } catch {
    return false;
  }
}

// ─── Authenticated surface ─────────────────────────────────────────────
const createSchema = z.object({
  agent_employee_id: boundedTextIdSchema,
  label: z.string().max(200).optional(),
});

agentWebhookRoutes.post('/', async (c) => {
  const denied = requireOrgAdmin(c);
  if (denied) return denied;
  try {
    const user = c.get('user');
    const body = await c.req.json().catch(() => ({}));
    const parsed = createSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: 'Invalid input', code: 'VALIDATION_ERROR', details: parsed.error.flatten() }, 400);
    }

    const slug = randomSlug();
    const hmacKey = randomHmacKey();
    const id = crypto.randomUUID();

    // A webhook can wake the agent: creating one manages the agent
    // (lib/agent-management.ts), which also checks it is in this org.
    const managed = await manageAgent({
      userId: user.id, orgId: user.org_id, startsWorkFor: parsed.data.agent_employee_id, changes: { addWebhook: true },
    }, parsed.data.agent_employee_id, (tx, agent) => tx
      .insert(agentWebhooks)
      .values({
        id,
        org_id: user.org_id,
        agent_employee_id: agent.employeeId,
        slug,
        secret_hash: HMAC_ONLY_SECRET_HASH,
        hmac_key_encrypted: encrypt(hmacKey),
        label: parsed.data.label ?? null,
        enabled: true,
        created_by: user.id,
      })
      .returning());
    if (!managed.ok) return c.json({ error: managed.error, code: managed.code }, managed.status);
    const [inserted] = managed.value;

    return c.json({
      webhook: {
        id: inserted!.id,
        agent_employee_id: inserted!.agent_employee_id,
        slug: inserted!.slug,
        label: inserted!.label,
        enabled: inserted!.enabled,
        created_at: inserted!.created_at,
      },
      // Shown ONCE. The caller must save it now; later GETs return only the
      // slug. Every request must carry `x-deft-webhook-signature:
      // sha256=<hex>`, the HMAC-SHA256 of the raw body keyed with it.
      hmac_key: hmacKey,
      auth_instructions:
        'Sign the raw request body with HMAC-SHA256 using hmac_key as the key. ' +
        'Send the signature as `x-deft-webhook-signature: sha256=<hex>`. ' +
        'Requests without a valid signature are refused.',
      post_url: `/api/agent-webhooks/${slug}`,
    }, 201);
  } catch (err) {
    console.error('Failed to create agent webhook:');
    return c.json({ error: 'Failed to create', code: 'INTERNAL_ERROR' }, 500);
  }
});

agentWebhookRoutes.get('/', async (c) => {
  const denied = requireOrgAdmin(c);
  if (denied) return denied;
  try {
    const user = c.get('user');
    const employeeId = c.req.query('employee_id');
    const rows = await db
      .select({
        id: agentWebhooks.id,
        agent_employee_id: agentWebhooks.agent_employee_id,
        slug: agentWebhooks.slug,
        label: agentWebhooks.label,
        enabled: agentWebhooks.enabled,
        last_fired_at: agentWebhooks.last_fired_at,
        fire_count: agentWebhooks.fire_count,
        created_at: agentWebhooks.created_at,
        schedules: webhookSchedulesSql(),
      })
      .from(agentWebhooks)
      .where(
        employeeId
          ? and(eq(agentWebhooks.org_id, user.org_id), eq(agentWebhooks.agent_employee_id, employeeId))
          : eq(agentWebhooks.org_id, user.org_id),
      )
      .orderBy(desc(agentWebhooks.created_at));
    return c.json({ webhooks: rows });
  } catch (err) {
    console.error('Failed to list agent webhooks:');
    return c.json({ error: 'Failed', code: 'INTERNAL_ERROR' }, 500);
  }
});

agentWebhookRoutes.delete('/:id', async (c) => {
  const denied = requireOrgAdmin(c);
  if (denied) return denied;
  try {
    const user = c.get('user');
    const id = c.req.param('id');
    const [hook] = await db.select({ agent_employee_id: agentWebhooks.agent_employee_id }).from(agentWebhooks)
      .where(and(eq(agentWebhooks.id, id), eq(agentWebhooks.org_id, user.org_id))).limit(1);
    if (!hook) return c.json({ error: 'Not found', code: 'NOT_FOUND' }, 404);
    // Revoking an agent's webhook manages the agent (lib/agent-management.ts).
    const managed = await manageAgent({ userId: user.id, orgId: user.org_id, requiresOwner: false, changes: { removeWebhook: true } }, hook.agent_employee_id, (tx) => tx
      .delete(agentWebhooks)
      .where(and(eq(agentWebhooks.id, id), eq(agentWebhooks.org_id, user.org_id), eq(agentWebhooks.agent_employee_id, hook.agent_employee_id)))
      .returning({ id: agentWebhooks.id }));
    if (!managed.ok) return c.json({ error: managed.error, code: managed.code }, managed.status);
    if (managed.value.length === 0) return c.json({ error: 'Not found', code: 'NOT_FOUND' }, 404);
    return c.json({ revoked: true });
  } catch (err) {
    console.error('Failed to revoke webhook:');
    return c.json({ error: 'Failed', code: 'INTERNAL_ERROR' }, 500);
  }
});

// ─── Public surface — HMAC-gated, no auth middleware needed ────────────
// Mounted OUTSIDE the auth middleware in index.ts so external systems
// can POST without a Deft user session.
export const publicAgentWebhookRoutes = new Hono();
export const AGENT_WEBHOOK_MAX_BODY_BYTES = 1024 * 1024;

publicAgentWebhookRoutes.post(
  '/:slug',
  bodyLimit({
    maxSize: AGENT_WEBHOOK_MAX_BODY_BYTES,
    onError: (c) => c.json({ error: 'Webhook payload too large (max 1MB)', code: 'PAYLOAD_TOO_LARGE' }, 413),
  }),
  async (c) => {
  try {
    const slug = c.req.param('slug');

    // Read body as raw bytes BEFORE parsing — HMAC must compute over the
    // exact bytes the client signed.
    const rawBody = await c.req.text();

    const sigHeader = (c.req.header('x-deft-webhook-signature') ?? '').trim();
    const legacySecret = (c.req.header('x-deft-webhook-secret')
      ?? c.req.header('authorization')?.replace(/^Bearer\s+/i, '')
      ?? '').trim();

    if (!sigHeader && !legacySecret) {
      return c.json({ error: 'Missing webhook authentication', code: 'UNAUTHORIZED' }, 401);
    }

    const [hook] = await db
      .select()
      .from(agentWebhooks)
      .where(eq(agentWebhooks.slug, slug))
      .limit(1);
    if (!hook) return c.json({ error: 'Webhook not found', code: 'NOT_FOUND' }, 404);
    if (!hook.enabled) return c.json({ error: 'Webhook disabled', code: 'DISABLED' }, 410);

    // Prefer HMAC; fall back to legacy raw-secret with a deprecation log
    // so operators can spot pre-rotation traffic. NEVER fail closed on
    // legacy alone — old webhooks (NULL hmac_key_encrypted) still need
    // it during the transition window.
    let authed = false;
    let authMethod: 'hmac' | 'legacy' | null = null;

    if (sigHeader && hook.hmac_key_encrypted) {
      try {
        const hmacKey = decrypt(hook.hmac_key_encrypted);
        const expectedHex = sigHeader.startsWith('sha256=')
          ? sigHeader.slice(7)
          : sigHeader;
        const computedHex = crypto
          .createHmac('sha256', hmacKey)
          .update(rawBody)
          .digest('hex');
        const expected = Buffer.from(expectedHex, 'hex');
        const computed = Buffer.from(computedHex, 'hex');
        if (
          expected.length > 0 &&
          expected.length === computed.length &&
          crypto.timingSafeEqual(expected, computed)
        ) {
          authed = true;
          authMethod = 'hmac';
        }
      } catch (err) {
        console.error('[agent-webhook] HMAC verify failed:');
      }
    }

    // Only a webhook made before release 158 has a raw secret to check.
    if (!authed && legacySecret && hook.secret_hash !== HMAC_ONLY_SECRET_HASH) {
      if (await verifySecret(legacySecret, hook.secret_hash)) {
        authed = true;
        authMethod = 'legacy';
        console.warn('[agent-webhook] DEPRECATED auth: webhook authenticated via x-deft-webhook-secret. ' +
          'Migrate to x-deft-webhook-signature with HMAC-SHA256 using the per-webhook hmac_key.'
        );
      }
    }

    if (!authed) {
      return c.json({ error: 'Invalid webhook authentication', code: 'UNAUTHORIZED' }, 401);
    }

    let json: { value: unknown } | null = null;
    try {
      if (rawBody) json = { value: JSON.parse(storableJsonText(rawBody)) };
    } catch {
      // Not JSON.
    }
    // The database holds no NUL.
    const payload = json ? json.value : rawBody ? rawBody.replaceAll('\u0000', '') : {};

    // What a schedule's run is given, read before the transaction below holds the webhook, and only for a schedule that is on.
    let read: OutsideData | null | undefined;
    const outside = () => read === undefined ? read = outsideDataFrom(rawBody, json) : read;
    if (await webhookStartsSchedule(hook)) outside();

    // A "Post messages only" employee is never woken (lib/agent-posting-only.ts);
    // the webhook still answers as before, so its sender sees no difference.
    const [wakeable] = await db
      .select({ is_active: agentEmployees.is_active, used: currentDailyUsage.daily_action_count, limit: agentEmployees.max_daily_actions })
      .from(agentEmployees)
      .where(and(
        eq(agentEmployees.id, hook.agent_employee_id),
        eq(agentEmployees.org_id, hook.org_id),
        eq(agentEmployees.is_deleted, false),
        employeeNotPostingOnlyCondition(),
        acceptsTriggerSql({ kind: 'webhook', webhookSlug: slug }),
      ))
      .limit(1);
    // Serialize acceptance with disabling the hook. A takeover either
    // sees the queued delivery and closes it, or this request sees it off.
    const accepted = await db.transaction(async tx => {
      const [live] = await tx.select({ id: agentWebhooks.id }).from(agentWebhooks)
        .where(and(eq(agentWebhooks.id, hook.id), eq(agentWebhooks.org_id, hook.org_id), eq(agentWebhooks.enabled, true)))
        .for('no key update');
      if (!live) return 'off';
      // A webhook that a schedule uses posts that schedule's prompt instead (lib/agent-schedules.ts).
      if (!await queueWebhookRuns(tx, hook, outside) && wakeable) {
        // A paused employee, or one at its limit for the day, gets the call later. When no more can wait, the sender is
        // told so and can send it again.
        if (!(wakeable.is_active && wakeable.used < wakeable.limit)
          && !await webhookCallCanWait(tx, hook.org_id, hook.agent_employee_id, wakeable.limit)) return 'full';
        await enqueue(QUEUE_NAMES.AGENT_JOBS, 'employee-trigger', {
          employee_id: hook.agent_employee_id,
          org_id: hook.org_id,
          trigger_kind: 'webhook',
          context: {
            webhook_slug: slug,
            webhook_label: hook.label,
            payload,
          },
          goal: `An external webhook "${hook.label ?? slug}" just fired. Process the payload using your webhook playbook.`,
        }, { executor: tx });
      }
      await tx.update(agentWebhooks)
        .set({ last_fired_at: new Date(), fire_count: sql`${agentWebhooks.fire_count} + 1` })
        .where(eq(agentWebhooks.id, hook.id));
      return 'yes';
    });
    if (accepted === 'off') return c.json({ error: 'Webhook disabled', code: 'DISABLED' }, 410);
    if (accepted === 'full') {
      c.header('Retry-After', '3600');
      return c.json({ error: 'The agent is paused or at its limit for today, and no more calls can wait for it. Send this one again later.', code: 'AGENT_QUEUE_FULL' }, 429);
    }

    return c.json({ accepted: true, webhook_id: hook.id, auth_method: authMethod });
  } catch (err) {
    console.error('Failed to dispatch webhook:');
    return c.json({ error: 'Failed', code: 'INTERNAL_ERROR' }, 500);
  }
});
