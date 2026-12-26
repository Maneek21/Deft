// How a project is doing (lib/project-updates.ts holds the rules).
//
// GET    /api/projects/:id/updates[?cursor=] -> { updates, next_cursor, can_post, archived }, newest first
// POST   /api/projects/:id/updates { health, note? } with an optional Idempotency-Key
// PATCH  /api/projects/:id/updates/:updateId { health, note? }
// DELETE /api/projects/:id/updates/:updateId
// GET    /api/project-health -> { projects: [{ project_id, health, created_at }] }
import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { NativeMentionLimitError } from '@deft/shared';
import { withAvatars } from '../lib/avatar-address.js';
import { boundedTextIdSchema } from '../lib/input-text.js';
import { nativeCreateKey, NativeCreateError } from '../lib/native-create.js';
import {
  correctProjectUpdate, deleteProjectUpdate, postProjectUpdate, projectHealthMarks, projectUpdateSchema, projectUpdatesPage, type ProjectUpdateView,
} from '../lib/project-updates.js';
import { jsonBody } from '../lib/request-body.js';

export const projectUpdateRoutes = new Hono();
export const projectHealthRoutes = new Hono();

const actorOf = (c: Context) => { const user = c.get('user'); return { orgId: user.org_id, userId: user.id }; };
const small = bodyLimit({ maxSize: 256 * 1024, onError: (c) => c.json({ error: 'Request body is too large', code: 'VALIDATION_ERROR' }, 413) });

function idOf(c: Context, name: 'id' | 'updateId'): string {
  const parsed = boundedTextIdSchema.safeParse(c.req.param(name));
  if (!parsed.success) throw new NativeCreateError(name === 'id' ? 'Project not found' : 'Update not found', 'NOT_FOUND', 404);
  return parsed.data;
}

async function inputOf(c: Context) {
  const parsed = projectUpdateSchema.safeParse(await jsonBody(c));
  if (!parsed.success) throw new NativeCreateError('Invalid input', 'VALIDATION_ERROR', 400);
  return parsed.data;
}

const withPhotos = (c: Context, rows: ProjectUpdateView[]) => withAvatars(c, rows, 'author_id', 'author_avatar');

function failed(c: Context, error: unknown, what: string) {
  if (error instanceof NativeCreateError) return c.json({ error: error.message, code: error.code }, error.status);
  if (error instanceof NativeMentionLimitError) return c.json({ error: error.message, code: 'NATIVE_MENTION_LIMIT' }, 400);
  console.error('[project-updates] a request failed');
  return c.json({ error: `Failed to ${what}`, code: 'INTERNAL_ERROR' }, 500);
}

projectUpdateRoutes.get('/:id/updates', async (c) => {
  try {
    const raw = c.req.query('cursor');
    const cursor = raw === undefined ? undefined : boundedTextIdSchema.safeParse(raw);
    if (cursor && !cursor.success) throw new NativeCreateError('Invalid cursor', 'VALIDATION_ERROR', 400);
    const page = await projectUpdatesPage(actorOf(c), idOf(c, 'id'), cursor?.data);
    return c.json({ ...page, updates: await withPhotos(c, page.updates) });
  } catch (error) {
    return failed(c, error, 'read the updates');
  }
});

projectUpdateRoutes.post('/:id/updates', small, async (c) => {
  try {
    const key = nativeCreateKey(c.req.header('Idempotency-Key'));
    const { update, replayed } = await postProjectUpdate(actorOf(c), idOf(c, 'id'), await inputOf(c), key);
    return c.json({ update: (await withPhotos(c, [update]))[0] }, replayed ? 200 : 201);
  } catch (error) {
    return failed(c, error, 'post the update');
  }
});

projectUpdateRoutes.patch('/:id/updates/:updateId', small, async (c) => {
  try {
    const update = await correctProjectUpdate(actorOf(c), idOf(c, 'id'), idOf(c, 'updateId'), await inputOf(c));
    return c.json({ update: (await withPhotos(c, [update]))[0] });
  } catch (error) {
    return failed(c, error, 'save the update');
  }
});

projectUpdateRoutes.delete('/:id/updates/:updateId', async (c) => {
  try {
    await deleteProjectUpdate(actorOf(c), idOf(c, 'id'), idOf(c, 'updateId'));
    return c.json({ success: true });
  } catch (error) {
    return failed(c, error, 'delete the update');
  }
});

projectHealthRoutes.get('/', async (c) => {
  try {
    return c.json({ projects: await projectHealthMarks(actorOf(c)) });
  } catch (error) {
    return failed(c, error, 'read how the projects are doing');
  }
});
