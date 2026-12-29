import { Hono, type Context } from 'hono';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { orgMembers, orgs } from '@deft/db/schema';
import { workspaceConnectedWriting } from '@deft/db/connected-writing';
import { logAuditEvent } from '../lib/audit.js';
import { readConnectedWritingSettings, workspaceWritingProvider } from '../lib/connected-writing.js';
import { db } from '../lib/db.js';
import { isHostedMode } from '../lib/hosted-mode.js';
import { activeOrgMembershipWhere, OrgMembershipError, requireOrgAdminOrOwner } from '../lib/org-membership.js';

/**
 * Settings, AI configuration, Writing for connected apps: whether an app that
 * somebody connected may ask Defty to write from a text it sends along
 * (lib/connected-writing.ts). For owners and admins, and not on hosted Deft.
 */
export const connectedWritingRoutes = new Hono();

const switchSchema = z.strictObject({ enabled: z.boolean() });

const NO_PROVIDER = 'Defty has no AI provider of this workspace\'s own yet. Add its key or its Ollama address under Providers. Under Model routing you can see which one Reason uses.';
const NOT_WITH_ANTHROPIC = 'This server adds headers of its own to what it sends to Anthropic (ANTHROPIC_CUSTOM_HEADERS), so apps cannot use Anthropic here. Choose another provider for Reason under Model routing, or ask whoever runs this server.';

class NoProviderError extends Error {}

function refuse(c: Context, error: unknown): Response {
  if (error instanceof NoProviderError) return c.json({ error: error.message, code: 'NO_PROVIDER' }, 409);
  if (error instanceof OrgMembershipError) return c.json({ error: error.message, code: error.code }, error.status as 403);
  throw error;
}

connectedWritingRoutes.use('*', async (c, next) => {
  if (isHostedMode()) return c.json({ error: 'Not found', code: 'NOT_FOUND' }, 404);
  const user = c.get('user');
  try {
    await requireOrgAdminOrOwner(user.org_id, user.id);
  } catch (error) {
    return refuse(c, error);
  }
  await next();
});

// GET /api/connected-writing
connectedWritingRoutes.get('/', async (c) => c.json(await readConnectedWritingSettings(c.get('user').org_id)));

// PATCH /api/connected-writing: on or off, with one audit entry for a true change
connectedWritingRoutes.patch('/', async (c) => {
  const parsed = switchSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: 'Invalid input', code: 'VALIDATION_ERROR' }, 400);
  const { enabled } = parsed.data;
  const user = c.get('user');
  try {
    await db.transaction(async (tx) => {
      const [member] = await tx.select({ role: orgMembers.role }).from(orgMembers).where(activeOrgMembershipWhere(user.org_id, user.id)).for('share');
      if (member?.role !== 'owner' && member?.role !== 'admin') throw new OrgMembershipError('Owner or admin role required', 'FORBIDDEN', 403);
      if (enabled) {
        const [workspace] = await tx.select({ ai_config: orgs.ai_config }).from(orgs).where(eq(orgs.id, user.org_id)).for('share');
        const provider = workspaceWritingProvider(user.org_id, workspace?.ai_config);
        if (!provider.ok) throw new NoProviderError(provider.headers ? NOT_WITH_ANTHROPIC : NO_PROVIDER);
      }
      const { org_id: orgId, enabled: isOn } = workspaceConnectedWriting;
      const changed = enabled
        ? await tx.insert(workspaceConnectedWriting).values({ org_id: user.org_id, enabled })
          .onConflictDoUpdate({ target: orgId, set: { enabled, updated_at: new Date() }, setWhere: eq(isOn, false) }).returning({ orgId })
        : await tx.update(workspaceConnectedWriting).set({ enabled }).where(and(eq(orgId, user.org_id), eq(isOn, true))).returning({ orgId });
      if (changed.length > 0) {
        await logAuditEvent({
          orgId: user.org_id, actorType: 'user', actorId: user.id, entityType: 'org', entityId: user.org_id,
          action: enabled ? 'connected_writing.turned_on' : 'connected_writing.turned_off',
        }, tx);
      }
    });
  } catch (error) {
    return refuse(c, error);
  }
  return c.json(await readConnectedWritingSettings(user.org_id));
});
