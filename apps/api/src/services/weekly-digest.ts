// Service: Weekly Digest — generates a comprehensive weekly summary for managers
import { db } from '../lib/db.js';
import { llm } from '../lib/llm.js';
import { getOrgAIConfig, hasAnyAIProvider } from '../lib/org-ai-config.js';
import {
  tasks,
  taskActivity,
  wikiPages,
  agentNudges,
  burnoutAlerts,
  users,
  projects,
} from '@deft/db/schema';
import { eq, and, gte, inArray, sql, desc } from 'drizzle-orm';
import { velocityCalculator, workloadAnalyzer } from './team-analytics.js';
import { calendarDayInZone, getOrgTimezone, overdueSql } from '../lib/task-dates.js';
import { unrestrictedTaskCondition } from '../lib/task-visibility.js';
import { decisionState } from '../lib/wiki-low-confidence.js';
import { visibleWikiPageCondition } from '../lib/wiki-visibility.js';

export type OrgWeeklyDigestStats = {
  now: Date;
  oneWeekAgo: Date;
  velocity: Awaited<ReturnType<typeof velocityCalculator>>;
  completedCount: number;
  createdCount: number;
  overdueCount: number;
  openBlockers: number;
  resolvedBlockers: number;
  notableWins: Array<{
    title: string;
    number: number;
    prefix: string;
    assignee: string | null;
  }>;
  overloadedMemberNames: string[];
  aiEnabled: boolean;
};

export async function computeOrgWeeklyDigestStats(
  orgId: string,
  now = new Date(),
): Promise<OrgWeeklyDigestStats> {
  const today = calendarDayInZone(await getOrgTimezone(orgId), 0, now);
  const oneWeekAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
  const blockerCutoff = new Date(now.getTime() - 26 * 60 * 60 * 1000);

  const [
    velocity,
    [completedRow],
    [createdRow],
    [overdueRow],
    [openBlockersRow],
    [resolvedBlockersRow],
    notableWins,
    workload,
    aiEnabled,
  ] = await Promise.all([
    velocityCalculator(orgId),
    db
      .select({ count: sql<number>`count(*)::int` })
      .from(taskActivity)
      .innerJoin(tasks, eq(taskActivity.task_id, tasks.id))
      .where(
        and(
          eq(tasks.org_id, orgId),
          eq(tasks.is_deleted, false),
          // The digest goes to several people: no restricted task (lib/task-visibility.ts).
          unrestrictedTaskCondition(),
          eq(taskActivity.action, 'status_changed'),
          sql`${taskActivity.new_value} = 'done'`,
          gte(taskActivity.created_at, oneWeekAgo),
        ),
      ),
    db
      .select({ count: sql<number>`count(*)::int` })
      .from(tasks)
      .where(
        and(
          eq(tasks.org_id, orgId),
          eq(tasks.is_deleted, false),
          // The digest goes to several people: no restricted task (lib/task-visibility.ts).
          unrestrictedTaskCondition(),
          gte(tasks.created_at, oneWeekAgo),
        ),
      ),
    db
      .select({ count: sql<number>`count(*)::int` })
      .from(tasks)
      .where(
        and(
          eq(tasks.org_id, orgId),
          eq(tasks.is_deleted, false),
          // The digest goes to several people: no restricted task (lib/task-visibility.ts).
          unrestrictedTaskCondition(),
          sql`${tasks.status} NOT IN ('done', 'cancelled')`,
          // Written for several people: the workspace's day (lib/task-dates.ts).
          overdueSql(today),
        ),
      ),
    // Blockers: the tasks that are stalled or overdue now. A task still so is
    // nudged again every day by the hourly check, so it is counted once.
    db
      .select({ count: sql<number>`count(DISTINCT ${agentNudges.task_id})::int` })
      .from(agentNudges)
      .innerJoin(tasks, eq(tasks.id, agentNudges.task_id))
      .where(
        and(
          eq(agentNudges.org_id, orgId),
          eq(agentNudges.is_dismissed, false),
          inArray(agentNudges.nudge_type, ['stalled', 'overdue']),
          gte(agentNudges.created_at, blockerCutoff),
          eq(tasks.is_deleted, false),
          sql`${tasks.status} NOT IN ('done', 'cancelled')`,
          // A nudge about a restricted task is not counted (lib/task-visibility.ts).
          unrestrictedTaskCondition(),
        ),
      ),
    db
      .select({ count: sql<number>`count(*)::int` })
      .from(agentNudges)
      .innerJoin(tasks, eq(tasks.id, agentNudges.task_id))
      .where(
        and(
          eq(agentNudges.org_id, orgId),
          eq(agentNudges.is_dismissed, true),
          gte(agentNudges.updated_at, oneWeekAgo),
          unrestrictedTaskCondition(),
        ),
      ),
    // Notable wins — recently completed high-priority tasks
    db
      .select({
        title: tasks.title,
        number: tasks.number,
        prefix: projects.prefix,
        assignee: users.name,
      })
      .from(taskActivity)
      .innerJoin(tasks, eq(taskActivity.task_id, tasks.id))
      .innerJoin(projects, eq(tasks.project_id, projects.id))
      .leftJoin(users, eq(tasks.assignee_id, users.id))
      .where(
        and(
          eq(tasks.org_id, orgId),
          eq(tasks.is_deleted, false),
          // The digest goes to several people: no restricted task (lib/task-visibility.ts).
          unrestrictedTaskCondition(),
          eq(taskActivity.action, 'status_changed'),
          sql`${taskActivity.new_value} = 'done'`,
          gte(taskActivity.created_at, oneWeekAgo),
          sql`${tasks.priority} IN ('p0', 'p1')`,
        ),
      )
      .limit(5),
    workloadAnalyzer(orgId),
    hasAnyAIProvider(orgId),
  ]);

  return {
    now,
    oneWeekAgo,
    velocity,
    completedCount: Number(completedRow?.count ?? 0),
    createdCount: Number(createdRow?.count ?? 0),
    overdueCount: Number(overdueRow?.count ?? 0),
    openBlockers: Number(openBlockersRow?.count ?? 0),
    resolvedBlockers: Number(resolvedBlockersRow?.count ?? 0),
    notableWins,
    overloadedMemberNames: workload.members.filter((m) => m.status === 'overloaded').map((m) => m.name),
    aiEnabled,
  };
}

