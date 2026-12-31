import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { orgs } from '@deft/db/schema';
import { getIO } from '../socket.js';
import { db } from './db.js';
import { detectRasterImage } from './emoji-image.js';
import { isValidTimezone } from './task-dates.js';
import { workspaceLogoFiles } from './uploaded-media.js';

/** What a workspace shows of itself: its name, its logo and its time zone. */

export const WORKSPACE_LOGO_MAX_BYTES = 2 * 1024 * 1024;
const LOGO_ADDRESS = '/api/workspace/logo/';
const LOGO_FILE = /^[0-9a-f-]{36}\.(png|jpg|webp)$/;

/** Something to read, on one line. */
export const workspaceNameSchema = z.string().trim().min(1).max(80)
  .refine((name) => !/\p{Cc}/u.test(name) && /[\p{L}\p{N}\p{P}\p{S}]/u.test(name));

/** An IANA zone by its name; an offset such as +05:30 has no clock changes, so it is refused. */
export const workspaceTimezoneSchema = z.string().max(64)
  .refine((zone) => /^[A-Za-z][A-Za-z0-9_+/-]*$/.test(zone) && isValidTimezone(zone));

/** PNG, JPEG or WebP, by the bytes. */
export function detectWorkspaceLogo(bytes: Buffer) {
  const image = detectRasterImage(bytes);
  return image && image.extension !== 'gif' ? image : null;
}

export const workspaceLogoAddress = (filename: string) => `${LOGO_ADDRESS}${filename}`;

/** The file a stored logo address names, or null for a value no upload here wrote. */
export function workspaceLogoFilename(address: string | null | undefined): string | null {
  const name = address?.startsWith(LOGO_ADDRESS) ? address.slice(LOGO_ADDRESS.length) : '';
  return LOGO_FILE.test(name) ? name : null;
}

/** The logo `orgId` has now, or null: none, not the one `filename` names, or not readable. */
export async function workspaceLogoResponse(orgId: string, filename?: string): Promise<Response | null> {
  const [org] = await db.select({ logo_url: orgs.logo_url }).from(orgs).where(eq(orgs.id, orgId)).limit(1);
  const current = workspaceLogoFilename(org?.logo_url);
  if (!current || (filename !== undefined && filename !== current)) return null;
  const bytes = await workspaceLogoFiles.get(current).catch(() => null);
  const image = bytes && detectWorkspaceLogo(bytes);
  if (!image) return null;
  return new Response(new Uint8Array(bytes), { headers: {
    'Content-Type': image.contentType,
    'Content-Disposition': `inline; filename="logo.${image.extension}"`,
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; sandbox",
    'Cache-Control': 'private, no-store',
  } });
}

const telling = new Map<string, Promise<void>>();

/**
 * Tells everybody online in the workspace, guests included, its name and logo:
 * what GET /api/auth/me gives them. Call it after the change is committed. It
 * sends what the row holds by then, one message of a workspace after the
 * other, so the last one sent is the last change saved.
 */
export function tellWorkspaceUpdated(orgId: string): Promise<void> {
  const told = (telling.get(orgId) ?? Promise.resolve()).then(async () => {
    const [org] = await db.select({ id: orgs.id, name: orgs.name, logo_url: orgs.logo_url }).from(orgs).where(eq(orgs.id, orgId)).limit(1);
    if (org) getIO()?.to(`org:${orgId}`).emit('workspace:updated', org);
  }).catch(() => {
    // Realtime delivery is best-effort; the next page load reads it.
  }).finally(() => {
    if (telling.get(orgId) === told) telling.delete(orgId);
  });
  telling.set(orgId, told);
  return told;
}
