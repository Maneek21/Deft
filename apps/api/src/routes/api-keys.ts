import { Hono } from 'hono';
import type { Context } from 'hono';
import { z } from 'zod';
import { eq, and, isNull } from 'drizzle-orm';
import { keyHashing } from '../lib/password-hashing.js';
import { db } from '../lib/db.js';
import { agentEmployees, apiKeys } from '@deft/db/schema';
import { OrgMembershipError, requireOrgAdminOrOwner } from '../lib/org-membership.js';
import { requireOrgAdmin } from '../lib/org-admin-guard.js';
import { manageAgentIfBound, managementFor, ownerOnlyAgentUsers, refuseAgentManagement, requireCurrentOwner } from '../lib/agent-management.js';
import { endEmployeeKeyInTx, isAgentKeySql, keyIsOnSql } from '../lib/mcp-token.js';

export const apiKeyRoutes = new Hono();

/** The agent a key is bound to, if any (it never changes after issue). */
async function keyAgent(orgId: string, keyId: string): Promise<string | null> {
  const [key] = await db.select({ agent_employee_id: apiKeys.agent_employee_id }).from(apiKeys)
    .where(and(eq(apiKeys.id, keyId), eq(apiKeys.org_id, orgId))).limit(1);
  return key?.agent_employee_id ?? null;
}

// Every value here must be one the database accepts; anything it would refuse
// is a 400 here, never a 500 there.
// Text: PostgreSQL text cannot hold a NUL character.
const text = () => z.string().refine((value) => !value.includes('\u0000'), 'Must not contain a NUL character');
// Rate limits are PostgreSQL integer columns.
const POSTGRES_INTEGER_MAX = 2_147_483_647;
const rateLimit = () => z.number().int().positive().max(POSTGRES_INTEGER_MAX).optional();
// A date the server can read, in years 1 to 9999 (PostgreSQL timestamps span
// more, but JavaScript dates outside that range are not ones it can store).
const expiresAtSchema = z.string()
  .refine((value) => {
    const time = Date.parse(value);
    if (Number.isNaN(time)) return false;
    const year = new Date(time).getUTCFullYear();
    return year >= 1 && year <= 9999;
  }, 'Must be a date between the years 1 and 9999')
  .nullable()
  .optional();

const createKeySchema = z.object({
  name: text().min(1),
  // An empty id would store a key bound to nothing that no route could find again.
  agent_employee_id: text().min(1).nullable().optional(),
  permissions: z.array(text()).min(1),
  rate_limit_per_minute: rateLimit(),
  rate_limit_per_day: rateLimit(),
  expires_at: expiresAtSchema,
});

const updateKeySchema = z.object({
  name: text().min(1).optional(),
  permissions: z.array(text()).min(1).optional(),
  rate_limit_per_minute: rateLimit(),
  rate_limit_per_day: rateLimit(),
  is_active: z.boolean().optional(),
  expires_at: expiresAtSchema,
})
  // Unknown fields are dropped, so `{}` and `{"typo": true}` would change nothing.
  .refine((body) => Object.values(body).some((value) => value !== undefined), 'Nothing to change');

// A body that is not JSON reads as `undefined`, which the schema refuses.
async function readJsonBody(c: Context): Promise<unknown> {
  return c.req.json().catch(() => undefined);
}

function invalidInput(c: Context, error: z.ZodError) {
  return c.json({ error: 'Invalid input', code: 'VALIDATION_ERROR', details: error.flatten() }, 400);
}

apiKeyRoutes.use('*', async (c, next) => {
  const user = c.get('user');
  try {
    await requireOrgAdminOrOwner(user.org_id, user.id);
  } catch (err) {
    if (err instanceof OrgMembershipError) {
      return c.json({ error: err.message, code: err.code }, err.status as 403);
    }
    return c.json({ error: 'Forbidden', code: 'FORBIDDEN' }, 403);
  }
  return next();
});

