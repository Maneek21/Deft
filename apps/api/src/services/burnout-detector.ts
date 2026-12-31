import { logId } from '../lib/log-metadata.js';
// Service: Burnout Detection — detects signs of strain across org members
// PRIVACY: Never include message content in alerts. Only patterns.
// The alert about a member goes to one owner or admin (the recipient). Every
// signal is computed only from content that recipient can read: messages in
// spaces they can read (readableSpaceSql), wiki pages they can read
// (visibleWikiPageCondition) and tasks they can see (visibleTaskSql). A
// private room, DM or group DM they are not in contributes nothing.
import { db } from '../lib/db.js';
import { llm } from '../lib/llm.js';
import { getOrgAIConfig, hasAnyAIProvider } from '../lib/org-ai-config.js';
import {
  orgs,
  orgMembers,
  users,
  messages,
  spaces,
  burnoutAlerts,
  managerSettings,
  notifications,
  wikiPages,
  tasks,
  taskAssignees,
} from '@deft/db/schema';
import { eq, and, gte, lt, inArray, sql, isNotNull, or } from 'drizzle-orm';
import { syncNotificationToAttention } from '../lib/attention.js';
import { emitVisibleNotifications } from '../lib/notification-delivery.js';
import { readableSpaceSql } from '../lib/space-visibility.js';
import { visibleWikiPageCondition } from '../lib/wiki-visibility.js';
import { calendarDayInZone, chosenTimezone, dueDaySql, resolveViewerTimezone } from '../lib/task-dates.js';
import { visibleTaskSql } from '../lib/task-visibility.js';

interface BurnoutSignal {
  name: string;
  weight: number;
  detected: boolean;
  detail: string | Record<string, unknown>;
}

interface AuthorshipOverloadSignal {
  name: 'authorship_overload';
  weight: 0.09;
  detected: boolean;
  detail: { recent_14d: number; baseline_14d: number; ratio: number } | string;
}

interface StalledCommitmentsSignal {
  name: 'stalled_commitments';
  weight: 0.09;
  detected: boolean;
  detail: { stalled_count: number; threshold: number };
}

interface TaskOverloadSignal {
  name: 'task_overload';
  weight: 0.10;
  detected: boolean;
  detail: { active_due_soon_count: number; threshold: number };
}

/**
 * Detects when a user has authored an unusual burst of wiki pages in the
 * last 14 days compared to their rolling baseline.
 *
 * Signal: detected = true when recent_count > 3 × baseline_14d AND recent_count >= 3
 *
 * Counts only pages `viewerId` (the alert's recipient) can read.
 */
export async function detectAuthorshipOverload(
  userId: string,
  orgId: string,
  viewerId: string,
): Promise<AuthorshipOverloadSignal> {
  const now = new Date();
  const fourteenDaysAgo = new Date(now.getTime() - 14 * 24 * 60 * 60 * 1000);
  const sixtyDaysAgo = new Date(now.getTime() - 60 * 24 * 60 * 60 * 1000);
  const thirtyDaysAgo = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);

  // Count wiki pages authored in the last 14 days
  const [recentRow] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(wikiPages)
    .where(
      and(
        eq(wikiPages.org_id, orgId),
        isNotNull(wikiPages.user_id),
        eq(wikiPages.user_id, userId),
        eq(wikiPages.is_deleted, false),
        gte(wikiPages.created_at, fourteenDaysAgo),
        visibleWikiPageCondition(viewerId, orgId),
      ),
    );
  const recent14d = Number(recentRow?.count ?? 0);

  // Count wiki pages authored in the prior 30-day window (15–44 days ago)
  // We use a fixed prior-30-day window for baseline to avoid including the
  // recent spike in the baseline calculation.
  const [baselineRow] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(wikiPages)
    .where(
      and(
        eq(wikiPages.org_id, orgId),
        isNotNull(wikiPages.user_id),
        eq(wikiPages.user_id, userId),
        eq(wikiPages.is_deleted, false),
        gte(wikiPages.created_at, sixtyDaysAgo),
        lt(wikiPages.created_at, thirtyDaysAgo),
        visibleWikiPageCondition(viewerId, orgId),
      ),
    );
  const baseline30d = Number(baselineRow?.count ?? 0);

  // Normalize 30-day baseline to a 14-day equivalent
  const baseline14d = baseline30d / 2.14;

  // Avoid noise: only fire when we have meaningful recent activity
  if (baseline14d === 0 || recent14d < 3) {
    return {
      name: 'authorship_overload',
      weight: 0.09,
      detected: false,
      detail: {
        recent_14d: recent14d,
        baseline_14d: Math.round(baseline14d * 100) / 100,
        ratio: 0,
      },
    };
  }

  const ratio = recent14d / baseline14d;
  const detected = ratio > 3;

  return {
    name: 'authorship_overload',
    weight: 0.09,
    detected,
    detail: {
      recent_14d: recent14d,
      baseline_14d: Math.round(baseline14d * 100) / 100,
      ratio: Math.round(ratio * 100) / 100,
    },
  };
}

