/**
 * The notices a hosted workspace's owners and admins get about its limits:
 * that it reached one (workspace-limits.ts decides when: at most one an hour
 * per limit), and that its file storage is nearly used (once each time use
 * passes 80 % of the limit).
 */
import { and, eq, inArray } from 'drizzle-orm';
import { orgMembers, orgs, users } from '@deft/db/schema';
import { workspaceStorageWarnings } from '@deft/db/storage-warnings';
import { syncNotificationToAttention } from './attention.js';
import { db } from './db.js';
import { createNotificationIfAllowed } from './notification-policy.js';
import type { StorageUseState } from './workspace-limits.js';

/** The active owners and admins (people, not agents) of one workspace, or of every workspace on this server. */
function adminsQuery(reader: Pick<typeof db, 'select'>, orgId?: string) {
  return reader
    .select({ org_id: orgMembers.org_id, user_id: orgMembers.user_id })
    .from(orgMembers)
    .innerJoin(users, eq(users.id, orgMembers.user_id))
    .where(and(orgId === undefined ? undefined : eq(orgMembers.org_id, orgId),
      inArray(orgMembers.role, ['owner', 'admin']), eq(orgMembers.is_active, true), eq(users.kind, 'human')));
}

export async function noticeWorkspaceAdmins(kind: string, notice: { title: string; body: string }): Promise<void> {
  for (const admin of await adminsQuery(db)) {
    await createNotificationIfAllowed({
      org_id: admin.org_id,
      user_id: admin.user_id,
      type: 'system',
      title: notice.title,
      body: notice.body,
      metadata: { kind: 'workspace_limit', limit: kind },
    }).catch(() => console.warn('[workspace-limit] admin notice failed'));
  }
}

/**
 * Keeps whether the workspace's files are above the warning point, and tells
 * its owners and admins when they newly are. The kept state and the notices
 * are written in one transaction, so a crash or a restart neither loses a
 * notice nor repeats it. Answers false while there is no workspace yet.
 */
export async function noticeStorageUse(state: StorageUseState): Promise<boolean> {
  const workspaces = await db.select({ id: orgs.id }).from(orgs);
  for (const { id: orgId } of workspaces) {
    if (state === 'below') {
      await db.update(workspaceStorageWarnings).set({ is_above: false })
        .where(and(eq(workspaceStorageWarnings.org_id, orgId), eq(workspaceStorageWarnings.is_above, true)));
      continue;
    }
    const created = await db.transaction(async (tx) => {
      // Only the statement that changes the state gets the row back; one that runs at the same time waits for it.
      const [changed] = await tx.insert(workspaceStorageWarnings).values({ org_id: orgId, is_above: true })
        .onConflictDoUpdate({
          target: workspaceStorageWarnings.org_id,
          set: { is_above: true, updated_at: new Date() },
          setWhere: eq(workspaceStorageWarnings.is_above, false),
        }).returning({ org_id: workspaceStorageWarnings.org_id });
      if (!changed) return [];
      const notices = [];
      for (const admin of await adminsQuery(tx, orgId)) {
        notices.push(await createNotificationIfAllowed({
          org_id: orgId,
          user_id: admin.user_id,
          type: 'system',
          title: 'File storage is over 80% used',
          body: 'When it is full, new files are refused. Settings, Storage shows what takes the space and how to make room.',
          link: '/settings/storage',
          metadata: { kind: 'workspace_limit', limit: 'storage_warning' },
        }, {}, tx));
      }
      return notices;
    });
    for (const notice of created) {
      if (notice) await syncNotificationToAttention(notice).catch(() => console.warn('[workspace-limit] admin notice failed'));
    }
  }
  return workspaces.length > 0;
}
