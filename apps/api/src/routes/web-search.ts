import { Hono, type Context } from 'hono';
import { and, eq, isNotNull } from 'drizzle-orm';
import { z } from 'zod';
import { orgMembers } from '@deft/db/schema';
import { workspaceWebSearch } from '@deft/db/web-search';
import { logAuditEvent } from '../lib/audit.js';
import { db } from '../lib/db.js';
import { encrypt } from '../lib/encryption.js';
import { activeOrgMembershipWhere, OrgMembershipError, requireOrgAdminOrOwner } from '../lib/org-membership.js';
import { checkWebSearchKey, readWebSearchSettings, webSearchKeySchema } from '../lib/web-search.js';

/**
 * Settings, AI configuration, Web search: whether Defty may search the web,
 * and the workspace's Tavily key. For owners and admins. The key is tried with
 * one search before it is kept, kept encrypted, and in no answer from here.
 */
export const webSearchRoutes = new Hono();

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

const keySchema = z.strictObject({ api_key: webSearchKeySchema });
const switchSchema = z.strictObject({ enabled: z.boolean() });

const NOT_SAVED = {
  refused: { error: 'Tavily did not accept this key. Check it and try again.', code: 'KEY_REFUSED', status: 400 },
  used_up: { error: 'This key has no searches left at Tavily, so it was not saved.', code: 'KEY_USED_UP', status: 400 },
  failed: { error: 'The key could not be checked with Tavily, so it was not saved. Try again.', code: 'KEY_NOT_CHECKED', status: 502 },
} as const;

const KEY_REQUIRED = { error: 'Add a Tavily key first.', code: 'KEY_REQUIRED' } as const;
class KeyRequiredError extends Error {}

function refuse(c: Context, error: unknown): Response {
  if (error instanceof KeyRequiredError) return c.json(KEY_REQUIRED, 409);
  if (error instanceof OrgMembershipError) return c.json({ error: error.message, code: error.code }, error.status as 403);
  throw error;
}

webSearchRoutes.use('*', async (c, next) => {
  const user = c.get('user');
  try {
    await requireOrgAdminOrOwner(user.org_id, user.id);
  } catch (error) {
    return refuse(c, error);
  }
  await next();
});

/** Runs one change with its audit entry, while the person is still an owner or admin, and answers with the settings as they are then. */
async function change(c: Context, action: string, work: (tx: Tx, orgId: string) => Promise<boolean>): Promise<Response> {
  const user = c.get('user');
  try {
    await db.transaction(async (tx) => {
      const [member] = await tx.select({ role: orgMembers.role }).from(orgMembers).where(activeOrgMembershipWhere(user.org_id, user.id)).for('share');
      if (member?.role !== 'owner' && member?.role !== 'admin') throw new OrgMembershipError('Owner or admin role required', 'FORBIDDEN', 403);
      if (await work(tx, user.org_id)) {
        await logAuditEvent({ orgId: user.org_id, actorType: 'user', actorId: user.id, entityType: 'org', entityId: user.org_id, action }, tx);
      }
    });
  } catch (error) {
    return refuse(c, error);
  }
  return c.json(await readWebSearchSettings(user.org_id));
}

// GET /api/web-search
webSearchRoutes.get('/', async (c) => c.json(await readWebSearchSettings(c.get('user').org_id)));

// PUT /api/web-search/key: tries the key, keeps it and turns web search on
webSearchRoutes.put('/key', async (c) => {
  const parsed = keySchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: 'This is not a complete Tavily key. Copy it again and try once more.', code: 'VALIDATION_ERROR' }, 400);
  const checked = await checkWebSearchKey(parsed.data.api_key);
  if (checked !== 'accepted') {
    const { status, ...body } = NOT_SAVED[checked];
    return c.json(body, status);
  }
  const values = { enabled: true, api_key_encrypted: encrypt(parsed.data.api_key) };
  return change(c, 'web_search.key_saved', async (tx, orgId) => {
    await tx.insert(workspaceWebSearch).values({ org_id: orgId, ...values })
      .onConflictDoUpdate({ target: workspaceWebSearch.org_id, set: { ...values, updated_at: new Date() } });
    return true;
  });
});

// PATCH /api/web-search: on or off, with the key it has
webSearchRoutes.patch('/', async (c) => {
  const parsed = switchSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: 'Invalid input', code: 'VALIDATION_ERROR' }, 400);
  const { enabled } = parsed.data;
  if (enabled && !(await readWebSearchSettings(c.get('user').org_id)).has_key) {
    return c.json(KEY_REQUIRED, 409);
  }
  return change(c, enabled ? 'web_search.turned_on' : 'web_search.turned_off', async (tx, orgId) => {
    const changed = await tx.update(workspaceWebSearch).set({ enabled })
      .where(and(eq(workspaceWebSearch.org_id, orgId), eq(workspaceWebSearch.enabled, !enabled), isNotNull(workspaceWebSearch.api_key_encrypted)))
      .returning({ org_id: workspaceWebSearch.org_id });
    if (enabled && changed.length === 0) {
      // It was on already, or the key was deleted in between: then it stays off.
      const [row] = await tx.select({ enabled: workspaceWebSearch.enabled }).from(workspaceWebSearch).where(eq(workspaceWebSearch.org_id, orgId));
      if (!row?.enabled) throw new KeyRequiredError();
    }
    return changed.length > 0;
  });
});

// DELETE /api/web-search/key: also turns web search off
webSearchRoutes.delete('/key', async (c) => change(c, 'web_search.key_deleted', async (tx, orgId) => {
  const changed = await tx.update(workspaceWebSearch).set({ enabled: false, api_key_encrypted: null })
    .where(and(eq(workspaceWebSearch.org_id, orgId), isNotNull(workspaceWebSearch.api_key_encrypted)))
    .returning({ org_id: workspaceWebSearch.org_id });
  return changed.length > 0;
}));