/**
 * Detects when a user has stalled commitments — wiki pages tagged 'commitment'
 * that reference this user and have not been updated in 30+ days.
 *
 * Signal: detected = true when stalled_count >= 5
 *
 * Counts only pages `viewerId` (the alert's recipient) can read.
 */
export async function detectStalledCommitments(
  userId: string,
  orgId: string,
  viewerId: string,
): Promise<StalledCommitmentsSignal> {
  const THRESHOLD = 5;

  const [row] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(wikiPages)
    .where(
      and(
        eq(wikiPages.org_id, orgId),
        eq(wikiPages.is_deleted, false),
        sql`${wikiPages.tags} @> ARRAY['commitment']::text[]`,
        sql`${wikiPages.referenced_user_ids} @> ARRAY[${userId}]::text[]`,
        sql`${wikiPages.updated_at} < NOW() - INTERVAL '30 days'`,
        visibleWikiPageCondition(viewerId, orgId),
      ),
    );

  const stalledCount = Number(row?.count ?? 0);
  const detected = stalledCount >= THRESHOLD;

  return {
    name: 'stalled_commitments',
    weight: 0.09,
    detected,
    detail: { stalled_count: stalledCount, threshold: THRESHOLD },
  };
}

/**
 * Detects when a user has an overloaded task queue — active tasks (status
 * todo/in_progress/in_review) with a due date in the next 14 days.
 * Includes both primary assignees (tasks.assignee_id) and additional
 * assignees (task_assignees — see Phase 0.3 model).
 *
 * Signal: detected = true when active-due-soon count > 15.
 *
 * Counts only tasks `viewerId` (the alert's recipient) can see.
 */
export async function detectTaskOverload(
  userId: string,
  orgId: string,
  viewerId: string,
): Promise<TaskOverloadSignal> {
  const THRESHOLD = 15;
  const lastDay = calendarDayInZone(await resolveViewerTimezone({ userId, orgId }), 14);

  const [row] = await db
    .select({ count: sql<number>`count(DISTINCT ${tasks.id})::int` })
    .from(tasks)
    .leftJoin(taskAssignees, eq(taskAssignees.task_id, tasks.id))
    .where(
      and(
        eq(tasks.org_id, orgId),
        eq(tasks.is_deleted, false),
        sql`${tasks.status} IN ('todo', 'in_progress', 'in_review')`,
        isNotNull(tasks.due_date),
        sql`${dueDaySql} <= ${lastDay}::date`,
        visibleTaskSql(viewerId),
        or(
          eq(tasks.assignee_id, userId),
          eq(taskAssignees.user_id, userId),
        ),
      ),
    );

  const activeDueSoonCount = Number(row?.count ?? 0);
  const detected = activeDueSoonCount > THRESHOLD;

  return {
    name: 'task_overload',
    weight: 0.10,
    detected,
    detail: { active_due_soon_count: activeDueSoonCount, threshold: THRESHOLD },
  };
}

