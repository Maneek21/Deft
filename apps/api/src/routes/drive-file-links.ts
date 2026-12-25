/**
 * Download links for files in drives. See lib/drive-file-links.ts.
 *
 * driveFileLinkRoutes, at /api/drive-files behind the session (edit on the
 * drive, never a guest):
 *   GET    /:id/links               the file's live links (never the token)
 *   POST   /:id/links               make one { days, version }
 *   POST   /:id/links/:linkId/copy  its address again
 *   DELETE /:id/links/:linkId       turn it off
 *
 * fileLinkAdminRoutes, at /api/file-links behind the session (owners and admins):
 *   GET    /            every live link of the workspace, to files and, with ?documents=1, to copies of documents [&after=…]
 *   PATCH  /            { enabled }
 *   DELETE /:linkId     turn one off
 *
 * createPublicFileLinkRoutes, at /api/file-links with no session
 * (SESSION_EXEMPT_ROUTES), the token in the body:
 *   POST /open          what the page shows
 *   POST /download      the bytes
 *   POST /document      a link to a copy of a document (lib/document-outside-links.ts): the page
 *   POST /document-image  one image of that copy { token, image }
 * A wrong token and a link that stopped, for any reason, get one answer.
 */
import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import { MAX_ATTACHMENT_BYTES } from '../lib/attachment-processor.js';
import {
  LINK_REFUSAL_MS, copyFileLink, createFileLink, fileLinkBytes, listFileLinks, openFileLink,
  setFileLinksEnabled, startFileLinkDownload, takePublicFileDownloadSlot, turnOffFileLink, turnOffWorkspaceFileLink,
} from '../lib/drive-file-links.js';
import { DriveFileChangedError, deliverWithRelease, openVerifiedDriveFile, storedDriveFileSize } from '../lib/drive-file-store.js';
import { driveFilesEnabled } from '../lib/drive-files-flag.js';
import { documentLinkImage, findDocumentLink, listWorkspaceLinks, openDocumentLink, turnOffWorkspaceDocumentLink } from '../lib/document-outside-links.js';
import { DocumentRefusal } from '../lib/documents.js';
import { createRateLimitClientKey } from '../lib/invite-client-ip.js';
import { requireOrgAdmin } from '../lib/org-admin-guard.js';
import { createFileLinkRateLimits, type FileLinkRateLimits } from '../middleware/rate-limit.js';
import { driveFileDownloadHeaders, failed } from './drive-files.js';

const ids = z.object({ id: z.string().min(1).max(100), linkId: z.string().min(1).max(100) });
const createBody = z.strictObject({ days: z.union([z.literal(1), z.literal(7), z.literal(30), z.literal(90)]), version: z.number().int().min(1) });
const switchBody = z.strictObject({ enabled: z.boolean() });
const tokenBody = z.object({ token: z.string() });
const imageBody = z.object({ token: z.string(), image: z.number().int().min(0).max(10_000) });
const cursor = z.string().regex(/^\d{1,16}_[A-Za-z0-9-]{1,64}$/).transform((value) => {
  const at = value.indexOf('_');
  return { micros: Number(value.slice(0, at)), id: value.slice(at + 1) };
});

const invalid = (c: Context, error: string) => c.json({ error, code: 'VALIDATION_ERROR' }, 400);
const filesOff = (c: Context) => c.json({ error: 'Not found', code: 'NOT_FOUND' }, 404);

export const driveFileLinkRoutes = new Hono();
driveFileLinkRoutes.use('/:id/links', async (c, next) => { if (!driveFilesEnabled()) return filesOff(c); await next(); });
driveFileLinkRoutes.use('/:id/links/*', async (c, next) => { if (!driveFilesEnabled()) return filesOff(c); await next(); });

driveFileLinkRoutes.get('/:id/links', async (c) => {
  c.header('Cache-Control', 'private, no-store');
  try {
    const params = ids.pick({ id: true }).safeParse(c.req.param());
    if (!params.success) return invalid(c, 'The file id is not valid');
    return c.json(await listFileLinks(c.get('user'), params.data.id));
  } catch (error) {
    return failed(c, error, 'list the links');
  }
});

driveFileLinkRoutes.post('/:id/links', async (c) => {
  c.header('Cache-Control', 'private, no-store');
  try {
    const params = ids.pick({ id: true }).safeParse(c.req.param());
    const body = createBody.safeParse(await c.req.json().catch(() => null));
    if (!params.success || !body.success) return invalid(c, 'Choose an end of 1, 7, 30 or 90 days');
    return c.json(await createFileLink(c.get('user'), params.data.id, body.data), 201);
  } catch (error) {
    return failed(c, error, 'make the link');
  }
});

