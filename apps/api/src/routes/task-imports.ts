// Importing tasks from a CSV file (lib/task-imports.ts).
import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import { boundedTextIdSchema } from '../lib/input-text.js';
import { NativeCreateError, nativeCreateKey } from '../lib/native-create.js';
import { OrgMembershipError } from '../lib/org-membership.js';
import { TASK_FILE_MAX_BYTES, TaskFileError } from '../lib/task-csv.js';
import { checkTaskImport, runTaskImport, taskImportOptionsSchema, undoableTaskImports, undoTaskImport } from '../lib/task-imports.js';

export const taskImportRoutes = new Hono();

const TOO_LARGE = { error: 'This file is larger than 5 MB. Split it and import the parts.', code: 'FILE_TOO_LARGE' } as const;
/** The file and, beside it, what was chosen for its columns and values. */
const fileLimit = bodyLimit({ maxSize: TASK_FILE_MAX_BYTES + 2 * 1024 * 1024, onError: (c) => c.json(TOO_LARGE, 413) });
const digestSchema = z.string().regex(/^[0-9a-f]{64}$/);

const actorOf = (c: Context) => { const user = c.get('user'); return { orgId: user.org_id, userId: user.id }; };

/** The form of a check or an import: `file`, and `options` as JSON. */
async function importForm(c: Context) {
  const invalid = new NativeCreateError('Invalid input', 'VALIDATION_ERROR', 400);
  const form = await c.req.parseBody().catch(() => { throw invalid; });
  const { file, options } = form;
  if (!(file instanceof File) || typeof options !== 'string') throw invalid;
  if (file.size > TASK_FILE_MAX_BYTES) throw new TaskFileError('FILE_TOO_LARGE', TOO_LARGE.error);
  let sent: unknown;
  try { sent = JSON.parse(options); } catch { throw invalid; }
  const parsed = taskImportOptionsSchema.safeParse(sent);
  if (!parsed.success) throw invalid;
  // eslint-disable-next-line no-control-regex
  const name = file.name.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 200) || 'tasks.csv';
  return { bytes: new Uint8Array(await file.arrayBuffer()), fileName: name, options: parsed.data, digest: form.digest };
}

function failed(c: Context, error: unknown, what: string) {
  if (error instanceof NativeCreateError || error instanceof OrgMembershipError || error instanceof TaskFileError) {
    return c.json({ error: error.message, code: error.code }, error.status as 400);
  }
  console.error('Failed to handle a task import');
  return c.json({ error: `Failed to ${what}`, code: 'INTERNAL_ERROR' }, 500);
}

// GET /api/task-imports — the imports of the last day this person can undo.
taskImportRoutes.get('/', async (c) => {
  try {
    return c.json({ imports: await undoableTaskImports(actorOf(c)) });
  } catch (error) {
    return failed(c, error, 'read the imports');
  }
});

// POST /api/task-imports/check { file, options } — what importing the file would make. Writes nothing.
taskImportRoutes.post('/check', fileLimit, async (c) => {
  try {
    const { bytes, options } = await importForm(c);
    return c.json(await checkTaskImport(actorOf(c), bytes, options));
  } catch (error) {
    return failed(c, error, 'check the file');
  }
});

// POST /api/task-imports { file, options, digest } with an Idempotency-Key — imports what was checked.
taskImportRoutes.post('/', fileLimit, async (c) => {
  try {
    const key = nativeCreateKey(c.req.header('Idempotency-Key'));
    const { bytes, fileName, options, digest } = await importForm(c);
    const checked = digestSchema.safeParse(digest);
    if (!key || !checked.success) return c.json({ error: 'Invalid input', code: 'VALIDATION_ERROR' }, 400);
    const { import: made, replayed } = await runTaskImport(actorOf(c), bytes, fileName, options, checked.data, key);
    return c.json({ import: made }, replayed ? 200 : 201);
  } catch (error) {
    return failed(c, error, 'import the tasks');
  }
});

// POST /api/task-imports/:id/undo — deletes what the import made and nobody changed since.
taskImportRoutes.post('/:id/undo', async (c) => {
  try {
    const id = boundedTextIdSchema.safeParse(c.req.param('id'));
    if (!id.success) return c.json({ error: 'Import not found', code: 'NOT_FOUND' }, 404);
    return c.json({ import: await undoTaskImport(actorOf(c), id.data) });
  } catch (error) {
    return failed(c, error, 'undo the import');
  }
});
