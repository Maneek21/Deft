import { Hono } from 'hono';
import { and, eq, exists, or } from 'drizzle-orm';
import { agentEmployees, orgMembers, users } from '@deft/db/schema';
import { channelHooks } from '@deft/db/channel-hooks';
import { db } from '../lib/db.js';
import { avatarAddress, avatarPicture } from '../lib/avatar-address.js';

export const avatarRoutes = new Hono();

function etagMatches(ifNoneMatch: string | undefined, etag: string): boolean {
  if (!ifNoneMatch) return false;
  const trimmed = ifNoneMatch.trim();
  if (trimmed === '*') return true;
  return trimmed.split(',').some((raw) => {
    const candidate = raw.trim().replace(/^W\//i, '');
    return candidate === etag;
  });
}

// GET /api/avatars/:userId/:version: one uploaded profile photo.
// The address comes only with a list or message that shows the photo, after
// that list's own rules on who sees whom, and its version cannot be guessed or
// brought from another workspace (lib/avatar-address.ts). So there is no second
// people rule here that could differ from them: a guest still sees the author of
// an old message, and anyone still sees a removed member's. The person, whether human, agent or
// system account, must belong to the caller's workspace: a membership there
// (also an ended one), an agent employee of it, or the sender of one of its
// channel webhooks. Any other request gets one identical 404. As with other
// files, no answer is stored by the browser: the page keeps what it has read
// (apps/web/src/lib/avatar-photos.ts).
avatarRoutes.get('/:userId/:version', async (c) => {
  c.header('Cache-Control', 'private, no-store');
  try {
    const user = c.get('user');
    const targetUserId = c.req.param('userId');
    const version = c.req.param('version');
    const [row] = await db.select({ stored: users.avatar_url }).from(users).where(and(
      eq(users.id, targetUserId),
      or(
        exists(db.select({ id: orgMembers.id }).from(orgMembers)
          .where(and(eq(orgMembers.user_id, users.id), eq(orgMembers.org_id, user.org_id)))),
        exists(db.select({ id: agentEmployees.id }).from(agentEmployees)
          .where(and(eq(agentEmployees.user_id, users.id), eq(agentEmployees.org_id, user.org_id)))),
        exists(db.select({ id: channelHooks.id }).from(channelHooks)
          .where(and(eq(channelHooks.sender_user_id, users.id), eq(channelHooks.org_id, user.org_id)))),
      ),
    )).limit(1);
    const etag = `"${version}"`;
    const expectedAddress = avatarAddress(user.org_id, targetUserId, row?.stored);
    if (
      expectedAddress === `/api/avatars/${targetUserId}/${version}`
      && etagMatches(c.req.header('If-None-Match'), etag)
    ) {
      return new Response(null, { status: 304, headers: {
        ETag: etag,
        'Cache-Control': 'private, no-store',
      } });
    }
    const picture = avatarPicture(user.org_id, targetUserId, row?.stored, version);
    if (!picture) return c.json({ error: 'Photo not found', code: 'NOT_FOUND' }, 404);
    return new Response(new Uint8Array(picture.bytes), { headers: {
      'Content-Type': picture.type,
      'Content-Length': String(picture.bytes.length),
      ETag: etag,
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox",
    } });
  } catch {
    console.error('Failed to read profile photo:');
    return c.json({ error: 'Failed to read photo', code: 'INTERNAL_ERROR' }, 500);
  }
});
