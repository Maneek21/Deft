import { Hono } from 'hono';
import { and, eq, exists, ne, or } from 'drizzle-orm';
import { orgMembers, users } from '@deft/db/schema';
import { db } from '../lib/db.js';
import { avatarPicture } from '../lib/avatar-address.js';

export const avatarRoutes = new Hono();

// GET /api/avatars/:userId/:version: one uploaded profile photo.
// The address comes only with a list or message that shows the photo, after
// that list's own rules on who sees whom, and its version cannot be guessed
// (lib/avatar-address.ts). So there is no second people rule here that could
// differ from them: a guest still sees the author of an old message, and
// anyone still sees a removed member's. The person must be, or have been, in
// the caller's workspace. Any other request gets one identical 404.
avatarRoutes.get('/:userId/:version', async (c) => {
  try {
    const user = c.get('user');
    const [row] = await db.select({ stored: users.avatar_url }).from(users).where(and(
      eq(users.id, c.req.param('userId')),
      or(
        ne(users.kind, 'human'),
        exists(db.select({ id: orgMembers.id }).from(orgMembers)
          .where(and(eq(orgMembers.user_id, users.id), eq(orgMembers.org_id, user.org_id)))),
      ),
    )).limit(1);
    const picture = avatarPicture(row?.stored, c.req.param('version'));
    if (!picture) {
      c.header('Cache-Control', 'private, no-store');
      return c.json({ error: 'Photo not found', code: 'NOT_FOUND' }, 404);
    }
    return new Response(new Uint8Array(picture.bytes), { headers: {
      'Content-Type': picture.type,
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox",
      // The address changes with the photo, so a kept copy never goes stale.
      'Cache-Control': 'private, max-age=31536000, immutable',
    } });
  } catch {
    console.error('Failed to read profile photo:');
    return c.json({ error: 'Failed to read photo', code: 'INTERNAL_ERROR' }, 500);
  }
});