export async function generateWeeklyDigest(
  managerId: string,
  orgId: string,
  opts?: { orgStats?: OrgWeeklyDigestStats; signal?: AbortSignal },
): Promise<string> {
  if (opts?.signal?.aborted) {
    throw opts.signal.reason instanceof Error ? opts.signal.reason : new Error('weekly-digest aborted');
  }

  const stats = opts?.orgStats ?? await computeOrgWeeklyDigestStats(orgId);
  const { oneWeekAgo } = stats;

  // Per-manager visibility-filtered queries:
  // Decisions made this week (sourced from wiki_pages WHERE type='decision')
  // and burnout alerts directed to this recipient.
  const [weekDecisions, activeBurnoutAlerts] = await Promise.all([
    db
      .select({
        decision_text: wikiPages.title,
        type: wikiPages.type,
        tags: wikiPages.tags,
        decided_by_name: users.name,
      })
      .from(wikiPages)
      .leftJoin(users, eq(wikiPages.user_id, users.id))
      .where(
        and(
          eq(wikiPages.org_id, orgId),
          eq(wikiPages.type, 'decision'),
          eq(wikiPages.is_deleted, false),
          // The worker generates once per recipient; filter before either AI or fallback.
          visibleWikiPageCondition(managerId, orgId),
          gte(wikiPages.created_at, oneWeekAgo),
        ),
      )
      .orderBy(desc(wikiPages.created_at))
      .limit(10),
    db
      .select({
        user_name: users.name,
        confidence: burnoutAlerts.confidence,
      })
      .from(burnoutAlerts)
      .innerJoin(users, eq(burnoutAlerts.user_id, users.id))
      .where(
        and(
          eq(burnoutAlerts.org_id, orgId),
          eq(burnoutAlerts.status, 'active'),
          // Each alert is built from what its one recipient can read
          // (services/burnout-detector.ts): only that recipient's digest uses it.
          eq(burnoutAlerts.alerted_to, managerId),
        ),
      ),
  ]);

  // Build the data for the LLM
  const digestData = {
    velocity: {
      this_week: stats.velocity.weeks[3]?.completed ?? 0,
      avg_prior_weeks: stats.velocity.avg_velocity,
      trend: stats.velocity.trend,
    },
    tasks: {
      completed: stats.completedCount,
      created: stats.createdCount,
      overdue: stats.overdueCount,
    },
    decisions: weekDecisions.map((d) => ({
      decision: d.decision_text,
      by: d.decided_by_name,
      ...decisionState(d),
    })),
    blockers: {
      open: stats.openBlockers,
      resolved_this_week: stats.resolvedBlockers,
    },
    notable_wins: stats.notableWins.map(
      (w) => `${w.prefix}-${w.number}: ${w.title} (${w.assignee || 'unassigned'})`,
    ),
    risks: {
      overloaded_members: stats.overloadedMemberNames,
      burnout_alerts: activeBurnoutAlerts.map((a) => ({
        person: a.user_name,
        confidence: a.confidence,
      })),
    },
  };

  if (opts?.signal?.aborted) {
    throw opts.signal.reason instanceof Error ? opts.signal.reason : new Error('weekly-digest aborted');
  }

  // Gate LLM on configured AI provider
  if (!stats.aiEnabled) {
    return generateFallbackDigest(digestData);
  }

  // Generate digest with LLM
  try {
    const orgConfig = await getOrgAIConfig(orgId);
    const response = await llm({
      task: 'reason',
      orgConfig,
      system: `You are a management assistant writing a weekly team digest. Write a clear, scannable summary in markdown format. Structure it as:

## Weekly Digest

### Velocity
Brief note on trend.

### Wins
Bullet list of notable accomplishments.

### Decisions
Key decisions made this week.

### Risks & Blockers
Items needing attention.

### Recommendations
2-3 specific actions the manager should take.

Keep it under 400 words. Be direct and actionable.`,
      messages: [
        {
          role: 'user',
          content: `Generate the weekly digest from this data:\n${JSON.stringify(digestData, null, 2)}`,
        },
      ],
      maxTokens: 800,
    });

    return response.text || generateFallbackDigest(digestData);
  } catch {
    return generateFallbackDigest(digestData);
  }
}

