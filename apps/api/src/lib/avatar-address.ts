import { createHash } from 'node:crypto';
import type { Context } from 'hono';
import { sql } from 'drizzle-orm';
import { users } from '@deft/db/schema';

/**
 * An uploaded profile photo is stored in the user row as a data URL. A client
 * that asks for it (ACCEPT below; the web app does, on every request) gets a
 * short address in its place, `/api/avatars/<user id>/<version>`, and reads
 * the picture once from there (routes/avatars.ts). Every other client keeps
 * getting the stored value. The version is the SHA-256 of the stored value, so
 * a changed photo has a new address, and only someone who was given the
 * address, or the photo itself, can name it.
 */
const ASKS_FOR_ADDRESSES = /;\s*avatars=address\s*(?:[,;]|$)/i;
/** The picture types that get an address; anything else is sent as stored. */
const PHOTO = '^data:image/(png|jpeg|jpg|webp|gif);base64,';
const PHOTO_RE = new RegExp(PHOTO, 'i');
/** A user id that can stand in a path as it is. */
const PLAIN_ID = '^[A-Za-z0-9_-]+$';
const PLAIN_ID_RE = new RegExp(PLAIN_ID);

/** The live-connection room of the clients that asked for addresses, and of those that did not. Every socket is in one. */
export const AVATAR_ADDRESS_SOCKETS = 'avatars:address';
export const AVATAR_STORED_SOCKETS = 'avatars:stored';

export function asksForAvatarAddresses(c: Context): boolean {
  return ASKS_FOR_ADDRESSES.test(c.req.header('Accept') ?? '');
}

const versionOf = (stored: string) => createHash('sha256').update(stored).digest('hex');

/** The short address of a stored photo; a value that is not an uploaded photo comes back as it is. */
export function avatarAddress<T extends string | null | undefined>(userId: string, stored: T): T | string {
  if (!stored || !PHOTO_RE.test(stored) || !PLAIN_ID_RE.test(userId)) return stored;
  return `/api/avatars/${userId}/${versionOf(stored)}`;
}

/** `stored`, or its short address when this request asked for addresses. */
export function avatarFor<T extends string | null | undefined>(c: Context, userId: string, stored: T): T | string {
  return asksForAvatarAddresses(c) ? avatarAddress(userId, stored) : stored;
}

/** The `users.avatar_url` a list selects: avatarFor, made by the database so the photos never leave it. */
export function avatarColumn(c: Context) {
  if (!asksForAvatarAddresses(c)) return users.avatar_url;
  return sql<string | null>`CASE WHEN left(${users.avatar_url}, 40) ~* ${PHOTO} AND ${users.id} ~ ${PLAIN_ID}
    THEN '/api/avatars/' || ${users.id} || '/' || encode(sha256(convert_to(${users.avatar_url}, 'UTF8')), 'hex')
    ELSE ${users.avatar_url} END`;
}

/** The picture `version` names, or null when `stored` is not (or no longer) that picture. */
export function avatarPicture(stored: string | null | undefined, version: string): { type: string; bytes: Buffer } | null {
  const kind = stored ? PHOTO_RE.exec(stored)?.[1]?.toLowerCase() : undefined;
  if (!stored || !kind || versionOf(stored) !== version) return null;
  return {
    type: kind === 'jpg' ? 'image/jpeg' : `image/${kind}`,
    bytes: Buffer.from(stored.slice(stored.indexOf(',') + 1), 'base64'),
  };
}
