import { logId } from '../../lib/log-metadata.js';
// Handler: manager-pulse — generates daily team health pulse for managers
import type { JobData } from '../types.js';
import { db } from '../../lib/db.js';
import {
  orgs,
  orgMembers,
  managerSettings,
  notifications,
} from '@deft/db/schema';
import { eq, and, inArray, sql } from 'drizzle-orm';
import { generateManagerPulse } from '../../services/manager-pulse.js';
import { syncNotificationToAttention } from '../../lib/attention.js';
import { emitVisibleNotifications } from '../../lib/notification-delivery.js';

export async function handleManagerPulse(job: JobData): Promise<void> {
  console.log(`[manager-pulse] Running manager pulse generation (job ${logId(job.id)})`);

  // Query all orgs
  const allOrgs = await db.select().from(orgs);

  for (const org of allOrgs) {
    try {
      // Find managers (owners and admins) in this org
      const managers = await db
        .select({ userId: orgMembers.user_id, role: orgMembers.role })
        .from(orgMembers)
        .where(
          and(
            eq(orgMembers.org_id, org.id),
            eq(orgMembers.is_active, true),
            sql`${orgMembers.role} IN ('owner', 'admin')`,
          ),
        );

      const managerIds = managers.map((m) => m.userId);
      const settingsRows = managerIds.length === 0
        ? []
        : await db
          .select()
          .from(managerSettings)
          .where(
            and(
              eq(managerSettings.org_id, org.id),
              inArray(managerSettings.user_id, managerIds),
            ),
          );
      const settingsByUser = new Map(settingsRows.map((s) => [s.user_id, s]));

      for (const manager of managers) {
        if (job.signal?.aborted) {
          throw job.signal.reason instanceof Error
            ? job.signal.reason
            : new Error('manager-pulse job aborted');
        }
        try {
          const settings = settingsByUser.get(manager.userId);
          if (settings?.team_pulse_frequency === 'off') {
            console.log(`[manager-pulse] Skipping ${logId(manager.userId)} — pulse disabled`);
            continue;
          }

          // Generate the pulse
          const result = await generateManagerPulse(manager.userId, org.id, {
            settings: settings ?? null,
            signal: job.signal,
          });

          // Create notification for the manager
          const redCount = result.healthCards.filter((c) => c.status === 'red').length;
          const yellowCount = result.healthCards.filter((c) => c.status === 'yellow').length;

          let notifTitle = 'Your daily team pulse is ready';
          if (redCount > 0) {
            notifTitle = `Team pulse: ${redCount} member(s) need attention`;
          } else if (yellowCount > 0) {
            notifTitle = `Team pulse: ${yellowCount} member(s) to watch`;
          }

          const [notice] = await db.insert(notifications).values({
            org_id: org.id,
            user_id: manager.userId,
            type: 'system',
            title: notifTitle,
            body: result.summary,
            link: '/dashboard',
            metadata: {
              type: 'manager_pulse',
              healthCards: result.healthCards.length,
              redCount,
              yellowCount,
              actionItems: result.actionItems.length,
            },
          }).returning();
          if (notice) await syncNotificationToAttention(notice, { deliver: false }).catch(() => console.warn('[manager-pulse] notice attention copy failed'));

          // Live, if they still lead the workspace: writing it takes a while.
          if (notice) await emitVisibleNotifications([notice]).catch(() => console.warn('[manager-pulse] live notice failed'));

          console.log(`[manager-pulse] Pulse generated for manager ${logId(manager.userId)} in org "<redacted>"`
          );
        } catch (err) {
          if (job.signal?.aborted) throw err;
          console.error(`[manager-pulse] Error generating pulse for manager ${logId(manager.userId)}:`
          );
        }
      }
    } catch (err) {
      if (job.signal?.aborted) throw err;
      console.error(`[manager-pulse] Error processing org ${logId(org.id)}:`
      );
    }
  }
}