function generateFallbackDigest(data: any): string {
  const lines: string[] = [];
  lines.push('## Weekly Digest\n');

  lines.push('### Velocity');
  lines.push(
    `- ${data.tasks.completed} tasks completed this week (trend: ${data.velocity.trend})`,
  );
  lines.push(`- ${data.tasks.created} new tasks created`);
  if (data.tasks.overdue > 0) {
    lines.push(`- **${data.tasks.overdue} tasks overdue**`);
  }
  lines.push('');

  if (data.notable_wins.length > 0) {
    lines.push('### Wins');
    for (const win of data.notable_wins) {
      lines.push(`- ${win}`);
    }
    lines.push('');
  }

  if (data.decisions.length > 0) {
    lines.push('### Decisions');
    for (const d of data.decisions.slice(0, 5)) {
      lines.push(`- ${d.decision} (by ${d.by ?? 'agent'}${d.is_reversed ? ', reversed' : ''})`);
    }
    lines.push('');
  }

  if (data.blockers.open > 0 || data.risks.overloaded_members.length > 0) {
    lines.push('### Risks & Blockers');
    if (data.blockers.open > 0) {
      lines.push(`- ${data.blockers.open} open blocker(s)`);
    }
    if (data.risks.overloaded_members.length > 0) {
      lines.push(`- Overloaded: ${data.risks.overloaded_members.join(', ')}`);
    }
    if (data.risks.burnout_alerts.length > 0) {
      lines.push(`- ${data.risks.burnout_alerts.length} burnout alert(s) active`);
    }
    lines.push('');
  }

  return lines.join('\n');
}
