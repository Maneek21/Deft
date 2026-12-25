// Folders in drives (spec 5.1; plan Task F5). Folders only organise and carry
// no access of their own: creating, changing and deleting one needs edit on
// its drive, and a drive the caller can't see is a 404. Deleting a folder
// moves its contents up to its parent folder, or to the drive root; sending
// it to the trash takes them along, and a restore brings all of it back. DELETE
// takes no body: a malformed one is a 400 before anything changes. The rules
// and the lock order are in lib/documents.ts.
import { Hono, type Context } from 'hono';
import { z } from 'zod';
import type { DocFolderRow } from '@deft/db/documents';
import { db } from '../lib/db.js';
import { workingDocumentLinkIds } from '../lib/document-outside-rule.js';
import { createFolder, deleteFolder, DocumentRefusal, folderContents, restoreFolder, trashFolder, updateFolder } from '../lib/documents.js';
import { fileHasWorkingLink } from '../lib/drive-file-links.js';
import { jsonBody, noBodyOrJson } from '../lib/request-body.js';

export const docFolderRoutes = new Hono();

const idSchema = z.string().trim().min(1).max(200);
const nameSchema = z.string().trim().min(1).max(200);
const createSchema = z.object({
  drive_id: idSchema,
  parent_folder_id: idSchema.nullable().optional(),
  name: nameSchema,
});
const updateSchema = z.object({
  name: nameSchema.optional(),
  parent_folder_id: idSchema.nullable().optional(),
  position: z.number().finite().optional(),
}).strict();

function invalid(c: Context) {
  return c.json({ error: 'Invalid input', code: 'VALIDATION_ERROR' }, 400);
}

/** A refusal from lib/documents.ts, or a 500 whose log line is fixed text, never a request value. */
function failed(c: Context, error: unknown, what: string) {
  if (error instanceof DocumentRefusal) return c.json({ error: error.message, code: error.code }, error.status);
  console.error('[doc-folders] a folder request failed');
  return c.json({ error: `Failed to ${what}`, code: 'INTERNAL_ERROR' }, 500);
}

function folderShape(row: DocFolderRow) {
  return {
    id: row.id,
    drive_id: row.drive_id,
    parent_folder_id: row.parent_folder_id,
    name: row.name,
    position: row.position,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

// POST /api/doc-folders { drive_id, parent_folder_id?, name } (needs edit on the drive).
docFolderRoutes.post('/', async (c) => {
  try {
    const user = c.get('user');
    const parsed = createSchema.safeParse(await jsonBody(c));
    if (!parsed.success) return invalid(c);
    const folder = await createFolder({
      orgId: user.org_id, userId: user.id, driveId: parsed.data.drive_id, parentFolderId: parsed.data.parent_folder_id, name: parsed.data.name,
    });
    return c.json({ folder: folderShape(folder) }, 201);
  } catch (error) {
    return failed(c, error, 'create the folder');
  }
});

// PATCH /api/doc-folders/:id { name?, parent_folder_id?, position? } (needs edit on the drive).
docFolderRoutes.patch('/:id', async (c) => {
  try {
    const user = c.get('user');
    const parsed = updateSchema.safeParse(await jsonBody(c));
    if (!parsed.success) return invalid(c);
    const folder = await updateFolder({
      orgId: user.org_id, userId: user.id, folderId: c.req.param('id'), name: parsed.data.name,
      parentFolderId: parsed.data.parent_folder_id, position: parsed.data.position,
    });
    return c.json({ folder: folderShape(folder) });
  } catch (error) {
    return failed(c, error, 'update the folder');
  }
});

// DELETE /api/doc-folders/:id (needs edit on the drive).
docFolderRoutes.delete('/:id', async (c) => {
  try {
    const user = c.get('user');
    if (!(await noBodyOrJson(c))) return invalid(c);
    await deleteFolder({ orgId: user.org_id, userId: user.id, folderId: c.req.param('id') });
    return c.json({ success: true });
  } catch (error) {
    return failed(c, error, 'delete the folder');
  }
});

// GET /api/doc-folders/:id/contents (needs edit on the drive): what is inside, at every depth, and the chats it concerns.
docFolderRoutes.get('/:id/contents', async (c) => {
  try {
    const user = c.get('user');
    return c.json(await folderContents({ orgId: user.org_id, userId: user.id, folderId: c.req.param('id') }));
  } catch (error) {
    return failed(c, error, 'read the folder');
  }
});

// POST /api/doc-folders/:id/trash (needs edit on the drive): the folder and everything in it go to the drive's trash.
docFolderRoutes.post('/:id/trash', async (c) => {
  try {
    const user = c.get('user');
    if (!(await noBodyOrJson(c))) return invalid(c);
    return c.json({ contents: await trashFolder({ orgId: user.org_id, userId: user.id, folderId: c.req.param('id') }) });
  } catch (error) {
    return failed(c, error, 'delete the folder');
  }
});

// POST /api/doc-folders/:id/restore (needs edit on the drive): the folder and everything deleted with it come back.
// `links_work_again`: people without an account can open something in it again through its links.
docFolderRoutes.post('/:id/restore', async (c) => {
  try {
    const user = c.get('user');
    if (!(await noBodyOrJson(c))) return invalid(c);
    const { documentIds, fileIds } = await restoreFolder({ orgId: user.org_id, userId: user.id, folderId: c.req.param('id') });
    // The restore has committed: failing to ask never makes it fail.
    const linksWorkAgain = await (async () => {
      if ((await workingDocumentLinkIds(db, user.org_id, documentIds)).length > 0) return true;
      for (const id of fileIds) if (await fileHasWorkingLink(user.org_id, id)) return true;
      return false;
    })().catch(() => false);
    return c.json({ success: true, links_work_again: linksWorkAgain });
  } catch (error) {
    return failed(c, error, 'restore the folder');
  }
});