driveFileLinkRoutes.post('/:id/links/:linkId/copy', async (c) => {
  c.header('Cache-Control', 'private, no-store');
  try {
    const params = ids.safeParse(c.req.param());
    if (!params.success) return invalid(c, 'The link id is not valid');
    return c.json(await copyFileLink(c.get('user'), params.data.id, params.data.linkId));
  } catch (error) {
    return failed(c, error, 'copy the link');
  }
});

driveFileLinkRoutes.delete('/:id/links/:linkId', async (c) => {
  try {
    const params = ids.safeParse(c.req.param());
    if (!params.success) return invalid(c, 'The link id is not valid');
    await turnOffFileLink(c.get('user'), params.data.id, params.data.linkId);
    return c.json({ success: true });
  } catch (error) {
    return failed(c, error, 'turn off the link');
  }
});

export const fileLinkAdminRoutes = new Hono();

fileLinkAdminRoutes.get('/', async (c) => {
  c.header('Cache-Control', 'private, no-store');
  try {
    const refused = requireOrgAdmin(c);
    if (refused) return refused;
    const after = cursor.optional().safeParse(c.req.query('after'));
    if (!after.success) return invalid(c, 'The page is not valid');
    const documents = z.literal('1').optional().safeParse(c.req.query('documents'));
    if (!documents.success) return invalid(c, 'Send documents as 1, or leave it out');
    return c.json(await listWorkspaceLinks(c.get('user'), after.data ?? null, documents.data === '1'));
  } catch (error) {
    return failed(c, error, 'list the links');
  }
});

fileLinkAdminRoutes.patch('/', async (c) => {
  try {
    const refused = requireOrgAdmin(c);
    if (refused) return refused;
    const body = switchBody.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return invalid(c, 'Send enabled as true or false');
    await setFileLinksEnabled(c.get('user'), body.data.enabled);
    return c.json({ enabled: body.data.enabled });
  } catch (error) {
    return failed(c, error, 'change the setting');
  }
});

fileLinkAdminRoutes.delete('/:linkId', async (c) => {
  try {
    const refused = requireOrgAdmin(c);
    if (refused) return refused;
    const params = ids.pick({ linkId: true }).safeParse(c.req.param());
    if (!params.success) return invalid(c, 'The link id is not valid');
    const user = c.get('user');
    // The list holds both kinds: an id of neither is not found.
    await turnOffWorkspaceDocumentLink(user, params.data.linkId).catch((error: unknown) => {
      if (error instanceof DocumentRefusal && error.status === 404) return turnOffWorkspaceFileLink(user, params.data.linkId);
      throw error;
    });
    return c.json({ success: true });
  } catch (error) {
    return failed(c, error, 'turn off the link');
  }
});

/** The one answer for a wrong token and a link that stopped, `refusalMs` after the request came. */
async function linkNotWorking(c: Context, startedAt: number, refusalMs: number): Promise<Response> {
  const left = refusalMs - (performance.now() - startedAt);
  if (left > 0) await new Promise((resolve) => setTimeout(resolve, left));
  return c.json({ error: 'This link doesn’t work any more', code: 'LINK_NOT_WORKING' }, 404);
}

/** Whether the link's bytes can be sent: within the size limit and stored whole. Open and download ask the same. */
async function bytesAreThere(file: { storage_key: string; size_bytes: number }): Promise<boolean> {
  return file.size_bytes >= 0 && file.size_bytes <= MAX_ATTACHMENT_BYTES && await storedDriveFileSize(file.storage_key) === file.size_bytes;
}

