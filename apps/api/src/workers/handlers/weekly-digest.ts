import { logId } from '../../lib/log-metadata.js';
// Handler: Weekly Digest — generates and delivers weekly digests for all managers
import { db } from '../../lib/db.js';
import {
  orgMembers,
  users,
  orgs,
  managerSettings,
  notifications,
} from '@deft/db/schema';
import { eq, and, inArray } from 'drizzle-orm';
import { computeOrgWeeklyDigestStats, generateWeeklyDigest } from '../../services/weekly-digest.js';
import { syncNotificationToAttention } from '../../lib/attention.js';
import { emitVisibleNotifications } from '../../lib/notification-delivery.js';
import type { JobData } from '../types.js';

export async function handleWeeklyDigest(job: JobData): Promise<void> {
  console.log('[weekly-digest] Starting weekly digest generation');

  // Get all orgs
  const allOrgs = await db.select({ id: orgs.id, name: orgs.name }).from(orgs);

  for (const org of allOrgs) {
    if (job.signal?.aborted) {
      throw job.signal.reason instanceof Error
        ? job.signal.reason
        : new Error('weekly-digest job aborted');
    }
    try {
      // Find managers (owners + admins) in this org
      const managerMembers = await db
        .select({
          userId: orgMembers.user_id,
          role: orgMembers.role,
        })
        .from(orgMembers)
        .where(
          and(
            eq(orgMembers.org_id, org.id),
            eq(orgMembers.is_active, true),
            inArray(orgMembers.role, ['owner', 'admin']),
          ),
        );

      if (managerMembers.length === 0) continue;

      const managerIds = managerMembers.map((m) => m.userId);
      const settingsRows = await db
        .select({
          user_id: managerSettings.user_id,
          weekly_digest_enabled: managerSettings.weekly_digest_enabled,
        })
        .from(managerSettings)
        .where(
          and(
            eq(managerSettings.org_id, org.id),
            inArray(managerSettings.user_id, managerIds),
          ),
        );
      const settingsByUser = new Map(settingsRows.map((s) => [s.user_id, s.weekly_digest_enabled]));
      // Default to enabled if no settings exist
      const enabledManagers = managerMembers.filter((m) => settingsByUser.get(m.userId) !== false);
      if (enabledManagers.length === 0) continue;

      // Compute org-wide stats once per org instead of once per manager
      const orgStats = await computeOrgWeeklyDigestStats(org.id);

      for (const manager of enabledManagers) {
        if (job.signal?.aborted) {
          throw job.signal.reason instanceof Error
            ? job.signal.reason
            : new Error('weekly-digest job aborted');
        }
        try {
          // Generate digest
          const digest = await generateWeeklyDigest(manager.userId, org.id, {
            orgStats,
            signal: job.signal,
          });

          // Create notification
          const [notification] = await db
            .insert(notifications)
            .values({
              org_id: org.id,
              user_id: manager.userId,
              type: 'system',
              title: 'Weekly Team Digest',
              body: digest.slice(0, 500),
              link: '/dashboard',
              metadata: { digest_full: digest },
            })
            .returning();

          // Live, if they still lead the workspace: writing it takes a while.
          if (notification) {
            await syncNotificationToAttention(notification, { deliver: false }).catch(() => console.warn('[weekly-digest] notice attention copy failed'));
            await emitVisibleNotifications([notification]).catch(() => console.warn('[weekly-digest] live notice failed'));
          }

          console.log(`[weekly-digest] Generated digest for manager ${logId(manager.userId)} in org ${logId(org.id)}`
          );
        } catch (err) {
          if (job.signal?.aborted) throw err;
          console.error(`[weekly-digest] Failed for manager ${logId(manager.userId)}:`
          );
        }
      }
    } catch (err) {
      if (job.signal?.aborted) throw err;
      console.error(`[weekly-digest] Failed for org ${logId(org.id)}:`);
    }
  }

  console.log('[weekly-digest] Weekly digest generation complete');
}
