// Service: Manager Pulse — generates team health cards, action items, and summary for managers
import { db } from '../lib/db.js';
import { llm } from '../lib/llm.js';
import { getOrgAIConfig, hasAnyAIProvider } from '../lib/org-ai-config.js';
import {
  tasks,
  messages,
  agentNudges,
  managerSettings,
  teamHealthSnapshots,
} from '@deft/db/schema';
import { eq, and, gte, inArray, sql } from 'drizzle-orm';
import { visibleTaskCondition, visibleTaskSql } from '../lib/task-visibility.js';
import { readableSpaceSql } from '../lib/space-visibility.js';
import { teamPeople, workloadByPerson, workloadDays } from '../lib/team-workload.js';

type HealthStatus = 'green' | 'yellow' | 'red';

interface HealthCard {
  userId: string;
  name: string;
  status: HealthStatus;
  insight: string;
  activeTasks: number;
  overdueTasks: number;
  messageCount: number;
  blockers: string[];
}

interface ActionItem {
  userId: string;
  name: string;
  action: string;
  urgency: 'high' | 'medium' | 'low';
}

export type ManagerPulseOptions = {
  settings?: typeof managerSettings.$inferSelect | null;
  signal?: AbortSignal;
};

/**
 * The pulse is written for one owner or admin (`managerId`). Every number in
 * it, and everything sent to the model, comes only from content that person
 * can read: messages in spaces they can read (readableSpaceSql), tasks they
 * can see (visibleTaskSql). The shared people_patterns rows are not read:
 * they are built from every message a person sent, private rooms and DMs
 * included, so they cannot be narrowed to one reader.
 */
