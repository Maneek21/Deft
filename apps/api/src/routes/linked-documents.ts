// A project's Docs tab and a task's linked docs (lib/linked-documents.ts
// holds the rules). Mounted at /api, behind DEFT_PROJECT_DOCS_ENABLED
// (lib/project-docs-flag.ts): off, every route but the capabilities answer
// is a 404.
//
// GET /api/linked-documents/capabilities -> { enabled }
//
// GET /api/projects/:id/documents[?cursor=] -> { linked_drives, linked,
//   next_cursor }: the drives linked to the project that the caller holds a
//   role on, and the documents linked to it that the caller can open, each
//   with the caller's role, 50 a page. A link to something the caller can't
//   open gives no row and no count.
// POST /api/projects/:id/drives { drive_id }, DELETE /api/projects/:id/drives/:driveId
// POST /api/projects/:id/documents { document_id }, DELETE /api/projects/:id/documents/:documentId
//
// GET /api/tasks/:id/documents[?cursor=] -> { linked, next_cursor }
// POST /api/tasks/:id/documents { document_id }, DELETE /api/tasks/:id/documents/:documentId
//
// Every route needs a project or a task the caller may see, which is also
// what changing one needs (PATCH /api/projects/:id, PATCH /api/tasks/:id);
// one they can't see is a 404, as one that doesn't exist. Linking and
// unlinking also need a document the caller can open, or a drive they hold a
// role on; otherwise 404, the same answer as for an id that names nothing.
// A link never gives anyone access. Each read checks its target and reads
// its rows in one read-only, repeatable-read snapshot; each write is one
// statement that checks the target and the document (or drive) together.
// DELETE takes no body.
import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { parseSharedCursor } from '../lib/chat-documents.js';
import { db } from '../lib/db.js';
import {
  canChangeTarget, linkDocument, linkProjectDrive, linkedDocuments, projectLinkedDrives, unlinkDocument, unlinkProjectDrive,
  type LinkTarget,
} from '../lib/linked-documents.js';
import { projectDocsEnabled } from '../lib/project-docs-flag.js';
import { jsonBody, noBodyOrJson } from '../lib/request-body.js';

export const linkedDocumentRoutes = new Hono();

const idSchema = z.string().trim().min(1).max(200);
const linkDocumentSchema = z.object({ document_id: idSchema }).strict();
const linkDriveSchema = z.object({ drive_id: idSchema }).strict();

const OFF = { error: 'Not found', code: 'NOT_FOUND' } as const;
const INVALID = { error: 'Invalid input', code: 'VALIDATION_ERROR' } as const;
const NO_TARGET = {
  project: { error: 'Project not found', code: 'NOT_FOUND' },
  task: { error: 'Task not found', code: 'NOT_FOUND' },
} as const;
const NO_DOCUMENT = { error: 'Document not found', code: 'NOT_FOUND' } as const;
const NO_DRIVE = { error: 'Drive not found', code: 'NOT_FOUND' } as const;
const NO_LINK = { error: 'Link not found', code: 'NOT_FOUND' } as const;

/** A 500 whose log line is fixed text, never a request value. */
function failed(c: Context, what: string) {
  console.error('[linked-documents] a request failed');
  return c.json({ error: `Failed to ${what}`, code: 'INTERNAL_ERROR' }, 500);
}

const READ_SNAPSHOT = { isolationLevel: 'repeatable read', accessMode: 'read only' } as const;

/** A path parameter; one that is missing names nothing. */
const param = (c: Context, name: string) => c.req.param(name) ?? '';

linkedDocumentRoutes.get('/linked-documents/capabilities', (c) => c.json({ enabled: projectDocsEnabled() }));

