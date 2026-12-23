/**
 * "Download your data", at /api/member-exports behind the session. See
 * lib/member-exports.ts. Owners, admins and members, each their own only:
 *   GET    /              what the page shows
 *   POST   /              ask for a file
 *   POST   /:id/pass      a pass for one download, for a minute
 *   DELETE /:id           delete it
 * Owners and admins:
 *   GET    /setting       whether the workspace has it switched on
 *   PUT    /setting       { enabled }
 *
 * memberExportDownloadRoutes, at the same address with no session
 * (SESSION_EXEMPT_ROUTES), so the browser saves the file itself:
 *   POST   /download      a form with the pass; the bytes
 */
import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import {
  askForMemberExport, deleteMemberExport, MemberExportRefusal, memberExportPage, memberExportsEnabled, openMemberExport,
  passForMemberExport, setMemberExportsEnabled,
} from '../lib/member-exports.js';
import { requireOrgAdmin } from '../lib/org-admin-guard.js';
import { corsAllowedWebOrigins } from '../lib/web-origins.js';

const idSchema = z.uuid();
const passSchema = z.object({ pass: z.string().regex(/^[A-Za-z0-9_-]{43}$/) });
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

// Only the form below downloads.
memberExportRoutes.all('/download', (c) => {
  c.header('Allow', 'POST');
  return c.json({ error: 'Send the pass with POST', code: 'METHOD_NOT_ALLOWED' }, 405);
});

memberExportRoutes.post('/:id/pass', async (c) => {
  try {
    const id = idSchema.safeParse(c.req.param('id'));
    if (!id.success) return c.json({ error: 'Download not found', code: 'NOT_FOUND' }, 404);
    return c.json(await passForMemberExport(c.get('user'), id.data));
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

export const memberExportDownloadRoutes = new Hono();

memberExportDownloadRoutes.post('/download', bodyLimit({
  maxSize: 1024, onError: (c) => c.json({ error: 'The request is too large', code: 'PAYLOAD_TOO_LARGE' }, 413),
}), async (c) => {
  c.header('Cache-Control', 'private, no-store');
  try {
    const form = passSchema.safeParse(await c.req.parseBody().catch(() => null));
    if (!form.success) return c.json({ error: 'Send the pass', code: 'VALIDATION_ERROR' }, 400);
    const file = await openMemberExport(form.data.pass, c.req.raw.signal);
    return new Response(file.body, {
      headers: {
        'Content-Type': 'application/zip', 'Content-Length': String(file.size), 'Content-Disposition': `attachment; filename="${file.name}"`,
        'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff',
        // The page opens this answer in a hidden frame; only Deft's own pages can.
        'Content-Security-Policy': `default-src 'none'; frame-ancestors ${corsAllowedWebOrigins().join(' ') || "'none'"}`,
      },
    });
  } catch (error) {
    return failed(c, error);
  }
});