export async function generateManagerPulse(
  managerId: string,
  orgId: string,
  opts?: ManagerPulseOptions,
): Promise<{ healthCards: HealthCard[]; actionItems: ActionItem[]; wins: string[]; summary: string }> {
  if (opts?.signal?.aborted) {
    throw opts.signal.reason instanceof Error ? opts.signal.reason : new Error('manager-pulse aborted');
  }
  // Get manager settings (or defaults)
  const settings = opts?.settings !== undefined
    ? opts.settings
    : (await db
      .select()
      .from(managerSettings)
      .where(and(eq(managerSettings.user_id, managerId), eq(managerSettings.org_id, orgId)))
      .limit(1))[0] ?? null;

  const overloadThreshold = settings?.overload_threshold ?? 6;

  // Everyone but the manager, in a fixed order, or the cards, actions, wins and
  // model prompt can change order between two runs over the same data.
  const members = await teamPeople(orgId, managerId);
  const memberIds = members.map((m) => m.userId);

  const now = new Date();
  const yesterday = new Date(now.getTime() - 24 * 60 * 60 * 1000);

  // The health word stands beside the numbers of the Team card, so it goes by
  // the same tasks and the same days, the workspace's (lib/team-workload.ts).
  // Only tasks the manager may see (lib/task-visibility.ts), each for everyone it is assigned to.
  const [workload, messageCountRows, blockerNudgeRows] = await Promise.all([
    workloadByPerson(orgId, {
      readable: [visibleTaskCondition(managerId, orgId)], days: await workloadDays(orgId), finishedDays: 7,
    }),
    memberIds.length === 0
      ? Promise.resolve([])
      : db
        .select({
          user_id: messages.user_id,
          count: sql<number>`count(*)::int`.as('count'),
        })
        .from(messages)
        .where(
          and(
            eq(messages.org_id, orgId),
            inArray(messages.user_id, memberIds),
            eq(messages.is_deleted, false),
            gte(messages.created_at, yesterday),
            readableSpaceSql(managerId, messages.space_id, messages.org_id),
          ),
        )
        .groupBy(messages.user_id),
    memberIds.length === 0
      ? Promise.resolve([])
      : db
        .select({
          user_id: agentNudges.user_id,
          message: agentNudges.message,
        })
        .from(agentNudges)
        .innerJoin(tasks, eq(tasks.id, agentNudges.task_id))
        .where(
          and(
            eq(agentNudges.org_id, orgId),
            eq(tasks.is_deleted, false),
            // Only nudges about tasks the manager may see (lib/task-visibility.ts).
            visibleTaskSql(managerId),
            inArray(agentNudges.user_id, memberIds),
            eq(agentNudges.nudge_type, 'stalled'),
            eq(agentNudges.is_dismissed, false),
            gte(agentNudges.created_at, yesterday),
          ),
        ),
  ]);

  const messageCountByUser = new Map(messageCountRows.map((row) => [row.user_id, Number(row.count ?? 0)]));
  const blockersByUser = new Map<string, string[]>();
  for (const row of blockerNudgeRows) {
    if (!row.user_id) continue;
    const list = blockersByUser.get(row.user_id) ?? [];
    list.push(row.message);
    blockersByUser.set(row.user_id, list);
  }

  const healthCards: HealthCard[] = [];
  const actionItems: ActionItem[] = [];
  const wins: string[] = [];

  for (const member of members) {
    // 1. Active tasks: in flight, so not the backlog.
    const activeTasks = workload.get(member.userId)?.active ?? 0;

    // 2. Overdue tasks
    const overdueTasks = workload.get(member.userId)?.overdue ?? 0;

    // 3. Messages sent yesterday, in spaces the manager can read
    const messageCount = messageCountByUser.get(member.userId) ?? 0;

    // 4. Blocked signals — stalled nudges in last 24h
    const blockers = blockersByUser.get(member.userId) ?? [];

    // 5. Classify health
    let yellowSignals = 0;

    // Overdue tasks
    if (overdueTasks > 0) {
      yellowSignals++;
    }

    // Workload above threshold
    if (activeTasks > overloadThreshold) {
      yellowSignals++;
    }

    let status: HealthStatus;
    if (blockers.length > 0 || yellowSignals >= 2) {
      status = 'red';
    } else if (yellowSignals >= 1) {
      status = 'yellow';
    } else {
      // Check for near-zero activity
      if (messageCount === 0 && activeTasks === 0) {
        status = 'yellow';
      } else {
        status = 'green';
      }
    }

    // Build insight string
    const insights: string[] = [];
    if (blockers.length > 0) insights.push(`Blocked: ${blockers.length} stalled item(s)`);
    if (overdueTasks > 0) insights.push(`${overdueTasks} overdue task(s)`);
    if (activeTasks > overloadThreshold) insights.push(`High workload: ${activeTasks} active tasks`);
    if (insights.length === 0) {
      insights.push('On track — normal activity levels');
    }

    const card: HealthCard = {
      userId: member.userId,
      name: member.name,
      status,
      insight: insights.join('. '),
      activeTasks,
      overdueTasks,
      messageCount,
      blockers,
    };

    healthCards.push(card);

    // Track wins — tasks completed this week
    const completedThisWeek = workload.get(member.userId)?.done ?? 0;
    if (completedThisWeek > 0) {
      wins.push(`${member.name} completed ${completedThisWeek} task(s) this week`);
    }
  }

  // --- 3B: Generate action items from health cards ---
  for (const card of healthCards) {
    if (card.status === 'red') {
      if (card.blockers.length > 0) {
        actionItems.push({
          userId: card.userId,
          name: card.name,
          action: `${card.name} is blocked. Consider reassigning or checking in.`,
          urgency: 'high',
        });
      } else {
        actionItems.push({
          userId: card.userId,
          name: card.name,
          action: `${card.name} has multiple warning signals. Schedule a 1:1 check-in.`,
          urgency: 'high',
        });
      }
    }

    if (card.activeTasks > overloadThreshold) {
      actionItems.push({
        userId: card.userId,
        name: card.name,
        action: `${card.name}'s workload (${card.activeTasks} tasks) is above threshold. Redistribute?`,
        urgency: 'medium',
      });
    }
  }

  // --- 3C: Generate summary via LLM (gated on configured AI provider) ---
  let summary: string;
  if (opts?.signal?.aborted) {
    throw opts.signal.reason instanceof Error ? opts.signal.reason : new Error('manager-pulse aborted');
  }
  if (!(await hasAnyAIProvider(orgId))) {
    summary = buildFallbackSummary(healthCards, actionItems, wins);
  } else {
    try {
      const prompt = `You are Deft, an AI workspace assistant helping a manager understand their team's health.

Here are the team health cards:
${JSON.stringify(healthCards, null, 2)}

Here are the suggested action items:
${JSON.stringify(actionItems, null, 2)}

Here are recent wins:
${JSON.stringify(wins, null, 2)}

Write a concise (3-5 sentence) daily team pulse summary for the manager. Highlight:
1. Overall team health (how many green/yellow/red)
2. Top priority action item if any
3. A positive highlight (wins)

Be direct and helpful. Use a warm but professional tone.`;

      const orgConfig = await getOrgAIConfig(orgId);
      const response = await llm({
        task: 'reason',
        messages: [{ role: 'user', content: prompt }],
        maxTokens: 500,
        orgConfig,
      });

      summary = response.text || buildFallbackSummary(healthCards, actionItems, wins);
    } catch (err) {
      console.error('[manager-pulse] LLM error, using fallback summary:');
      summary = buildFallbackSummary(healthCards, actionItems, wins);
    }
  }

  // Store in teamHealthSnapshots
  await db.insert(teamHealthSnapshots).values({
    org_id: orgId,
    snapshot_date: now,
    team_data: {
      healthCards,
      actionItems,
      wins,
      summary,
      generated_for: managerId,
    },
    generated_by: managerId,
  });

  return { healthCards, actionItems, wins, summary };
}

function buildFallbackSummary(
  healthCards: HealthCard[],
  actionItems: ActionItem[],
  wins: string[],
): string {
  const green = healthCards.filter((c) => c.status === 'green').length;
  const yellow = healthCards.filter((c) => c.status === 'yellow').length;
  const red = healthCards.filter((c) => c.status === 'red').length;

  const lines: string[] = [];
  lines.push(`Team pulse: ${green} on track, ${yellow} need attention, ${red} critical.`);

  if (actionItems.length > 0) {
    lines.push(`Top action: ${actionItems[0]!.action}`);
  }

  if (wins.length > 0) {
    lines.push(`Wins: ${wins[0]}`);
  }

  return lines.join(' ');
}
