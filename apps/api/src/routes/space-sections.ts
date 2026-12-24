// A person's own sections for their channels (lib/space-sections.ts).
import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { z } from 'zod';
import { boundedTextIdSchema } from '../lib/input-text.js';
import { logRouteFailure } from '../lib/log-metadata.js';
import { jsonBody } from '../lib/request-body.js';
import {
  createSectionSchema, createSpaceSection, deleteSpaceSection, listSpaceSections, orderSectionsSchema, orderSpaceSections, placeChannel,
  placeChannelSchema, SpaceSectionError, updateSectionSchema, updateSpaceSection,
} from '../lib/space-sections.js';
import { emitToUser } from '../socket.js';

export const spaceSectionRoutes = new Hono();

spaceSectionRoutes.use('*', bodyLimit({ maxSize: 16 * 1024, onError: (c) => c.json({ error: 'Request body is too large', code: 'VALIDATION_ERROR' }, 413) }));

const ownerOf = (c: Context) => { const user = c.get('user'); return { orgId: user.org_id, userId: user.id }; };

/** The body as `schema` reads it, or null when it does not fit. */
async function read<T extends z.ZodType>(c: Context, schema: T): Promise<z.infer<T> | null> {
  const parsed = schema.safeParse(await jsonBody(c));
  return parsed.success ? parsed.data : null;
}
const invalid = (c: Context) => c.json({ error: 'Invalid input', code: 'VALIDATION_ERROR' }, 400);

/** The id in the address: one the database can't hold belongs to nothing. */
function idOf(c: Context, name: 'id' | 'spaceId'): string {
  const parsed = boundedTextIdSchema.safeParse(c.req.param(name));
  if (!parsed.success) throw new SpaceSectionError(name === 'id' ? 'Section not found' : 'Channel not found', 'NOT_FOUND', 404);
  return parsed.data;
}

/** After a change: the person's open pages read their sections again. Only the workspace is named. */
function tellOwner({ orgId, userId }: ReturnType<typeof ownerOf>) {
  try {
    emitToUser(orgId, userId, 'space_sections:changed', { org_id: orgId });
  } catch {
    console.error('[space-sections] a change could not be told to the open pages');
  }
}

spaceSectionRoutes.onError((error, c) => {
  if (error instanceof SpaceSectionError) return c.json({ error: error.message, code: error.code }, error.status);
  console.error('[space-sections]', logRouteFailure(c.req.method, undefined, error));
  return c.json({ error: 'Could not save your sections', code: 'INTERNAL_ERROR' }, 500);
});

// `live`: a page is told of changes, so it need not ask again whenever it is looked at.
spaceSectionRoutes.get('/', async (c) => c.json({ sections: await listSpaceSections(ownerOf(c)), live: true }));

spaceSectionRoutes.post('/', async (c) => {
  const input = await read(c, createSectionSchema);
  if (!input) return invalid(c);
  const section = await createSpaceSection(ownerOf(c), input);
  tellOwner(ownerOf(c));
  return c.json({ section }, 201);
});

spaceSectionRoutes.put('/order', async (c) => {
  const input = await read(c, orderSectionsSchema);
  if (!input) return invalid(c);
  await orderSpaceSections(ownerOf(c), input.ids);
  tellOwner(ownerOf(c));
  return c.json({ ok: true });
});

spaceSectionRoutes.put('/channels/:spaceId', async (c) => {
  const input = await read(c, placeChannelSchema);
  if (!input) return invalid(c);
  await placeChannel(ownerOf(c), idOf(c, 'spaceId'), input.section_id);
  tellOwner(ownerOf(c));
  return c.json({ ok: true });
});

spaceSectionRoutes.patch('/:id', async (c) => {
  const input = await read(c, updateSectionSchema);
  if (!input) return invalid(c);
  await updateSpaceSection(ownerOf(c), idOf(c, 'id'), input);
  tellOwner(ownerOf(c));
  return c.json({ ok: true });
});

spaceSectionRoutes.delete('/:id', async (c) => {
  await deleteSpaceSection(ownerOf(c), idOf(c, 'id'));
  tellOwner(ownerOf(c));
  return c.json({ ok: true });
});
