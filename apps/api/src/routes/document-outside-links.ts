/**
 * Links to a copy of a document, at /api/documents/:id/outside-links behind
 * the session (edit on the document, never a guest). See
 * lib/document-outside-links.ts.
 *   GET    /                 the document's live links (never the token)
 *   POST   /preview          the page as someone outside would see it, what was left out, and its fingerprint
 *   POST   /                 make one { days, fingerprint }
 *   PUT    /:linkId/copy     put the previewed copy in place of the link's { fingerprint }
 *   POST   /:linkId/copy     its address again
 *   DELETE /:linkId          turn it off
 * Owners and admins see and turn off the workspace's links, and opening one
 * needs no session: both are with the file links' (routes/drive-file-links.ts).
 */
import { Hono, type Context } from 'hono';
import { z } from 'zod';
import {
  copyDocumentLink, createDocumentLink, listDocumentLinks, previewDocumentCopy, turnOffDocumentLink, updateDocumentLinkCopy,
} from '../lib/document-outside-links.js';
import { DocumentRefusal } from '../lib/documents.js';
import { ImpexBusyError } from '../lib/impex-admission.js';
import { noBodyOrJson } from '../lib/request-body.js';
import { failed as failedFile } from './drive-files.js';

const params = z.object({ id: z.string().min(1).max(200), linkId: z.string().min(1).max(100) });
const fingerprint = z.string().regex(/^[0-9a-f]{64}$/);
const createBody = z.strictObject({ days: z.union([z.literal(1), z.literal(7), z.literal(30), z.literal(90)]), fingerprint });
const updateBody = z.strictObject({ fingerprint });

const invalid = (c: Context, error: string) => c.json({ error, code: 'VALIDATION_ERROR' }, 400);

function failed(c: Context, error: unknown, what: string): Response {
  if (error instanceof DocumentRefusal) return c.json({ error: error.message, code: error.code }, error.status);
  if (error instanceof ImpexBusyError) {
    c.header('Retry-After', String(error.retryAfterSeconds));
    return c.json({ error: 'Too much is running right now. Try again in a moment.', code: error.code }, error.status);
  }
  return failedFile(c, error, what);
}

/** The address the caller's browser has the app at (none outside a browser). */
const webOrigin = (c: Context) => c.req.header('origin');

export const documentOutsideLinkRoutes = new Hono();
documentOutsideLinkRoutes.use('*', async (c, next) => { c.header('Cache-Control', 'private, no-store'); await next(); });

documentOutsideLinkRoutes.get('/', async (c) => {
  try {
    const at = params.pick({ id: true }).safeParse(c.req.param());
    if (!at.success) return invalid(c, 'The document id is not valid');
    return c.json(await listDocumentLinks(c.get('user'), at.data.id));
  } catch (error) {
    return failed(c, error, 'list the links');
  }
});

documentOutsideLinkRoutes.post('/preview', async (c) => {
  try {
    const at = params.pick({ id: true }).safeParse(c.req.param());
    if (!at.success || !(await noBodyOrJson(c))) return invalid(c, 'The document id is not valid');
    return c.json(await previewDocumentCopy(c.get('user'), at.data.id, webOrigin(c)));
  } catch (error) {
    return failed(c, error, 'make the preview');
  }
});

documentOutsideLinkRoutes.post('/', async (c) => {
  try {
    const at = params.pick({ id: true }).safeParse(c.req.param());
    const body = createBody.safeParse(await c.req.json().catch(() => null));
    if (!at.success || !body.success) return invalid(c, 'Look at the preview, and choose an end of 1, 7, 30 or 90 days');
    return c.json(await createDocumentLink(c.get('user'), at.data.id, body.data, webOrigin(c)), 201);
  } catch (error) {
    return failed(c, error, 'make the link');
  }
});

documentOutsideLinkRoutes.put('/:linkId/copy', async (c) => {
  try {
    const at = params.safeParse(c.req.param());
    const body = updateBody.safeParse(await c.req.json().catch(() => null));
    if (!at.success || !body.success) return invalid(c, 'Look at the preview first');
    await updateDocumentLinkCopy(c.get('user'), at.data.id, at.data.linkId, body.data.fingerprint, webOrigin(c));
    return c.json({ success: true });
  } catch (error) {
    return failed(c, error, 'update the copy');
  }
});

documentOutsideLinkRoutes.post('/:linkId/copy', async (c) => {
  try {
    const at = params.safeParse(c.req.param());
    if (!at.success) return invalid(c, 'The link id is not valid');
    return c.json(await copyDocumentLink(c.get('user'), at.data.id, at.data.linkId));
  } catch (error) {
    return failed(c, error, 'copy the link');
  }
});

documentOutsideLinkRoutes.delete('/:linkId', async (c) => {
  try {
    const at = params.safeParse(c.req.param());
    if (!at.success) return invalid(c, 'The link id is not valid');
    await turnOffDocumentLink(c.get('user'), at.data.id, at.data.linkId);
    return c.json({ success: true });
  } catch (error) {
    return failed(c, error, 'turn off the link');
  }
});