/** Only tests that are not about the time of a refusal pass another `refusalMs`. */
export function createPublicFileLinkRoutes(
  limits: FileLinkRateLimits = createFileLinkRateLimits(), clientAddress = createRateLimitClientKey(), refusalMs = LINK_REFUSAL_MS,
): Hono {
  const routes = new Hono();
  const notWorking = (c: Context, startedAt: number) => linkNotWorking(c, startedAt, refusalMs);
  const limitBody = bodyLimit({ maxSize: 4096, onError: (c) => c.json({ error: 'The request is too large', code: 'PAYLOAD_TOO_LARGE' }, 413) });

  routes.post('/open', limits.address, limitBody, async (c) => {
    const startedAt = performance.now();
    c.header('Cache-Control', 'private, no-store');
    try {
      const body = tokenBody.safeParse(await c.req.json().catch(() => null));
      if (!body.success) return invalid(c, 'Send the link’s token');
      const link = await openFileLink(body.data.token);
      // The bytes are gone: the page says so now, not after Download.
      if (!link || !(await bytesAreThere(link.file))) return await notWorking(c, startedAt);
      return c.json({
        workspace_name: link.workspace_name, file_name: link.file_name, size_bytes: link.file.size_bytes, expires_at: link.expires_at.toISOString(),
      });
    } catch (error) {
      return failed(c, error, 'open the link');
    }
  });

  routes.post('/download', limits.address, limitBody, async (c) => {
    const startedAt = performance.now();
    c.header('Cache-Control', 'private, no-store');
    let release: (() => void) | null = null;
    let handedOff = false;
    try {
      const body = tokenBody.safeParse(await c.req.json().catch(() => null));
      if (!body.success) return invalid(c, 'Send the link’s token');
      const link = await openFileLink(body.data.token);
      // Before the download is counted or takes a place.
      if (!link || !(await bytesAreThere(link.file))) return await notWorking(c, startedAt);
      const limited = limits.takeDownload(c, link.id);
      if (limited) return limited;
      release = takePublicFileDownloadSlot(await clientAddress(c));
      if (!release) {
        c.header('Retry-After', '5');
        return c.json({ error: 'Too many downloads are running. Try again in a moment.', code: 'BUSY' }, 503);
      }
      const file = await fileLinkBytes(link);
      if (!file) return await notWorking(c, startedAt);
      const signal = AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(10_000)]);
      // As the signed-in download: the bytes are checked (size and hash) before anything is sent, the decision is made after.
      const stream = await openVerifiedDriveFile(file.storage_key, file.size_bytes, file.content_sha256, signal);
      let started = false;
      try {
        signal.throwIfAborted();
        started = await startFileLinkDownload(link);
      } finally {
        if (!started) await stream.cancel().catch(() => undefined);
      }
      if (!started) return await notWorking(c, startedAt);
      const tracked = deliverWithRelease(stream, release, { signal: c.req.raw.signal });
      handedOff = true;
      return new Response(tracked, { headers: driveFileDownloadHeaders(file, link.file_name) });
    } catch (error) {
      if (error instanceof DriveFileChangedError) return await notWorking(c, startedAt);
      return failed(c, error, 'download the file');
    } finally {
      if (!handedOff) release?.();
    }
  });

  routes.post('/document', limits.address, limitBody, async (c) => {
    const startedAt = performance.now();
    c.header('Cache-Control', 'private, no-store');
    try {
      const body = tokenBody.safeParse(await c.req.json().catch(() => null));
      if (!body.success) return invalid(c, 'Send the link’s token');
      const link = await findDocumentLink(body.data.token);
      if (!link) return await notWorking(c, startedAt);
      const limited = limits.takeDownload(c, link.id);
      if (limited) return limited;
      const page = await openDocumentLink(link);
      return page ? c.json(page) : await notWorking(c, startedAt);
    } catch (error) {
      return failed(c, error, 'open the link');
    }
  });

  routes.post('/document-image', limits.images, limitBody, async (c) => {
    const startedAt = performance.now();
    c.header('Cache-Control', 'private, no-store');
    let release: (() => void) | null = null;
    let handedOff = false;
    try {
      const body = imageBody.safeParse(await c.req.json().catch(() => null));
      if (!body.success) return invalid(c, 'Send the link’s token and the image’s number');
      const image = await documentLinkImage(body.data.token, body.data.image);
      if (!image) return await notWorking(c, startedAt);
      release = takePublicFileDownloadSlot(await clientAddress(c));
      if (!release) {
        c.header('Retry-After', '1');
        return c.json({ error: 'Too many downloads are running. Try again in a moment.', code: 'BUSY' }, 503);
      }
      const signal = AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(10_000)]);
      const stream = await openVerifiedDriveFile(image.storage_key, image.size_bytes, image.content_sha256, signal);
      // Asked again after the bytes were checked: a link that stopped meanwhile gives nothing, nor does one whose copy now has another picture there.
      let works = false;
      try {
        const now = signal.aborted ? null : await documentLinkImage(body.data.token, body.data.image);
        works = now !== null && now.file_id === image.file_id && now.content_sha256 === image.content_sha256;
      } finally {
        if (!works) await stream.cancel().catch(() => undefined);
      }
      if (!works) return await notWorking(c, startedAt);
      const tracked = deliverWithRelease(stream, release, { signal: c.req.raw.signal });
      handedOff = true;
      return new Response(tracked, {
        // The type its bytes were checked to have when the copy was made, and the headers of any other download.
        headers: driveFileDownloadHeaders({ detected_mime_type: image.mime_type, processing_status: 'ready', processing_error: null, size_bytes: image.size_bytes }, 'image'),
      });
    } catch (error) {
      if (error instanceof DriveFileChangedError) return await notWorking(c, startedAt);
      return failed(c, error, 'load the image');
    } finally {
      if (!handedOff) release?.();
    }
  });

  return routes;
}
