import { createHash } from 'node:crypto';
import { logId } from '../../lib/log-metadata.js';
// Handler: Weekly Digest — generates and delivers weekly digests for all managers
import { db } from '../../lib/db.js';
import {
  orgMembers,
  orgs,
  managerSettings,
  notifications,
} from '@deft/db/schema';
import { eq, and } from 'drizzle-orm';
import { generateWeeklyDigest } from '../../services/weekly-digest.js';
import { syncNotificationToAttention } from '../../lib/attention.js';
import { emitVisibleNotifications } from '../../lib/notification-delivery.js';
import type { JobData } from '../types.js';

// Retries can move run_at. The queue id stays the same until the scheduler creates the next week's job.
function digestId(jobId: string, orgId: string, userId: string): string {
  const hex = createHash('sha256').update(`weekly-digest\u0000${jobId}\u0000${orgId}\u0000${userId}`).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export async function handleWeeklyDigest(job: JobData): Promise<void> {
  console.log('[weekly-digest] Starting weekly digest generation');

  // Get all orgs
  const allOrgs = await db.select({ id: orgs.id, name: orgs.name }).from(orgs);

  for (const org of allOrgs) {
    try {
      // Find managers (owners + admins) in this org
      const managers = await db
        .select({
          userId: orgMembers.user_id,
          role: orgMembers.role,
        })
        .from(orgMembers)
        .where(
          and(
            eq(orgMembers.org_id, org.id),
            eq(orgMembers.is_active, true),
          ),
        );

      const managerMembers = managers.filter(
        (m) => m.role === 'owner' || m.role === 'admin',
      );

      for (const manager of managerMembers) {
        try {
          // Check if weekly digest is enabled for this manager
          const [settings] = await db
            .select({ weekly_digest_enabled: managerSettings.weekly_digest_enabled })
            .from(managerSettings)
            .where(
              and(
                eq(managerSettings.user_id, manager.userId),
                eq(managerSettings.org_id, org.id),
              ),
            )
            .limit(1);

          // Default to enabled if no settings exist
          if (settings && !settings.weekly_digest_enabled) {
            continue;
          }

          // An earlier try wrote it: only the Inbox entry can still be missing. It is not written or announced again.
          const id = digestId(job.id, org.id, manager.userId);
          const [written] = await db.select().from(notifications).where(eq(notifications.id, id)).limit(1);
          if (written) {
            await syncNotificationToAttention(written, { deliver: false }).catch(() => console.warn('[weekly-digest] notice attention copy failed'));
            continue;
          }

          // Generate digest
          const digest = await generateWeeklyDigest(manager.userId, org.id);

          // Create notification
          const [notification] = await db
            .insert(notifications)
            .values({
              id,
              org_id: org.id,
              user_id: manager.userId,
              type: 'system',
              title: 'Weekly Team Digest',
              body: digest.slice(0, 500),
              link: '/dashboard',
              metadata: { digest_full: digest },
            })
            .onConflictDoNothing({ target: notifications.id })
            .returning();
          if (!notification) continue;

          // Live, if they still lead the workspace: writing it takes a while.
          await syncNotificationToAttention(notification, { deliver: false }).catch(() => console.warn('[weekly-digest] notice attention copy failed'));
          await emitVisibleNotifications([notification]).catch(() => console.warn('[weekly-digest] live notice failed'));

          console.log(`[weekly-digest] Generated digest for manager ${logId(manager.userId)} in org ${logId(org.id)}`
          );
        } catch (err) {
          console.error(`[weekly-digest] Failed for manager ${logId(manager.userId)}:`
          );
        }
      }
    } catch (err) {
      console.error(`[weekly-digest] Failed for org ${logId(org.id)}:`);
    }
  }

  console.log('[weekly-digest] Weekly digest generation complete');
}