/** A page of the target's linked documents, with a project's linked drives on its first page. */
async function list(c: Context, kind: LinkTarget['kind']) {
  if (!projectDocsEnabled()) return c.json(OFF, 404);
  try {
    const user = c.get('user');
    const target: LinkTarget = { kind, id: param(c, 'id') };
    const rawCursor = c.req.query('cursor');
    const cursor = rawCursor === undefined ? null : parseSharedCursor(rawCursor);
    if (rawCursor !== undefined && !cursor) return c.json({ error: 'Invalid cursor', code: 'VALIDATION_ERROR' }, 400);
    const listed = await db.transaction(async (tx) => {
      if (!(await canChangeTarget(tx, user.id, user.org_id, target))) return null;
      const page = await linkedDocuments(tx, user.id, user.org_id, target, cursor);
      if (kind !== 'project') return page;
      return { linked_drives: await projectLinkedDrives(tx, user.id, user.org_id, target.id), ...page };
    }, READ_SNAPSHOT);
    if (!listed) return c.json(NO_TARGET[kind], 404);
    return c.json(listed);
  } catch {
    return failed(c, 'list the linked documents');
  }
}

async function link(c: Context, kind: LinkTarget['kind']) {
  if (!projectDocsEnabled()) return c.json(OFF, 404);
  try {
    const user = c.get('user');
    const parsed = linkDocumentSchema.safeParse(await jsonBody(c));
    if (!parsed.success) return c.json(INVALID, 400);
    const outcome = await linkDocument(db, user.id, user.org_id, { kind, id: param(c, 'id') }, parsed.data.document_id);
    if (outcome === 'no-target') return c.json(NO_TARGET[kind], 404);
    if (outcome === 'no-resource') return c.json(NO_DOCUMENT, 404);
    return c.json({ success: true });
  } catch {
    return failed(c, 'link the document');
  }
}

async function unlink(c: Context, kind: LinkTarget['kind']) {
  if (!projectDocsEnabled()) return c.json(OFF, 404);
  try {
    const user = c.get('user');
    if (!(await noBodyOrJson(c))) return c.json(INVALID, 400);
    const outcome = await unlinkDocument(db, user.id, user.org_id, { kind, id: param(c, 'id') }, param(c, 'documentId'));
    if (outcome === 'no-target') return c.json(NO_TARGET[kind], 404);
    if (outcome === 'no-resource') return c.json(NO_LINK, 404);
    return c.json({ success: true });
  } catch {
    return failed(c, 'unlink the document');
  }
}

linkedDocumentRoutes.get('/projects/:id/documents', (c) => list(c, 'project'));
linkedDocumentRoutes.post('/projects/:id/documents', (c) => link(c, 'project'));
linkedDocumentRoutes.delete('/projects/:id/documents/:documentId', (c) => unlink(c, 'project'));

linkedDocumentRoutes.get('/tasks/:id/documents', (c) => list(c, 'task'));
linkedDocumentRoutes.post('/tasks/:id/documents', (c) => link(c, 'task'));
linkedDocumentRoutes.delete('/tasks/:id/documents/:documentId', (c) => unlink(c, 'task'));

// POST /api/projects/:id/drives { drive_id }: view on the drive is enough, since the link gives nobody anything.
linkedDocumentRoutes.post('/projects/:id/drives', async (c) => {
  if (!projectDocsEnabled()) return c.json(OFF, 404);
  try {
    const user = c.get('user');
    const parsed = linkDriveSchema.safeParse(await jsonBody(c));
    if (!parsed.success) return c.json(INVALID, 400);
    const outcome = await linkProjectDrive(db, user.id, user.org_id, c.req.param('id'), parsed.data.drive_id);
    if (outcome === 'no-target') return c.json(NO_TARGET.project, 404);
    if (outcome === 'no-resource') return c.json(NO_DRIVE, 404);
    return c.json({ success: true });
  } catch {
    return failed(c, 'link the drive');
  }
});

// DELETE /api/projects/:id/drives/:driveId
linkedDocumentRoutes.delete('/projects/:id/drives/:driveId', async (c) => {
  if (!projectDocsEnabled()) return c.json(OFF, 404);
  try {
    const user = c.get('user');
    if (!(await noBodyOrJson(c))) return c.json(INVALID, 400);
    const outcome = await unlinkProjectDrive(db, user.id, user.org_id, c.req.param('id'), c.req.param('driveId'));
    if (outcome === 'no-target') return c.json(NO_TARGET.project, 404);
    if (outcome === 'no-resource') return c.json(NO_LINK, 404);
    return c.json({ success: true });
  } catch {
    return failed(c, 'unlink the drive');
  }
});