// GET / — List org's API keys (excluding key_hash)
apiKeyRoutes.get('/', async (c) => {
  const denied = requireOrgAdmin(c);
  if (denied) return denied;
  const user = c.get('user');
  const keys = await db
    .select({
      id: apiKeys.id,
      org_id: apiKeys.org_id,
      agent_employee_id: apiKeys.agent_employee_id,
      name: apiKeys.name,
      key_prefix: apiKeys.key_prefix,
      permissions: apiKeys.permissions,
      rate_limit_per_minute: apiKeys.rate_limit_per_minute,
      rate_limit_per_day: apiKeys.rate_limit_per_day,
      last_used_at: apiKeys.last_used_at,
      request_count: apiKeys.request_count,
      is_active: keyIsOnSql,
      agent_key: isAgentKeySql,
      expires_at: apiKeys.expires_at,
      created_by: apiKeys.created_by,
      created_at: apiKeys.created_at,
      updated_at: apiKeys.updated_at,
      agent_user_id: agentEmployees.user_id,
    })
    .from(apiKeys)
    // Deleted agents too: their keys may still be active.
    .leftJoin(agentEmployees, and(eq(agentEmployees.id, apiKeys.agent_employee_id), eq(agentEmployees.org_id, apiKeys.org_id)))
    .where(eq(apiKeys.org_id, user.org_id));

  // Whether the API access page shows each key's controls to this viewer: a
  // key bound to an agent that is or was an owner or admin is the owner's.
  const ownerOnly = keys.some((key) => key.agent_user_id) ? await ownerOnlyAgentUsers(user.org_id) : new Set<string>();
  return c.json(keys.map(({ agent_user_id, ...key }) => ({
    ...key,
    management: managementFor(user.role, Boolean(agent_user_id && ownerOnly.has(agent_user_id))),
  })));
});

// POST / — Create a new API key
apiKeyRoutes.post('/', async (c) => {
  const denied = requireOrgAdmin(c);
  if (denied) return denied;
  const user = c.get('user');
  const parsed = createKeySchema.safeParse(await readJsonBody(c));
  if (!parsed.success) return invalidInput(c, parsed.error);
  const body = parsed.data;

  // Generate raw key: deft_ + random UUID (no dashes) for compactness
  const rawKey = `deft_${crypto.randomUUID().replace(/-/g, '')}`;
  const keyPrefix = rawKey.slice(0, 12);
  const keyHash = await keyHashing.hash(rawKey, 10);

  // A key bound to an agent acts as that agent: issuing one manages the
  // agent (lib/agent-management.ts), and the agent must be in this org.
  const issued = await manageAgentIfBound({ userId: user.id, orgId: user.org_id, requiresOwner: true, changes: { issueKey: true } }, body.agent_employee_id, (tx) => tx
    .insert(apiKeys)
    .values({
      org_id: user.org_id,
      agent_employee_id: body.agent_employee_id ?? null,
      name: body.name,
      key_hash: keyHash,
      key_prefix: keyPrefix,
      permissions: body.permissions,
      rate_limit_per_minute: body.rate_limit_per_minute ?? 60,
      rate_limit_per_day: body.rate_limit_per_day ?? 10000,
      expires_at: body.expires_at ? new Date(body.expires_at) : null,
      created_by: user.id,
    })
    .returning());
  if (!issued.ok) return c.json({ error: issued.error, code: issued.code }, issued.status);
  const [key] = issued.value;

  return c.json({
    ...key,
    raw_key: rawKey, // One-time display — not stored
    key_hash: undefined, // Never return hash
  }, 201);
});