export async function detectBurnout(orgId: string, opts?: { signal?: AbortSignal }): Promise<void> {
  if (opts?.signal?.aborted) {
    throw opts.signal.reason instanceof Error ? opts.signal.reason : new Error('burnout-detect aborted');
  }

  // Get org timezone + active org members + owners/admins + AI availability in parallel
  const [[orgRow], members, managers, aiEnabled] = await Promise.all([
    db.select({ timezone: orgs.timezone }).from(orgs).where(eq(orgs.id, orgId)).limit(1),
    db
      .select({
        userId: orgMembers.user_id,
        name: users.name,
        role: orgMembers.role,
        timezone: users.timezone,
      })
      .from(orgMembers)
      .innerJoin(users, eq(orgMembers.user_id, users.id))
      .where(
        and(
          eq(orgMembers.org_id, orgId),
          eq(orgMembers.is_active, true),
        ),
      ),
    // The org's owners and admins. The alert about a member goes to one of them
    // (never the member), and every signal is computed from that recipient's
    // view, so it is chosen before anything is read.
    db
      .select({ userId: orgMembers.user_id })
      .from(orgMembers)
      .where(
        and(
          eq(orgMembers.org_id, orgId),
          eq(orgMembers.is_active, true),
          sql`${orgMembers.role} IN ('owner', 'admin')`,
        ),
      ),
    hasAnyAIProvider(orgId),
  ]);

  if (members.length === 0 || managers.length === 0) return;

  const orgConfig = aiEnabled ? await getOrgAIConfig(orgId) : null;
  const orgTimezone = orgRow?.timezone ?? null;

  const now = new Date();
  const fourteenDaysAgo = new Date(now.getTime() - 14 * 24 * 60 * 60 * 1000);
  const thirtyDaysAgo = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
  const sixtyDaysAgo = new Date(now.getTime() - 60 * 24 * 60 * 60 * 1000);
  const stalledThreshold = 5;
  const taskOverloadThreshold = 15;

  // Group members by recipient managerId (usually 1-2 distinct recipients for the whole org).
  const byManager = new Map<string, Array<(typeof members)[number] & { resolvedTz: string }>>();
  for (const member of members) {
    const recipient = managers.find((m) => m.userId !== member.userId);
    if (!recipient) continue;
    const list = byManager.get(recipient.userId) ?? [];
    list.push({ ...member, resolvedTz: chosenTimezone(member.timezone, orgTimezone) });
    byManager.set(recipient.userId, list);
  }

  if (byManager.size === 0) return;

  // Preload burnout_alerts_enabled for all recipient managers once.
  const managerIds = [...byManager.keys()];
  const mgrSettingsRows = await db
    .select({
      user_id: managerSettings.user_id,
      burnout_alerts_enabled: managerSettings.burnout_alerts_enabled,
    })
    .from(managerSettings)
    .where(
      and(
        eq(managerSettings.org_id, orgId),
        inArray(managerSettings.user_id, managerIds),
      ),
    );
  const alertsEnabledByManager = new Map(
    mgrSettingsRows.map((row) => [row.user_id, row.burnout_alerts_enabled ?? true]),
  );

  // Per-recipient grouped signal queries preserve exact visibility semantics.
  const socialByMgrUser = new Map<string, { recent: number; baseline: number }>();
  const lateNightByMgrUser = new Map<string, number>();
  const authorshipByMgrUser = new Map<string, { recent: number; baseline: number }>();
  const stalledByMgrUser = new Map<string, number>();
  const taskOverloadByMgrUser = new Map<string, number>();

  for (const [managerId, group] of byManager) {
    if (opts?.signal?.aborted) {
      throw opts.signal.reason instanceof Error ? opts.signal.reason : new Error('burnout-detect aborted');
    }
    const groupUserIds = group.map((m) => m.userId);

    const [socialRows, authorshipRows, stalledRows] = await Promise.all([
      db
        .select({
          user_id: messages.user_id,
          recent: sql<number>`count(*) FILTER (WHERE ${messages.created_at} >= ${fourteenDaysAgo})::int`.as('recent'),
          baseline: sql<number>`count(*)::int`.as('baseline'),
        })
        .from(messages)
        .innerJoin(spaces, eq(messages.space_id, spaces.id))
        .where(
          and(
            eq(messages.org_id, orgId),
            inArray(messages.user_id, groupUserIds),
            eq(messages.is_deleted, false),
            gte(messages.created_at, thirtyDaysAgo),
            sql`(LOWER(${spaces.name}) LIKE '%random%' OR LOWER(${spaces.name}) LIKE '%watercooler%' OR LOWER(${spaces.name}) LIKE '%social%' OR LOWER(${spaces.name}) LIKE '%fun%')`,
            readableSpaceSql(managerId, messages.space_id, messages.org_id),
          ),
        )
        .groupBy(messages.user_id),
      db
        .select({
          user_id: wikiPages.user_id,
          recent: sql<number>`count(*) FILTER (WHERE ${wikiPages.created_at} >= ${fourteenDaysAgo})::int`.as('recent'),
          baseline: sql<number>`count(*) FILTER (WHERE ${wikiPages.created_at} >= ${sixtyDaysAgo} AND ${wikiPages.created_at} < ${thirtyDaysAgo})::int`.as('baseline'),
        })
        .from(wikiPages)
        .where(
          and(
            eq(wikiPages.org_id, orgId),
            isNotNull(wikiPages.user_id),
            inArray(wikiPages.user_id, groupUserIds),
            eq(wikiPages.is_deleted, false),
            gte(wikiPages.created_at, sixtyDaysAgo),
            visibleWikiPageCondition(managerId, orgId),
          ),
        )
        .groupBy(wikiPages.user_id),
      db.execute<{ user_id: string; count: number }>(sql`
        SELECT uid AS user_id, count(DISTINCT ${wikiPages.id})::int AS count
        FROM ${wikiPages}, unnest(${wikiPages.referenced_user_ids}) AS uid
        WHERE ${wikiPages.org_id} = ${orgId}
          AND ${wikiPages.is_deleted} = false
          AND ${wikiPages.tags} @> ARRAY['commitment']::text[]
          AND ${wikiPages.updated_at} < NOW() - INTERVAL '30 days'
          AND uid IN (${sql.join(groupUserIds.map((id) => sql`${id}`), sql`, `)})
          AND ${visibleWikiPageCondition(managerId, orgId)}
        GROUP BY uid
      `),
    ]);

    for (const row of socialRows) {
      socialByMgrUser.set(`${managerId}\0${row.user_id}`, {
        recent: Number(row.recent ?? 0),
        baseline: Number(row.baseline ?? 0),
      });
    }
    for (const row of authorshipRows) {
      if (!row.user_id) continue;
      authorshipByMgrUser.set(`${managerId}\0${row.user_id}`, {
        recent: Number(row.recent ?? 0),
        baseline: Number(row.baseline ?? 0),
      });
    }
    for (const row of stalledRows.rows) {
      stalledByMgrUser.set(`${managerId}\0${row.user_id}`, Number(row.count ?? 0));
    }

    // Group by timezone inside this manager bucket for late-night activity + task overload.
    const byTz = new Map<string, string[]>();
    for (const member of group) {
      const ids = byTz.get(member.resolvedTz) ?? [];
      ids.push(member.userId);
      byTz.set(member.resolvedTz, ids);
    }

    for (const [tz, tzUserIds] of byTz) {
      if (opts?.signal?.aborted) {
        throw opts.signal.reason instanceof Error ? opts.signal.reason : new Error('burnout-detect aborted');
      }
      const lastDay = calendarDayInZone(tz, 14);
      const [lateNightRows, taskRows] = await Promise.all([
        db
          .select({
            user_id: messages.user_id,
            count: sql<number>`count(DISTINCT DATE(${messages.created_at} AT TIME ZONE 'UTC' AT TIME ZONE ${tz}))::int`.as('count'),
          })
          .from(messages)
          .where(
            and(
              eq(messages.org_id, orgId),
              inArray(messages.user_id, tzUserIds),
              eq(messages.is_deleted, false),
              gte(messages.created_at, fourteenDaysAgo),
              sql`EXTRACT(HOUR FROM ${messages.created_at} AT TIME ZONE 'UTC' AT TIME ZONE ${tz}) >= 22`,
              readableSpaceSql(managerId, messages.space_id, messages.org_id),
            ),
          )
          .groupBy(messages.user_id),
        db.execute<{ user_id: string; count: number }>(sql`
          SELECT u.user_id, count(DISTINCT ${tasks.id})::int AS count
          FROM ${tasks}
          LEFT JOIN ${taskAssignees} ON ${taskAssignees.task_id} = ${tasks.id}
          CROSS JOIN LATERAL (VALUES (${tasks.assignee_id}), (${taskAssignees.user_id})) AS u(user_id)
          WHERE ${tasks.org_id} = ${orgId}
            AND ${tasks.is_deleted} = false
            AND ${tasks.status} IN ('todo', 'in_progress', 'in_review')
            AND ${tasks.due_date} IS NOT NULL
            AND ${dueDaySql} <= ${lastDay}::date
            AND ${visibleTaskSql(managerId)}
            AND u.user_id IN (${sql.join(tzUserIds.map((id) => sql`${id}`), sql`, `)})
          GROUP BY u.user_id
        `),
      ]);
      for (const row of lateNightRows) {
        lateNightByMgrUser.set(`${managerId}\0${row.user_id}`, Number(row.count ?? 0));
      }
      for (const row of taskRows.rows) {
        taskOverloadByMgrUser.set(`${managerId}\0${row.user_id}`, Number(row.count ?? 0));
      }
    }
  }

  const notEvaluated = 'Not evaluated: no baseline built only from content the recipient can read';

  for (const [managerId, group] of byManager) {
    for (const member of group) {
      if (opts?.signal?.aborted) {
        throw opts.signal.reason instanceof Error ? opts.signal.reason : new Error('burnout-detect aborted');
      }
      try {
        const key = `${managerId}\0${member.userId}`;
        const signals: BurnoutSignal[] = [];

        // --- SIGNAL 1: Working hours shift (weight 0.135) ---
        signals.push({
          name: 'working_hours_shift',
          weight: 0.135,
          detected: false,
          detail: notEvaluated,
        });

        // --- SIGNAL 2: Declining sentiment (weight 0.135) ---
        signals.push({
          name: 'declining_sentiment',
          weight: 0.135,
          detected: false,
          detail: notEvaluated,
        });

        // --- SIGNAL 3: Social withdrawal (weight 0.09) ---
        const social = socialByMgrUser.get(key) ?? { recent: 0, baseline: 0 };
        const baselinePer14Days = (social.baseline / 30) * 14;
        let socialWithdrawalDetected = false;
        let socialWithdrawalDetail = 'Social engagement within normal range';
        if (baselinePer14Days > 2 && social.recent < baselinePer14Days * 0.4) {
          socialWithdrawalDetected = true;
          const dropPercent = Math.round(((baselinePer14Days - social.recent) / baselinePer14Days) * 100);
          socialWithdrawalDetail = `Social channel activity dropped ${dropPercent}% compared to 30-day baseline`;
        }
        signals.push({
          name: 'social_withdrawal',
          weight: 0.09,
          detected: socialWithdrawalDetected,
          detail: socialWithdrawalDetail,
        });

        // --- SIGNAL 4: Response time degradation (weight 0.135) ---
        signals.push({
          name: 'response_time_degradation',
          weight: 0.135,
          detected: false,
          detail: notEvaluated,
        });

        // --- SIGNAL 5: Overwork (weight 0.225) ---
        const lateNightDays = lateNightByMgrUser.get(key) ?? 0;
        let overworkDetected = false;
        let overworkDetail = 'Work hours within normal range';
        if (lateNightDays >= 5) {
          overworkDetected = true;
          overworkDetail = `${lateNightDays} days with late-night activity (after 10 PM) in the last 14 days`;
        }
        signals.push({
          name: 'overwork',
          weight: 0.225,
          detected: overworkDetected,
          detail: overworkDetail,
        });

        // --- SIGNAL 6: Wiki authorship overload (weight 0.09) ---
        const authorship = authorshipByMgrUser.get(key) ?? { recent: 0, baseline: 0 };
        const baseline14d = authorship.baseline / 2.14;
        let authorshipDetected = false;
        let authorshipRatio = 0;
        if (baseline14d > 0 && authorship.recent >= 3) {
          authorshipRatio = authorship.recent / baseline14d;
          authorshipDetected = authorshipRatio > 3;
        }
        signals.push({
          name: 'authorship_overload',
          weight: 0.09,
          detected: authorshipDetected,
          detail: {
            recent_14d: authorship.recent,
            baseline_14d: Math.round(baseline14d * 100) / 100,
            ratio: Math.round(authorshipRatio * 100) / 100,
          },
        });

        // --- SIGNAL 7: Stalled commitments (weight 0.09) ---
        const stalledCount = stalledByMgrUser.get(key) ?? 0;
        signals.push({
          name: 'stalled_commitments',
          weight: 0.09,
          detected: stalledCount >= stalledThreshold,
          detail: { stalled_count: stalledCount, threshold: stalledThreshold },
        });

        // --- SIGNAL 8: Task overload (weight 0.10) ---
        const activeDueSoonCount = taskOverloadByMgrUser.get(key) ?? 0;
        signals.push({
          name: 'task_overload',
          weight: 0.10,
          detected: activeDueSoonCount > taskOverloadThreshold,
          detail: { active_due_soon_count: activeDueSoonCount, threshold: taskOverloadThreshold },
        });

        // --- 5B: Score Calculation ---
        const burnoutScore = signals.reduce(
          (sum, signal) => sum + (signal.detected ? signal.weight : 0),
          0,
        );

        if (burnoutScore < 0.5) {
          // Below the alert threshold: nothing is stored.
          continue;
        }

        // --- 5C: Alert Generation (score >= 0.5) ---
        // PRIVACY: Generate a sensitive alert message. NEVER quote specific messages. Only describe patterns.
        const detectedDetails = signals.filter((s) => s.detected).map((s) => s.detail);
        const fallbackAlert = `${member.name} is showing changes in work patterns that may indicate strain: ${detectedDetails.join('; ')}. Consider scheduling a casual check-in to see how they're doing.`;
        let alertMessage = fallbackAlert;
        if (aiEnabled && orgConfig) {
          try {
            const alertPrompt = `You are generating a private, sensitive notification for a manager about a team member showing signs of strain.

Signals detected for ${member.name}:
${signals.filter((s) => s.detected).map((s) => `- ${s.detail}`).join('\n')}

Burnout score: ${burnoutScore.toFixed(2)} (0-1 scale)

RULES:
- NEVER quote specific messages. Only describe patterns.
- NEVER use the word "burnout". Frame as "signs of strain" or "changes in work patterns".
- Be empathetic and constructive.
- Suggest 1-2 concrete actions the manager can take.
- Keep it to 3-4 sentences.`;

            const alertResponse = await llm({
              task: 'summarize',
              messages: [{ role: 'user', content: alertPrompt }],
              maxTokens: 300,
              orgConfig,
            });

            alertMessage = alertResponse.text || fallbackAlert;
          } catch (err) {
            console.error(`[burnout-detect] LLM alert generation failed for ${logId(member.userId)}:`);
            alertMessage = fallbackAlert;
          }
        }

        // Insert burnout alert
        // PRIVACY: Never include message content in alerts. Only patterns.
        await db.insert(burnoutAlerts).values({
          org_id: orgId,
          user_id: member.userId,
          alerted_to: managerId,
          signals: signals.map((s) => ({
            name: s.name,
            weight: s.weight,
            detected: s.detected,
            detail: s.detail,
          })),
          confidence: burnoutScore,
          status: 'active',
        });

        const burnoutAlertsEnabled = alertsEnabledByManager.get(managerId) ?? true;

        if (burnoutAlertsEnabled) {
          // Create notification for manager
          const [notice] = await db.insert(notifications).values({
            org_id: orgId,
            user_id: managerId,
            type: 'system',
            title: `Signs of strain detected for ${member.name}`,
            body: alertMessage,
            metadata: {
              type: 'burnout_alert',
              subject_user_id: member.userId,
              confidence: burnoutScore,
            },
          }).returning();
          if (notice) await syncNotificationToAttention(notice, { deliver: false }).catch(() => console.warn('[burnout-detect] notice attention copy failed'));

          // Live, if they still lead the workspace: writing it takes a while.
          if (notice) await emitVisibleNotifications([notice]).catch(() => console.warn('[burnout-detect] live notice failed'));
        }

        console.log(`[burnout-detect] Alert created for <redacted> (score: <redacted>) — notified manager ${logId(managerId)}`
        );
      } catch (err) {
        if (opts?.signal?.aborted) throw err;
        console.error(`[burnout-detect] Error processing member ${logId(member.userId)}:`);
        // Continue to next member
      }
    }
  }
}
