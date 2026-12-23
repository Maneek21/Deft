import { randomUUID } from 'node:crypto';
import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { auditLog, orgMembers, orgs } from '@deft/db/schema';
import { logAuditEvent } from '../lib/audit.js';
import { db } from '../lib/db.js';
import { queueWorkspaceZone } from '../lib/event-reminders.js';
import { activeOrgMembershipWhere, OrgMembershipError, requireOrgAdminOrOwner } from '../lib/org-membership.js';
import { workspaceLogoFiles } from '../lib/uploaded-media.js';
import {
  detectWorkspaceLogo, tellWorkspaceUpdated, WORKSPACE_LOGO_MAX_BYTES, workspaceLogoAddress, workspaceLogoFilename,
  workspaceLogoResponse, workspaceNameSchema, workspaceTimezoneSchema,
} from '../lib/workspace-identity.js';
import { WorkspaceLimitError, limitResponse } from '../lib/workspace-limits.js';

/**
 * Settings, Workspace: name, logo and time zone, for owners and admins. The
 * logo itself is read by everybody in the workspace. Each change locks the
 * workspace row, writes its audit entry with it, and never touches the slug.
 */
export const workspaceRoutes = new Hono();

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Workspace = { id: string; name: string; logo_url: string | null; timezone: string };

const TIMEZONE_CHANGED = 'workspace.timezone_changed';
const columns = { id: orgs.id, name: orgs.name, logo_url: orgs.logo_url, timezone: orgs.timezone };
const fileTooLarge = (c: Context) => c.json({ error: 'The logo must be 2 MB or smaller.', code: 'FILE_TOO_LARGE' }, 413);

const updateSchema = z.strictObject({
  name: workspaceNameSchema.optional(),
  timezone: workspaceTimezoneSchema.optional(),
}).refine((change) => change.name !== undefined || change.timezone !== undefined);

/** Null for an active owner or admin, by the membership as it is now; otherwise the refusal. */
async function refusal(c: Context): Promise<Response | null> {
  const user = c.get('user');
  try {
    await requireOrgAdminOrOwner(user.org_id, user.id);
    return null;
  } catch (error) {
    return refuse(c, error);
  }
}

function refuse(c: Context, error: unknown): Response {
  if (error instanceof OrgMembershipError) return c.json({ error: error.message, code: error.code }, error.status as 403);
  throw error;
}

/**
 * Runs one change of the workspace while its row is locked, with its audit
 * entries. The person must still be an owner or admin then, and stays one
 * until it is written.
 */
async function change(orgId: string, userId: string, work: (tx: Tx, before: Workspace) => Promise<Workspace>): Promise<{ before: Workspace; after: Workspace }> {
  const done = await db.transaction(async (tx) => {
    // The membership, then the workspace: the order in which an agent is connected or renamed (lib/personal-agents.ts, lib/agent-names.ts).
    const [member] = await tx.select({ role: orgMembers.role }).from(orgMembers).where(activeOrgMembershipWhere(orgId, userId)).for('share');
    if (member?.role !== 'owner' && member?.role !== 'admin') throw new OrgMembershipError('Owner or admin role required', 'FORBIDDEN', 403);
    const [before] = await tx.select(columns).from(orgs).where(eq(orgs.id, orgId)).limit(1).for('no key update');
    if (!before) throw new Error('Org not found');
    return { before, after: await work(tx, before) };
  });
  if (done.before.name !== done.after.name || done.before.logo_url !== done.after.logo_url) await tellWorkspaceUpdated(orgId);
  return done;
}

/**
 * False while the zone is still the UTC every workspace started with: nobody
 * has changed it or said to keep it, so the page may offer another.
 */
async function timezoneChosen(reader: Pick<Tx, 'select'>, workspace: Workspace): Promise<boolean> {
  if (workspace.timezone !== 'UTC') return true;
  const [chosen] = await reader.select({ id: auditLog.id }).from(auditLog)
    .where(and(eq(auditLog.org_id, workspace.id), eq(auditLog.entity_type, 'org'), eq(auditLog.entity_id, workspace.id), eq(auditLog.action, TIMEZONE_CHANGED)))
    .limit(1);
  return Boolean(chosen);
}

/** The page's answer. */
const answer = async (c: Context, workspace: Workspace) => c.json({ ...workspace, timezone_chosen: await timezoneChosen(db, workspace) });

// GET /api/workspace
workspaceRoutes.get('/', async (c) => {
  const refused = await refusal(c);
  if (refused) return refused;
  const [workspace] = await db.select(columns).from(orgs).where(eq(orgs.id, c.get('user').org_id)).limit(1);
  if (!workspace) return c.json({ error: 'Workspace not found', code: 'NOT_FOUND' }, 404);
  return answer(c, workspace);
});

