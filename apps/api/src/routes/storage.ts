// GET /api/storage: what the workspace's files take, for Settings, Storage.
// Owners and admins only, by their stored membership; the role is checked
// before the disk or the files are looked at. The answer holds sums only.
import { Hono } from 'hono';
import { and, eq } from 'drizzle-orm';
import { orgMembers, users } from '@deft/db/schema';
import { db } from '../lib/db.js';
import { storageSums } from '../lib/storage-use.js';
import { uploadsRoot } from '../lib/uploads-root.js';
import { isStorageNearLimit, measureStorage, storageLimitApplies } from '../lib/workspace-limits.js';
import type { AuthUser } from '../middleware/auth.js';

export const storageRoutes = new Hono();

async function isOwnerOrAdmin(user: AuthUser): Promise<boolean> {
  const [membership] = await db.select({ role: orgMembers.role }).from(orgMembers)
    .innerJoin(users, eq(users.id, orgMembers.user_id))
    .where(and(eq(orgMembers.org_id, user.org_id), eq(orgMembers.user_id, user.id), eq(orgMembers.is_active, true), eq(users.kind, 'human')))
    .limit(1);
  return membership?.role === 'owner' || membership?.role === 'admin';
}

storageRoutes.get('/', async (c) => {
  try {
    const user = c.get('user');
    if (!(await isOwnerOrAdmin(user))) {
      return c.json({ error: 'Only workspace owners and admins can see this page.', code: 'FORBIDDEN' }, 403);
    }
    const [sums, measured] = await Promise.all([storageSums(user.org_id), measureStorage(uploadsRoot())]);
    const filesBytes = Object.values(sums).reduce((total, bytes) => total + bytes, 0);
    if (!measured?.hosted) {
      return c.json({ hosted: storageLimitApplies(), disk: measured && { free_bytes: measured.freeBytes }, files_bytes: filesBytes, kinds: sums });
    }
    const { usedBytes, limitBytes, remainingBytes } = measured;
    return c.json({
      hosted: true,
      disk: {
        used_bytes: usedBytes,
        limit_bytes: limitBytes,
        remaining_bytes: remainingBytes,
        warning: remainingBytes === 0 ? 'full' : isStorageNearLimit(measured) ? 'near' : null,
      },
      files_bytes: filesBytes,
      // The volume holds more than the database knows of; that is part of Other.
      kinds: { ...sums, other: Math.max(sums.other, usedBytes - (filesBytes - sums.other)) },
    });
  } catch {
    console.error('[storage] reading the storage use failed');
    return c.json({ error: 'Failed to read the storage use', code: 'INTERNAL_ERROR' }, 500);
  }
});
