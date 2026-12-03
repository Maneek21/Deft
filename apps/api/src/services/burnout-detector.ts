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
import { getOrgAIConfig } from '../lib/org-ai-config.js';
import {
  orgMembers,
  users,
  orgs,
  messages,
  spaces,
  peoplePatterns,
  burnoutAlerts,
  managerSettings,
  notifications,
  wikiPages,
  tasks,
  taskAssignees,
} from '@deft/db/schema';
import { eq, and, gte, lt, sql, isNotNull, or } from 'drizzle-orm';
import { emitToUser } from '../socket.js';
import { readableSpaceSql } from '../lib/space-visibility.js';
import { visibleWikiPageCondition } from '../lib/wiki-visibility.js';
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
        sql`${tasks.due_date} < NOW() + INTERVAL '14 days'`,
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

export async function detectBurnout(orgId: string): Promise<void> {
  // Get org timezone
  const [org] = await db
    .select({ timezone: orgs.timezone })
    .from(orgs)
    .where(eq(orgs.id, orgId))
    .limit(1);

  const orgTimezone = org?.timezone ?? 'UTC';

  // BYOK — resolve once, reuse for all per-member llm() calls below.
  const orgConfig = await getOrgAIConfig(orgId);

  // Get all active org members
  const members = await db
    .select({
      userId: orgMembers.user_id,
      name: users.name,
      timezone: users.timezone,
      role: orgMembers.role,
    })
    .from(orgMembers)
    .innerJoin(users, eq(orgMembers.user_id, users.id))
    .where(
      and(
        eq(orgMembers.org_id, orgId),
        eq(orgMembers.is_active, true),
      ),
    );

  // The org's owners and admins. The alert about a member goes to one of them
  // (never the member), and every signal is computed from that recipient's
  // view, so it is chosen before anything is read.
  const managers = await db
    .select({ userId: orgMembers.user_id })
    .from(orgMembers)
    .where(
      and(
        eq(orgMembers.org_id, orgId),
        eq(orgMembers.is_active, true),
        sql`${orgMembers.role} IN ('owner', 'admin')`,
      ),
    );

  const now = new Date();
  const fourteenDaysAgo = new Date(now.getTime() - 14 * 24 * 60 * 60 * 1000);
  const thirtyDaysAgo = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);

  for (const member of members) {
    try {
      const recipient = managers.find((m) => m.userId !== member.userId);
      if (!recipient) continue;
      const managerId = recipient.userId;

      const signals: BurnoutSignal[] = [];

      // Weights renormalized from the original 7-signal composite (summing to 1.0)
      // after adding SIGNAL 8 (task_overload @ 0.10). Each existing signal is
      // scaled by 0.9 to preserve proportions while carving out 0.10.
      //   working_hours_shift        0.15 → 0.135
      //   declining_sentiment        0.15 → 0.135
      //   social_withdrawal          0.10 → 0.09
      //   response_time_degradation  0.15 → 0.135
      //   overwork                   0.25 → 0.225
      //   authorship_overload        0.10 → 0.09
      //   stalled_commitments        0.10 → 0.09
      //   task_overload              (new) 0.10
      // Total = 1.00

      // SIGNALS 1, 2 and 4 (working hours shift, declining sentiment, response
      // time degradation) compare against a per-person baseline. The only
      // baselines are the shared people_patterns rows, built from every message
      // the person sent (private rooms and DMs included), so they cannot be
      // narrowed to what the recipient can read. They are recorded as not
      // evaluated. (The fields they read were never written by the pattern
      // analysis, so they could not fire before either.)
      const notEvaluated = 'Not evaluated: no baseline built only from content the recipient can read';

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
      // Count messages in social/non-work spaces the recipient can read
      const [recentSocialRow] = await db
        .select({ count: sql<number>`count(*)::int` })
        .from(messages)
        .innerJoin(spaces, eq(messages.space_id, spaces.id))
        .where(
          and(
            eq(messages.org_id, orgId),
            eq(messages.user_id, member.userId),
            eq(messages.is_deleted, false),
            gte(messages.created_at, fourteenDaysAgo),
            sql`(LOWER(${spaces.name}) LIKE '%random%' OR LOWER(${spaces.name}) LIKE '%watercooler%' OR LOWER(${spaces.name}) LIKE '%social%' OR LOWER(${spaces.name}) LIKE '%fun%')`,
            readableSpaceSql(managerId, messages.space_id, messages.org_id),
          ),
        );
      const recentSocialCount = Number(recentSocialRow?.count ?? 0);

      // 30-day baseline: average per 14-day window
      const [baselineSocialRow] = await db
        .select({ count: sql<number>`count(*)::int` })
        .from(messages)
        .innerJoin(spaces, eq(messages.space_id, spaces.id))
        .where(
          and(
            eq(messages.org_id, orgId),
            eq(messages.user_id, member.userId),
            eq(messages.is_deleted, false),
            gte(messages.created_at, thirtyDaysAgo),
            sql`(LOWER(${spaces.name}) LIKE '%random%' OR LOWER(${spaces.name}) LIKE '%watercooler%' OR LOWER(${spaces.name}) LIKE '%social%' OR LOWER(${spaces.name}) LIKE '%fun%')`,
            readableSpaceSql(managerId, messages.space_id, messages.org_id),
          ),
        );
      const baselineSocialCount = Number(baselineSocialRow?.count ?? 0);
      // Normalize baseline to 14-day equivalent
      const baselinePer14Days = (baselineSocialCount / 30) * 14;

      let socialWithdrawalDetected = false;
      let socialWithdrawalDetail = 'Social engagement within normal range';

      if (baselinePer14Days > 2 && recentSocialCount < baselinePer14Days * 0.4) {
        socialWithdrawalDetected = true;
        const dropPercent = Math.round(((baselinePer14Days - recentSocialCount) / baselinePer14Days) * 100);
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
      // Count days with messages after 10 PM in user's timezone, in spaces the
      // recipient can read
      const userTimezone = member.timezone ?? orgTimezone;

      const [lateNightRow] = await db
        .select({ count: sql<number>`count(DISTINCT DATE(${messages.created_at} AT TIME ZONE ${userTimezone}))::int` })
        .from(messages)
        .where(
          and(
            eq(messages.org_id, orgId),
            eq(messages.user_id, member.userId),
            eq(messages.is_deleted, false),
            gte(messages.created_at, fourteenDaysAgo),
            sql`EXTRACT(HOUR FROM ${messages.created_at} AT TIME ZONE ${userTimezone}) >= 22`,
            readableSpaceSql(managerId, messages.space_id, messages.org_id),
          ),
        );
      const lateNightDays = Number(lateNightRow?.count ?? 0);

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
      const authorshipSignal = await detectAuthorshipOverload(member.userId, orgId, managerId);
      signals.push(authorshipSignal);

      // --- SIGNAL 7: Stalled commitments (weight 0.09) ---
      const stalledCommitmentsSignal = await detectStalledCommitments(member.userId, orgId, managerId);
      signals.push(stalledCommitmentsSignal);

      // --- SIGNAL 8: Task overload (weight 0.10) ---
      const taskOverloadSignal = await detectTaskOverload(member.userId, orgId, managerId);
      signals.push(taskOverloadSignal);

      // --- 5B: Score Calculation ---
      const burnoutScore = signals.reduce(
        (sum, signal) => sum + (signal.detected ? signal.weight : 0),
        0,
      );

      if (burnoutScore < 0.3) {
        // Ignore — no significant signals
        continue;
      }

      if (burnoutScore >= 0.3 && burnoutScore < 0.5) {
        // Log in peoplePatterns for tracking but don't alert
        await db
          .insert(peoplePatterns)
          .values({
            org_id: orgId,
            user_id: member.userId,
            pattern_type: 'activity_trend',
            pattern_data: {
              burnout_score: burnoutScore,
              signals: signals.filter((s) => s.detected).map((s) => s.name),
              recorded_at: now.toISOString(),
            },
          })
          .onConflictDoUpdate({
            target: [peoplePatterns.org_id, peoplePatterns.user_id, peoplePatterns.pattern_type],
            set: {
              pattern_data: sql`jsonb_set(COALESCE(${peoplePatterns.pattern_data}::jsonb, '{}'::jsonb), '{burnout_score}', ${sql.raw(`'${burnoutScore}'::jsonb`)})`,
            },
          });
        continue;
      }

      // --- 5C: Alert Generation (score >= 0.5) ---

      // PRIVACY: Generate a sensitive alert message. NEVER quote specific messages. Only describe patterns.
      const detectedDetails = signals.filter((s) => s.detected).map((s) => s.detail);
      const fallbackAlert = `${member.name} is showing changes in work patterns that may indicate strain: ${detectedDetails.join('; ')}. Consider scheduling a casual check-in to see how they're doing.`;
      let alertMessage: string;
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

      // Check manager settings before notifying
      const [mgrSettings] = await db
        .select()
        .from(managerSettings)
        .where(
          and(
            eq(managerSettings.user_id, managerId),
            eq(managerSettings.org_id, orgId),
          ),
        )
        .limit(1);

      const burnoutAlertsEnabled = mgrSettings?.burnout_alerts_enabled ?? true;

      if (burnoutAlertsEnabled) {
        // Create notification for manager
        await db.insert(notifications).values({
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
        });

        // Emit via socket
        emitToUser(orgId, managerId, 'notification:new', {
          type: 'system',
          title: `Signs of strain detected for ${member.name}`,
          body: alertMessage,
        });
      }

      console.log(`[burnout-detect] Alert created for <redacted> (score: <redacted>) — notified manager ${logId(managerId)}`
      );
    } catch (err) {
      console.error(`[burnout-detect] Error processing member ${logId(member.userId)}:`);
      // Continue to next member
    }
  }
}
