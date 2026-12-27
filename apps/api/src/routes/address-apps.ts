import { Hono, type Context } from 'hono';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { addressApps } from '@deft/db/address-apps';
import { orgMembers, orgs } from '@deft/db/schema';
import { addressApp, readAppAddress } from '@deft/shared/address-apps';
import { deftAddress, deftIsOnThisComputer, deftOrigins, readAddressApps } from '../lib/address-apps.js';
import { logAuditEvent } from '../lib/audit.js';
import { db } from '../lib/db.js';
import { isHostedMode } from '../lib/hosted-mode.js';
import { activeOrgMembershipWhere, OrgMembershipError, requireActiveOrgMembership, requireOrgAdminOrOwner, type OrgRole } from '../lib/org-membership.js';
import { getIO } from '../socket.js';

/**
 * Settings, Apps, Runs on your own server: which apps at their own address
 * (@deft/shared/address-apps) the workspace added, and where each is. Every
 * member reads them, owners and admins change them. Not on a hosted install.
 * This server never asks such an address for anything: the browser does.
 */
export const addressAppRoutes = new Hono();

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

const NOT_FOUND = { error: 'Not found', code: 'NOT_FOUND' } as const;
const addressSchema = z.strictObject({ address: z.string().max(2000) });

function refuse(c: Context, error: unknown): Response {
  if (error instanceof OrgMembershipError) return c.json({ error: error.message, code: error.code }, error.status as 403);
  throw error;
}

const manages = (role: OrgRole | undefined) => role === 'owner' || role === 'admin';

/** The apps, and for whoever may add one also where Deft itself is. */
async function list(c: Context, role: OrgRole): Promise<Response> {
  return c.json({ apps: await readAddressApps(c.get('user').org_id), ...(manages(role) ? { deft: deftAddress() } : {}) });
}

addressAppRoutes.use('*', async (c, next) => {
  if (isHostedMode()) return c.json(NOT_FOUND, 404);
  await next();
});

// GET /api/address-apps
addressAppRoutes.get('/', async (c) => {
  const user = c.get('user');
  try {
    const { role } = await requireActiveOrgMembership(user.org_id, user.id);
    if (role === 'guest') throw new OrgMembershipError('Apps aren’t available to guests', 'FORBIDDEN', 403);
    return await list(c, role);
  } catch (error) {
    return refuse(c, error);
  }
});

/**
 * Runs one change of an app's row with its audit entry, while the person is still an owner or admin, and tells the
 * members. `work` gets the address there is now, and gives the one after it; the same address is no change.
 */
async function change(c: Context, id: string, work: (tx: Tx, before: string | null) => Promise<string | null>): Promise<Response> {
  const user = c.get('user');
  const orgId = user.org_id;
  try {
    const changed = await db.transaction(async (tx) => {
      const [member] = await tx.select({ role: orgMembers.role }).from(orgMembers).where(activeOrgMembershipWhere(orgId, user.id)).for('share');
      if (!manages(member?.role)) throw new OrgMembershipError('Owner or admin role required', 'FORBIDDEN', 403);
      // One change of a workspace at a time, so that each entry names the address before it.
      await tx.select({ id: orgs.id }).from(orgs).where(eq(orgs.id, orgId)).for('no key update');
      const [row] = await tx.select({ origin: addressApps.origin }).from(addressApps).where(and(eq(addressApps.org_id, orgId), eq(addressApps.app, id)));
      const before = row?.origin ?? null;
      const now = await work(tx, before);
      if (now === before) return false;
      const state = (address: string | null) => address && { app: id, address };
      await logAuditEvent({
        orgId, actorType: 'user', actorId: user.id, entityType: 'org', entityId: orgId,
        action: now ? 'address_app.saved' : 'address_app.removed', beforeState: state(before), afterState: state(now),
      }, tx);
      return true;
    });
    if (changed) getIO()?.to(`org-members:${orgId}`).emit('address-app:changed', { app: id });
  } catch (error) {
    return refuse(c, error);
  }
  return list(c, 'admin');
}

/** Before anything is read of the request: an app Deft knows, and an owner or admin. */
async function known(c: Context): Promise<{ id: string } | Response> {
  const app = addressApp(c.req.param('app') ?? '');
  const user = c.get('user');
  try {
    await requireOrgAdminOrOwner(user.org_id, user.id);
  } catch (error) {
    return refuse(c, error);
  }
  return app ? { id: app.id } : c.json(NOT_FOUND, 404);
}

// PUT /api/address-apps/:app: adds it, or gives it another address
addressAppRoutes.put('/:app', async (c) => {
  const app = await known(c);
  if (app instanceof Response) return app;
  const parsed = addressSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: 'Type the address of the app.', code: 'VALIDATION_ERROR' }, 400);
  const address = readAppAddress(parsed.data.address, { local: deftIsOnThisComputer(), taken: deftOrigins() });
  if (!address.ok) return c.json({ error: address.error, code: 'ADDRESS_REFUSED' }, 400);
  const user = c.get('user');
  return change(c, app.id, async (tx, before) => {
    if (before !== address.origin) {
      await tx.insert(addressApps).values({ org_id: user.org_id, app: app.id, origin: address.origin, created_by: user.id })
        .onConflictDoUpdate({ target: [addressApps.org_id, addressApps.app], set: { origin: address.origin, updated_at: new Date() } });
    }
    return address.origin;
  });
});

// DELETE /api/address-apps/:app: takes the row away, and nothing at the app itself
addressAppRoutes.delete('/:app', async (c) => {
  const app = await known(c);
  if (app instanceof Response) return app;
  return change(c, app.id, async (tx) => {
    await tx.delete(addressApps).where(and(eq(addressApps.org_id, c.get('user').org_id), eq(addressApps.app, app.id)));
    return null;
  });
});