// PATCH /api/workspace: the name, the time zone, or both
workspaceRoutes.patch('/', async (c) => {
  const refused = await refusal(c);
  if (refused) return refused;
  const user = c.get('user');
  const parsed = updateSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    const field = parsed.error.issues[0]?.path[0];
    return c.json({
      error: field === 'name' ? 'Use a name of 1 to 80 characters.' : field === 'timezone' ? 'Choose a time zone from the list.' : 'Invalid input',
      code: 'VALIDATION_ERROR',
    }, 400);
  }
  const done = await change(user.org_id, user.id, async (tx, before) => {
    const next = { ...before, ...parsed.data };
    // Asking for the UTC it has says to keep it: recorded once, as a change is.
    const zoneSaid = next.timezone !== before.timezone || (parsed.data.timezone !== undefined && !await timezoneChosen(tx, before));
    if (next.name === before.name && !zoneSaid) return before;
    await tx.update(orgs).set(parsed.data).where(eq(orgs.id, before.id));
    if (next.timezone !== before.timezone) await queueWorkspaceZone(before.id, tx);
    const entry = { orgId: before.id, actorType: 'user', actorId: user.id, entityType: 'org', entityId: before.id } as const;
    if (next.name !== before.name) {
      await logAuditEvent({ ...entry, action: 'workspace.renamed', beforeState: { name: before.name }, afterState: { name: next.name } }, tx);
    }
    if (zoneSaid) {
      await logAuditEvent({ ...entry, action: TIMEZONE_CHANGED, beforeState: { timezone: before.timezone }, afterState: { timezone: next.timezone } }, tx);
    }
    return next;
  }).catch((error: unknown) => refuse(c, error));
  return done instanceof Response ? done : answer(c, done.after);
});

/** Puts `filename` (null: none) in place of the logo and deletes the file it had. */
async function replaceLogo(c: Context, filename: string | null) {
  const user = c.get('user');
  const done = await change(user.org_id, user.id, async (tx, current) => {
    const logo_url = filename && workspaceLogoAddress(filename);
    if (logo_url === current.logo_url) return current;
    await tx.update(orgs).set({ logo_url }).where(eq(orgs.id, current.id));
    await logAuditEvent({
      orgId: current.id, actorType: 'user', actorId: user.id, entityType: 'org', entityId: current.id,
      action: filename ? 'workspace.logo_changed' : 'workspace.logo_removed',
    }, tx);
    return { ...current, logo_url };
  }).catch(async (error: unknown) => {
    // The new file goes only when the workspace is known not to have it.
    const [now] = filename ? await db.select({ logo_url: orgs.logo_url }).from(orgs).where(eq(orgs.id, user.org_id)).limit(1) : [];
    if (filename && now?.logo_url !== workspaceLogoAddress(filename)) await workspaceLogoFiles.delete(filename).catch(() => undefined);
    return refuse(c, error);
  });
  if (done instanceof Response) return done;
  const { before, after } = done;
  const old = before.logo_url === after.logo_url ? null : workspaceLogoFilename(before.logo_url);
  // Nothing names the old file any more, so a failed delete shows nobody anything.
  if (old) await workspaceLogoFiles.delete(old).catch(() => console.error('[workspace] an old logo file could not be deleted'));
  return answer(c, after);
}

// POST /api/workspace/logo: multipart, field `file`
workspaceRoutes.post('/logo', async (c, next) => await refusal(c) ?? next(),
  // Room for the form around the file; the file's own size is checked below.
  bodyLimit({ maxSize: WORKSPACE_LOGO_MAX_BYTES + 16 * 1024, onError: fileTooLarge }),
  async (c) => {
    const file = (await c.req.parseBody().catch(() => ({} as Record<string, unknown>)))['file'];
    if (!(file instanceof File)) return c.json({ error: 'Choose an image file.', code: 'VALIDATION_ERROR' }, 400);
    if (file.size > WORKSPACE_LOGO_MAX_BYTES) return fileTooLarge(c);
    const bytes = Buffer.from(await file.arrayBuffer());
    const image = detectWorkspaceLogo(bytes);
    if (!image) return c.json({ error: 'Use a PNG, JPEG or WebP image.', code: 'VALIDATION_ERROR' }, 400);
    // A name of its own for every upload: a new logo has a new address, and two workspaces never share a file.
    const filename = `${randomUUID()}.${image.extension}`;
    try {
      await workspaceLogoFiles.put(filename, bytes);
    } catch (error) {
      if (error instanceof WorkspaceLimitError) return limitResponse(c, error);
      throw error;
    }
    return replaceLogo(c, filename);
  });

// DELETE /api/workspace/logo
workspaceRoutes.delete('/logo', async (c) => await refusal(c) ?? replaceLogo(c, null));

// GET /api/workspace/logo/:filename: the workspace's current logo, for everybody in it
workspaceRoutes.get('/logo/:filename', async (c) => await workspaceLogoResponse(c.get('user').org_id, c.req.param('filename'))
  ?? c.json({ error: 'Logo not found', code: 'NOT_FOUND' }, 404));
