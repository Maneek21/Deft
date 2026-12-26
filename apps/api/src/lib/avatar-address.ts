import { createHash, createHmac } from 'node:crypto';
import type { Context } from 'hono';
import { inArray, sql } from 'drizzle-orm';
import { users } from '@deft/db/schema';
import { db } from './db.js';
import { env } from './env.js';

/**
 * An uploaded profile photo is stored in the user row as a data URL. A client
 * that asks for it (ACCEPT below; the web app does, on every request) gets a
 * short address in its place, `/api/avatars/<user id>/<version>`, and reads
 * the picture once from there (routes/avatars.ts). Every other client keeps
 * getting the stored value. The version is a SHA-256 of the workspace's key, the
 * person and the stored value, so a changed photo has a new address, and only
 * someone who was given the address in this workspace can name it: one from
 * another workspace, the same photo of someone else, or the photo itself says
 * nothing about who is in this one.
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

/** Whether this request asked for addresses. The answer then depends on Accept, asked for or not, so it says so once. */
export function asksForAvatarAddresses(c: Context): boolean {
  const vary = c.res.headers.get('Vary') ?? '';
  if (!vary.split(',').some((name) => name.trim().toLowerCase() === 'accept')) c.header('Vary', 'Accept', { append: true });
  return ASKS_FOR_ADDRESSES.test(c.req.header('Accept') ?? '');
}

const workspaceKey = (orgId: string) => createHmac('sha256', env.JWT_SECRET).update(`avatar-address:${orgId}`).digest('hex');
const versionOf = (orgId: string, userId: string, stored: string) => createHash('sha256').update(`${workspaceKey(orgId)}${userId}:`).update(stored).digest('hex');

/** The short address of a stored photo in one workspace; a value that is not an uploaded photo comes back as it is. */
export function avatarAddress<T extends string | null | undefined>(orgId: string, userId: string, stored: T): T | string {
  if (!stored || !PHOTO_RE.test(stored) || !PLAIN_ID_RE.test(userId)) return stored;
  return `/api/avatars/${userId}/${versionOf(orgId, userId, stored)}`;
}

/** `stored`, or its short address when this request asked for addresses. */
export function avatarFor<T extends string | null | undefined>(c: Context, userId: string, stored: T): T | string {
  return asksForAvatarAddresses(c) ? avatarAddress(c.get('user').org_id, userId, stored) : stored;
}

/**
 * The `users.avatar_url` a list of people selects, one row each: avatarFor,
 * made by the database so the photos never leave it. Rows that can repeat a
 * person use avatarInRows instead.
 * `orgId`: for a route that runs before the sign-in middleware.
 */
export function avatarColumn(c: Context, orgId?: string) {
  if (!asksForAvatarAddresses(c)) return users.avatar_url;
  return sql<string | null>`CASE WHEN left(${users.avatar_url}, 40) ~* ${PHOTO} AND ${users.id} ~ ${PLAIN_ID}
    THEN '/api/avatars/' || ${users.id} || '/' || encode(sha256(convert_to(${workspaceKey(orgId ?? c.get('user').org_id)}::text || ${users.id} || ':' || ${users.avatar_url}, 'UTF8')), 'hex')
    ELSE ${users.avatar_url} END`;
}

/**
 * The `users.avatar_url` a list selects when one person can stand in many of
 * its rows. For a client that asked for addresses it is left empty here and
 * filled by withAvatars, so each photo is hashed once, not once per row.
 */
export function avatarInRows(c: Context) {
  return asksForAvatarAddresses(c) ? sql<string | null>`NULL::text` : users.avatar_url;
}

/** Fills what avatarInRows left empty: `photo` of every row, from one query over the distinct people in `person`. */
export async function withAvatars<P extends string, A extends string, Row extends Record<P, string | null> & Record<A, string | null>>(
  c: Context, rows: Row[], person: P, photo: A,
): Promise<Row[]> {
  if (!asksForAvatarAddresses(c)) return rows;
  const people = [...new Set(rows.map((row) => row[person]).filter((id): id is Row[P] & string => id !== null))];
  if (people.length === 0) return rows;
  const found = await db.select({ id: users.id, avatar: avatarColumn(c) }).from(users).where(inArray(users.id, people));
  const avatars = new Map<string | null, string | null>(found.map((one) => [one.id, one.avatar]));
  return rows.map((row) => ({ ...row, [photo]: avatars.get(row[person]) ?? null }));
}

/** Whether `value` is a short address of this person's own photo, of now or before. */
export function isOwnAvatarAddress(userId: string, value: unknown): boolean {
  const start = `/api/avatars/${userId}/`;
  return typeof value === 'string' && value.startsWith(start) && /^[0-9a-f]{64}$/.test(value.slice(start.length));
}

/** The picture of `userId` that `version` names, or null when `stored` is not (or no longer) that picture. */
export function avatarPicture(orgId: string, userId: string, stored: string | null | undefined, version: string): { type: string; bytes: Buffer } | null {
  const kind = stored ? PHOTO_RE.exec(stored)?.[1]?.toLowerCase() : undefined;
  if (!stored || !kind || versionOf(orgId, userId, stored) !== version) return null;
  return {
    type: kind === 'jpg' ? 'image/jpeg' : `image/${kind}`,
    bytes: Buffer.from(stored.slice(stored.indexOf(',') + 1), 'base64'),
  };
}
