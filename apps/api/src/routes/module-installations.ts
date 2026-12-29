import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { deleteApp, getAppDeletion, listDeletedApps, restoreApp } from '../lib/module-deletion.js';
import { ModuleError } from '../lib/module-errors.js';
import { moduleFailure, moduleManagerFromContext } from './modules.js';

/** Deleting an app and bringing it back, for owners and admins. An app is named by its installation id, never by its slug. */
export const moduleInstallationRoutes = new Hono();

const deleteBodySchema = z.strictObject({ typed_name: z.string().max(1_000), active_version_id: z.string().max(200).nullable() });

function installationId(c: Context): string {
  const id = c.req.param('id');
  if (!id || !/^[\w-]{1,200}$/.test(id)) throw new ModuleError('App not found', 'MODULE_NOT_FOUND', 404);
  return id;
}

moduleInstallationRoutes.get('/deleted', async (c) => {
  try {
    return c.json({ deleted_apps: await listDeletedApps(moduleManagerFromContext(c)) });
  } catch (error) {
    return moduleFailure(c, error);
  }
});

moduleInstallationRoutes.get('/:id/deletion', async (c) => {
  try {
    return c.json(await getAppDeletion(moduleManagerFromContext(c), installationId(c)));
  } catch (error) {
    return moduleFailure(c, error);
  }
});

moduleInstallationRoutes.post('/:id/delete', async (c) => {
  try {
    const actor = moduleManagerFromContext(c), id = installationId(c);
    const body = deleteBodySchema.parse(await c.req.json().catch(() => null));
    return c.json({ deleted_app: await deleteApp(actor, id, body) });
  } catch (error) {
    return moduleFailure(c, error);
  }
});

moduleInstallationRoutes.post('/:id/restore', async (c) => {
  try {
    return c.json({ installation: await restoreApp(moduleManagerFromContext(c), installationId(c)) });
  } catch (error) {
    return moduleFailure(c, error);
  }
});
