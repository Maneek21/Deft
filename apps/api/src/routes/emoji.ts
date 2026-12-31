import { Hono } from 'hono';
import { eq, and } from 'drizzle-orm';
import { db } from '../lib/db.js';
import { customEmoji } from '@deft/db/schema';
import { randomUUID } from 'node:crypto';
import { WorkspaceLimitError, limitResponse } from '../lib/workspace-limits.js';
import { emojiFiles } from '../lib/uploaded-media.js';

import { detectEmojiImage, emojiStoredFilename, inspectEmojiImage } from '../lib/emoji-image.js';
import { getActiveOrgMembership } from '../lib/org-membership.js';
import { peopleViewer } from '../lib/people-visibility.js';

export const emojiFileRoutes = new Hono();
export const emojiRoutes = new Hono();

const NAME_REGEX = /^[a-zA-Z0-9_]+$/;
const MAX_SIZE = 256 * 1024; // 256KB

// GET /api/emoji — list all custom emoji for org. Custom emoji belong to no room,
// so guests receive an empty list and cannot load custom emoji files.
emojiRoutes.get('/', async (c) => {
  c.header('Cache-Control', 'private, no-store');
  const user = c.get('user');
  if ((await peopleViewer(user.org_id, user.id)).guest) return c.json([]);

  const emoji = await db.select()
    .from(customEmoji)
    .where(eq(customEmoji.org_id, user.org_id));

  return c.json(emoji);
});

// POST /api/emoji — upload custom emoji (multipart: name + file)
emojiRoutes.post('/', async (c) => {
  const user = c.get('user');
  const membership = await getActiveOrgMembership(user.org_id, user.id);
  if (!membership || membership.role === 'guest') {
    return c.json({ error: 'Guests cannot upload custom emoji', code: 'FORBIDDEN' }, 403);
  }
  const body = await c.req.parseBody();

  const name = body['name'];
  const file = body['file'];

  if (!name || typeof name !== 'string') {
    return c.json({ error: 'name is required', code: 'VALIDATION_ERROR' }, 400);
  }

  if (!NAME_REGEX.test(name)) {
    return c.json({ error: 'Name must be alphanumeric and underscores only', code: 'VALIDATION_ERROR' }, 400);
  }

  if (!file || typeof file === 'string') {
    return c.json({ error: 'Image file is required', code: 'VALIDATION_ERROR' }, 400);
  }

  if (file.size > MAX_SIZE) {
    return c.json({ error: 'Image must be under 256KB', code: 'FILE_TOO_LARGE' }, 400);
  }

  const buffer = Buffer.from(await file.arrayBuffer());
  const image = inspectEmojiImage(buffer);
  if (!image.ok) {
    if (image.reason === 'dimensions') {
      return c.json({ error: 'Image must be 1024 by 1024 pixels or smaller', code: 'VALIDATION_ERROR' }, 400);
    }
    if (image.reason === 'frames') {
      return c.json({ error: 'Animated image has too many frames for its size', code: 'VALIDATION_ERROR' }, 400);
    }
    return c.json({ error: 'Use a PNG, JPEG, GIF or WebP image', code: 'VALIDATION_ERROR' }, 400);
  }

  // Check name uniqueness within org
  const [existing] = await db.select({ id: customEmoji.id })
    .from(customEmoji)
    .where(and(eq(customEmoji.org_id, user.org_id), eq(customEmoji.name, name)))
    .limit(1);

  if (existing) {
    return c.json({ error: 'Emoji name already taken', code: 'NAME_TAKEN' }, 409);
  }

  // Save file

  const filename = `${randomUUID()}.${image.extension}`;
  // The hosted storage limit applies (file-store.ts put).
  try {
    await emojiFiles.put(filename, buffer);
  } catch (error) {
    if (error instanceof WorkspaceLimitError) return limitResponse(c, error);
    throw error;
  }

  const imageUrl = `/api/files/emoji/${filename}`;

  const [emoji] = await db.insert(customEmoji).values({
    org_id: user.org_id,
    name,
    image_url: imageUrl,
    uploaded_by: user.id,
  }).returning();

  return c.json(emoji, 201);
});

// DELETE /api/emoji/:id — delete (creator or admin only)
emojiRoutes.delete('/:id', async (c) => {
  const user = c.get('user');
  const id = c.req.param('id');

  // Check ownership
  const [emoji] = await db.select()
    .from(customEmoji)
    .where(and(eq(customEmoji.id, id), eq(customEmoji.org_id, user.org_id)))
    .limit(1);

  if (!emoji) {
    return c.json({ error: 'Emoji not found', code: 'NOT_FOUND' }, 404);
  }

  const membership = await getActiveOrgMembership(user.org_id, user.id);
  const canModerate = membership?.role === 'owner' || membership?.role === 'admin';
  // A guest is not told that there is such an emoji.
  if (membership?.role === 'guest' && emoji.uploaded_by !== user.id) return c.json({ error: 'Emoji not found', code: 'NOT_FOUND' }, 404);
  if (!membership || (emoji.uploaded_by !== user.id && !canModerate)) {
    return c.json({ error: 'Only the creator, an owner, or an admin can delete this emoji', code: 'FORBIDDEN' }, 403);
  }

  await db.delete(customEmoji)
    .where(eq(customEmoji.id, id));

  const filename = emojiStoredFilename(emoji.image_url);
  if (filename) await emojiFiles.delete(filename).catch(() => undefined);

  return c.json({ success: true });
});


// Mounted behind the same current web-session/membership auth as other file routes.
// Guests receive 404 here, matching the empty list returned by GET /api/emoji.
emojiFileRoutes.get('/:filename', async c => {
  c.header('Cache-Control', 'private, no-store');
  const user = c.get('user');
  if ((await peopleViewer(user.org_id, user.id)).guest) {
    return c.json({ error: 'Emoji not found', code: 'NOT_FOUND' }, 404);
  }
  const [emoji] = await db.select().from(customEmoji).where(and(
    eq(customEmoji.org_id, user.org_id),
    eq(customEmoji.image_url, `/api/files/emoji/${c.req.param('filename')}`),
  )).limit(1);
  const filename = emoji && emojiStoredFilename(emoji.image_url);
  if (!filename) return c.json({ error: 'Emoji not found', code: 'NOT_FOUND' }, 404);
  try {
    const data = await emojiFiles.get(filename);
    const image = detectEmojiImage(data);
    if (!image || data.length > MAX_SIZE) return c.json({ error: 'Emoji not found', code: 'NOT_FOUND' }, 404);
    return new Response(new Uint8Array(data), { headers: {
      'Content-Type': image.contentType,
      'Content-Disposition': `inline; filename="emoji.${image.extension}"`,
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'Cache-Control': 'private, no-store',
    } });
  } catch {
    return c.json({ error: 'Emoji not found', code: 'NOT_FOUND' }, 404);
  }
});