// PUT /:id — Update an API key
apiKeyRoutes.put('/:id', async (c) => {
  const denied = requireOrgAdmin(c);
  if (denied) return denied;
  const user = c.get('user');
  const keyId = c.req.param('id');
  const parsed = updateKeySchema.safeParse(await readJsonBody(c));
  if (!parsed.success) return invalidInput(c, parsed.error);
  const body = parsed.data;
  const boundTo = await keyAgent(user.org_id, keyId);

  const target = and(eq(apiKeys.id, keyId), eq(apiKeys.org_id, user.org_id),
    boundTo ? eq(apiKeys.agent_employee_id, boundTo) : isNull(apiKeys.agent_employee_id));
  const changed = await manageAgentIfBound({
    userId: user.id, orgId: user.org_id, requiresOwner: body.is_active === true, changes: { updateKey: body },
  }, boundTo, async (tx, agent) => {
    const limits = body.permissions !== undefined || body.rate_limit_per_minute !== undefined
      || body.rate_limit_per_day !== undefined || body.expires_at !== undefined;
    // Only a change of limits locks the key here: a key that ends is locked after its agent and token.
    if (agent?.ownerLeft && limits) {
      const [current] = await tx.select({
        permissions: apiKeys.permissions, minute: apiKeys.rate_limit_per_minute,
        day: apiKeys.rate_limit_per_day, expiry: apiKeys.expires_at,
      }).from(apiKeys).where(target).for('update');
      if (!current) return [];
      if (body.permissions?.some(permission => !current.permissions.includes(permission)) ||
        (body.rate_limit_per_minute !== undefined && body.rate_limit_per_minute > current.minute) ||
        (body.rate_limit_per_day !== undefined && body.rate_limit_per_day > current.day) ||
        (current.expiry && body.expires_at !== undefined &&
          (body.expires_at === null || new Date(body.expires_at) > current.expiry))) requireCurrentOwner(agent);
    }
    if (agent) {
      const [key] = await tx.select({ hash: apiKeys.key_hash, signsIn: isAgentKeySql, on: keyIsOnSql }).from(apiKeys).where(target);
      if (!key) return [];
      if (key.signsIn && limits) refuseAgentManagement({
        status: 409, code: 'AGENT_KEY_FIXED',
        error: "This key follows the agent's own access. Change the agent, or make a new key on its page.",
      });
      if (key.signsIn && body.is_active && !key.on) refuseAgentManagement({
        status: 409, code: 'AGENT_KEY_ENDED', error: "This key has ended. Make a new key on the agent's page.",
      });
      if (key.signsIn && body.is_active === false) await endEmployeeKeyInTx(tx, { orgId: user.org_id, employeeId: agent.employeeId, keyHash: key.hash });
    }
    return tx
      .update(apiKeys)
      .set({
        ...(body.name !== undefined ? { name: body.name } : {}),
        ...(body.permissions !== undefined ? { permissions: body.permissions } : {}),
        ...(body.rate_limit_per_minute !== undefined ? { rate_limit_per_minute: body.rate_limit_per_minute } : {}),
        ...(body.rate_limit_per_day !== undefined ? { rate_limit_per_day: body.rate_limit_per_day } : {}),
        ...(body.is_active !== undefined ? { is_active: body.is_active } : {}),
        ...(body.expires_at !== undefined ? { expires_at: body.expires_at ? new Date(body.expires_at) : null } : {}),
      })
      .where(target)
      .returning({
        id: apiKeys.id,
        org_id: apiKeys.org_id,
        agent_employee_id: apiKeys.agent_employee_id,
        name: apiKeys.name,
        key_prefix: apiKeys.key_prefix,
        permissions: apiKeys.permissions,
        rate_limit_per_minute: apiKeys.rate_limit_per_minute,
        rate_limit_per_day: apiKeys.rate_limit_per_day,
        last_used_at: apiKeys.last_used_at,
        request_count: apiKeys.request_count,
        is_active: keyIsOnSql,
        agent_key: isAgentKeySql,
        expires_at: apiKeys.expires_at,
        created_by: apiKeys.created_by,
        created_at: apiKeys.created_at,
        updated_at: apiKeys.updated_at,
      });
  });
  if (!changed.ok) return c.json({ error: changed.error, code: changed.code }, changed.status);
  const [updated] = changed.value;

  if (!updated) {
    return c.json({ error: 'API key not found', code: 'NOT_FOUND' }, 404);
  }

  return c.json(updated);
});

// DELETE /:id — Delete an API key
apiKeyRoutes.delete('/:id', async (c) => {
  const denied = requireOrgAdmin(c);
  if (denied) return denied;
  const user = c.get('user');
  const keyId = c.req.param('id');
  const boundTo = await keyAgent(user.org_id, keyId);

  const target = and(eq(apiKeys.id, keyId), eq(apiKeys.org_id, user.org_id),
    boundTo ? eq(apiKeys.agent_employee_id, boundTo) : isNull(apiKeys.agent_employee_id));
  const removed = await manageAgentIfBound({ userId: user.id, orgId: user.org_id, requiresOwner: false, changes: { removeKey: true } }, boundTo, async (tx, agent) => {
    if (agent) {
      const [key] = await tx.select({ hash: apiKeys.key_hash, signsIn: isAgentKeySql }).from(apiKeys).where(target);
      if (key?.signsIn) await endEmployeeKeyInTx(tx, { orgId: user.org_id, employeeId: agent.employeeId, keyHash: key.hash });
    }
    return tx.delete(apiKeys).where(target).returning({ id: apiKeys.id });
  });
  if (!removed.ok) return c.json({ error: removed.error, code: removed.code }, removed.status);
  const [deleted] = removed.value;

  if (!deleted) {
    return c.json({ error: 'API key not found', code: 'NOT_FOUND' }, 404);
  }

  return c.json({ success: true });
});
