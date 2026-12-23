/**
 * "Download your data", at /api/member-exports behind the session. See
 * lib/member-exports.ts. Owners, admins and members, each their own only:
 *   GET    /              what the page shows
 *   POST   /              ask for a file
 *   GET    /:id/download  its bytes
 *   DELETE /:id           delete it
 * Owners and admins:
 *   GET    /setting       whether the workspace has it switched on
 *   PUT    /setting       { enabled }
 */
import { Hono, type Context } from 'hono';
import { z } from 'zod';
import {
  askForMemberExport, deleteMemberExport, MemberExportRefusal, memberExportPage, memberExportsEnabled, openMemberExport, setMemberExportsEnabled,
} from '../lib/member-exports.js';
import { requireOrgAdmin } from '../lib/org-admin-guard.js';

const idSchema = z.uuid();
const settingSchema = z.strictObject({ enabled: z.boolean() });

export const memberExportRoutes = new Hono();

function failed(c: Context, error: unknown): Response {
  if (error instanceof MemberExportRefusal) return c.json({ error: error.message, code: error.code }, error.status);
  console.error('[member-exports] a request failed');
  return c.json({ error: 'The server could not do it. Try again.', code: 'INTERNAL_ERROR' }, 500);
}

memberExportRoutes.use('*', async (c, next) => {
  c.header('Cache-Control', 'private, no-store');
  await next();
});

memberExportRoutes.get('/', async (c) => {
  try {
    return c.json(await memberExportPage(c.get('user')));
  } catch (error) {
    return failed(c, error);
  }
});

memberExportRoutes.post('/', async (c) => {
  try {
    return c.json(await askForMemberExport(c.get('user')), 202);
  } catch (error) {
    return failed(c, error);
  }
});

memberExportRoutes.get('/setting', async (c) => {
  const refused = requireOrgAdmin(c);
  if (refused) return refused;
  try {
    return c.json({ enabled: await memberExportsEnabled(c.get('user').org_id) });
  } catch (error) {
    return failed(c, error);
  }
});

memberExportRoutes.put('/setting', async (c) => {
  const refused = requireOrgAdmin(c);
  if (refused) return refused;
  try {
    const body = settingSchema.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: 'Send enabled as true or false', code: 'VALIDATION_ERROR' }, 400);
    await setMemberExportsEnabled(c.get('user'), body.data.enabled);
    return c.json({ enabled: body.data.enabled });
  } catch (error) {
    return failed(c, error);
  }
});

memberExportRoutes.get('/:id/download', async (c) => {
  try {
    const id = idSchema.safeParse(c.req.param('id'));
    if (!id.success) return c.json({ error: 'Download not found', code: 'NOT_FOUND' }, 404);
    const file = await openMemberExport(c.get('user'), id.data, c.req.raw.signal);
    return new Response(file.body, {
      headers: {
        'Content-Type': 'application/zip', 'Content-Length': String(file.size), 'Content-Disposition': `attachment; filename="${file.name}"`,
        'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff',
      },
    });
  } catch (error) {
    return failed(c, error);
  }
});

memberExportRoutes.delete('/:id', async (c) => {
  try {
    const id = idSchema.safeParse(c.req.param('id'));
    if (!id.success) return c.json({ error: 'Download not found', code: 'NOT_FOUND' }, 404);
    await deleteMemberExport(c.get('user'), id.data);
    return c.json({ success: true });
  } catch (error) {
    return failed(c, error);
  }
});
