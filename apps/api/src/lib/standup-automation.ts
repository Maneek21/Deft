import { emitCurrentMessageToSpaceViewers } from './agent-message-run-details.js';
import { and, desc, eq, gte, inArray, lte, sql } from 'drizzle-orm';
import {
  automationRuns,
  messages,
  orgs,
  projects,
  spaces,
  spaceMembers,
  standups,
  taskActivity,
  tasks,
  users,
} from '@deft/db/schema';
import { db } from './db.js';
import { claimAutomationRun, failAutomationRun, updateAutomationRun } from './automation-runs.js';
import { isStandupDue, localClockAt, standupRunKeyFor } from './automation-schedule.js';
import {
  parseGroundedDraft,
  renderStandupDraft,
  standupDraftSchema,
  type StandupDraft,
} from './automation-synthesis.js';
import { runAgentQuery } from './agent-runner.js';
import { ensureDeftyMembership, DEFTY_NAME } from './ensure-defty-membership.js';
import { resolveReasonProvider } from './org-ai-config.js';
import { getIO } from '../socket.js';
import { overdueSql } from './task-dates.js';
import { unrestrictedTaskCondition } from './task-visibility.js';

/**
 * Recorded on every standup built only from content every workspace member
 * may read (unrestricted tasks in live projects, public spaces).
 */
export const STANDUP_MEMBERS_AUDIENCE = 'workspace_members';

/**
 * Workspace members read standups recorded for the members audience. Any
 * other stored standup is readable by owners/admins and by its recorded
 * author only.
 */
export function standupReadableBy(
  standup: { generated_by: string; raw_data: unknown },
  viewer: { id: string; role?: string | null },
): boolean {
  if (viewer.role === 'owner' || viewer.role === 'admin') return true;
  if (viewer.role !== 'member') return false;
  const raw = standup.raw_data;
  if (raw && typeof raw === 'object' && (raw as Record<string, unknown>).audience === STANDUP_MEMBERS_AUDIENCE) return true;
  return standup.generated_by === viewer.id;
}

type StandupEvidence = {
  source_id: string;
  kind: 'completed_task' | 'active_task' | 'overdue_task' | 'chat_activity';
  text: string;
};

/** "1 message was posted in #general." / "3 messages were posted in #general." */
export function chatActivityEvidenceText(count: number, spaceName: string) {
  return count === 1
    ? `1 message was posted in #${spaceName}.`
    : `${count} messages were posted in #${spaceName}.`;
}

function taskKey(prefix: string | null, number: number) {
  return prefix ? `${prefix}-${number}` : `Task ${number}`;
}

function fallbackDraft(evidence: StandupEvidence[]): StandupDraft {
  const items = (kind: StandupEvidence['kind'], max: number) => evidence
    .filter((entry) => entry.kind === kind)
    .slice(0, max)
    .map((entry) => ({ text: entry.text, source_ids: [entry.source_id] }));
  return {
    done: items('completed_task', 4),
    in_progress: [
      ...items('active_task', 4),
      ...items('chat_activity', 1),
    ].slice(0, 5),
    blocked: items('overdue_task', 4),
  };
}

async function gatherStandupEvidence(orgId: string, now: Date, today: string, reader: Pick<typeof db, 'select'> = db) {
  const since = new Date(now.getTime() - 24 * 60 * 60_000);
  // The standup is an org-wide artifact: it is posted to the default channel
  // and shown on every member's dashboard. Only tasks every member may see
  // (not restricted, in a live project) can contribute titles or owners.
  const orgVisibleTask = and(
    unrestrictedTaskCondition(),
    eq(projects.is_deleted, false),
  );
  const completedRows = await reader
    .select({
      task_id: tasks.id,
      number: tasks.number,
      title: tasks.title,
      prefix: projects.prefix,
      assignee_name: users.name,
      changed_at: taskActivity.created_at,
    })
    .from(taskActivity)
    .innerJoin(tasks, eq(taskActivity.task_id, tasks.id))
    .innerJoin(projects, eq(tasks.project_id, projects.id))
    .leftJoin(users, eq(tasks.assignee_id, users.id))
    .where(and(
      eq(tasks.org_id, orgId),
      eq(tasks.is_deleted, false),
      eq(taskActivity.field, 'status'),
      eq(taskActivity.new_value, 'done'),
      gte(taskActivity.created_at, since),
      orgVisibleTask,
    ))
    .orderBy(desc(taskActivity.created_at));

  const activeRows = await reader
    .select({
      task_id: tasks.id,
      number: tasks.number,
      title: tasks.title,
      status: tasks.status,
      prefix: projects.prefix,
      assignee_name: users.name,
    })
    .from(tasks)
    .innerJoin(projects, eq(tasks.project_id, projects.id))
    .leftJoin(users, eq(tasks.assignee_id, users.id))
    .where(and(
      eq(tasks.org_id, orgId),
      eq(tasks.is_deleted, false),
      gte(tasks.updated_at, since),
      sql`${tasks.status} NOT IN ('done', 'cancelled')`,
      orgVisibleTask,
    ))
    .orderBy(desc(tasks.updated_at))
    .limit(12);

  const overdueRows = await reader
    .select({
      task_id: tasks.id,
      number: tasks.number,
      title: tasks.title,
      prefix: projects.prefix,
      assignee_name: users.name,
      due_date: tasks.due_date,
    })
    .from(tasks)
    .innerJoin(projects, eq(tasks.project_id, projects.id))
    .leftJoin(users, eq(tasks.assignee_id, users.id))
    .where(and(
      eq(tasks.org_id, orgId),
      eq(tasks.is_deleted, false),
      overdueSql(today),
      sql`${tasks.status} NOT IN ('done', 'cancelled')`,
      orgVisibleTask,
    ))
    .orderBy(tasks.due_date)
    .limit(8);

  const chatRows = await reader
    .select({
      space_id: spaces.id,
      space_name: spaces.name,
      count: sql<number>`count(*)::int`,
    })
    .from(messages)
    .innerJoin(spaces, eq(messages.space_id, spaces.id))
    .where(and(
      eq(messages.org_id, orgId),
      eq(messages.is_deleted, false),
      eq(spaces.type, 'public'),
      gte(messages.created_at, since),
    ))
    .groupBy(spaces.id, spaces.name);

  const seenCompleted = new Set<string>();
  const evidence: StandupEvidence[] = [];
  for (const row of completedRows) {
    if (seenCompleted.has(row.task_id)) continue;
    seenCompleted.add(row.task_id);
    evidence.push({
      source_id: `task:${row.task_id}`,
      kind: 'completed_task',
      text: `${taskKey(row.prefix, row.number)} ${row.title} was completed${row.assignee_name ? ` by ${row.assignee_name}` : ''}.`,
    });
  }
  for (const row of activeRows) {
    evidence.push({
      source_id: `task:${row.task_id}`,
      kind: 'active_task',
      text: `${taskKey(row.prefix, row.number)} ${row.title} is ${row.status.replaceAll('_', ' ')}${row.assignee_name ? ` with ${row.assignee_name}` : ''}.`,
    });
  }
  for (const row of overdueRows) {
    evidence.push({
      source_id: `task:${row.task_id}`,
      kind: 'overdue_task',
      text: `${taskKey(row.prefix, row.number)} ${row.title} is overdue${row.assignee_name ? ` with ${row.assignee_name}` : ''}.`,
    });
  }
  for (const row of chatRows) {
    evidence.push({
      source_id: `space:${row.space_id}`,
      kind: 'chat_activity',
      text: chatActivityEvidenceText(Number(row.count), row.space_name),
    });
  }
  return evidence;
}

async function synthesizeStandup(
  orgId: string,
  orgName: string,
  deftyUserId: string,
  evidence: StandupEvidence[],
) {
  const fallback = fallbackDraft(evidence);
  if (evidence.length === 0) {
    return { draft: fallback, generator: 'fallback' as const, model: null };
  }
  const provider = await resolveReasonProvider(orgId);
  if (!provider.apiKey && provider.provider !== 'ollama') {
    return { draft: fallback, generator: 'fallback' as const, model: null };
  }
  try {
    const response = await runAgentQuery({
      orgId,
      orgName,
      userId: deftyUserId,
      mode: 'chat_mention',
      skipVerification: true,
      maxIterations: 2,
      // The standup is posted for every member: it is written from the
      // prepared evidence alone, never from Defty's own reads.
      toolPolicy: 'none',
      systemPromptOverride: 'You are Defty preparing the daily standup. Use only the supplied evidence. Do not invent people, work, blockers, or source IDs. Do not call tools. Return JSON only.',
      content: `Return JSON only with keys done, in_progress, blocked. Each value is an array of {"text": string, "source_ids": string[]}. Keep each text under 180 characters and cite at least one supplied source per item.\n\nEvidence:\n${JSON.stringify(evidence)}`,
    });
    const draft = parseGroundedDraft(
      response.text,
      standupDraftSchema,
      new Set(evidence.map((entry) => entry.source_id)),
      // The evidence is non-empty here, so an empty draft would misreport the day.
      { sectionLimits: { done: 5, in_progress: 5, blocked: 5 }, minItems: 1, evidenceText: evidence.map((entry) => entry.text).join(' ') },
    );
    return { draft, generator: 'agent' as const, model: response.model };
  } catch (error) {
    console.error('[standup-automation] Grounded synthesis failed; using fallback:');
    return { draft: fallback, generator: 'fallback' as const, model: null };
  }
}

const DAY_MS = 24 * 60 * 60_000;

/**
 * Claims today's run in the workspace's time zone. The zone is read and the
 * run claimed while the workspace row is locked, as a change of zone locks it
 * (routes/workspace.ts), so two scans on either side of a change find each
 * other's run.
 */
async function claimStandupRun(input: { orgId: string; requestedByUserId?: string; now: Date; whenDue?: boolean }) {
  const { orgId, now } = input;
  return db.transaction(async (tx) => {
    const [org] = await tx.select({ name: orgs.name, timezone: orgs.timezone, created_at: orgs.created_at }).from(orgs)
      .where(eq(orgs.id, orgId)).limit(1).for('no key update');
    if (!org) throw new Error('Org not found');
    const timezone = org.timezone || 'UTC';
    const local = localClockAt(now, timezone);
    if (!local) throw new Error(`Invalid org timezone: ${org.timezone}`);
    // The scan read the zone before this workspace's turn came; it may have changed since.
    if (input.whenDue && !isStandupDue(now, timezone, org.created_at).due) return null;

    // On a workspace's first day a scheduled standup with nothing to report is
    // not posted. Nothing is claimed, so a person can still ask for one.
    if (!input.requestedByUserId
      && localClockAt(org.created_at, timezone)?.dateKey === local.dateKey
      && (await gatherStandupEvidence(orgId, now, local.dateKey, tx)).length === 0) return null;

    // Today's run started less than two days ago, and so did any that took today's date in another zone.
    const recent = await tx.select({ idempotency_key: automationRuns.idempotency_key, scheduled_for: automationRuns.scheduled_for })
      .from(automationRuns).where(and(
        eq(automationRuns.org_id, orgId),
        eq(automationRuns.kind, 'standup'),
        gte(automationRuns.scheduled_for, new Date(now.getTime() - 2 * DAY_MS)),
        lte(automationRuns.scheduled_for, new Date(now.getTime() + 2 * DAY_MS)),
      )).orderBy(desc(automationRuns.scheduled_for));
    const claim = await claimAutomationRun({
      orgId,
      kind: 'standup',
      idempotencyKey: standupRunKeyFor(orgId, local, timezone, recent),
      scheduledFor: now,
      context: { date_key: local.dateKey, requested_by: input.requestedByUserId ?? null },
    }, tx);
    return { org, local, claim };
  });
}

export async function generateDailyStandup(input: {
  orgId: string;
  requestedByUserId?: string;
  now?: Date;
  /** For the scheduled scan: nothing is posted before the standup time of the workspace's current zone. */
  whenDue?: boolean;
}) {
  const now = input.now ?? new Date();
  const claimed = await claimStandupRun({ ...input, now });
  if (!claimed) return { standup: null, run: null, alreadyExisted: false };
  const { org, local, claim } = claimed;
  if (!claim.claimed) {
    const [existing] = claim.run.result_entity_id
      ? await db.select().from(standups).where(eq(standups.id, claim.run.result_entity_id)).limit(1)
      : [];
    return { standup: existing ?? null, run: claim.run, alreadyExisted: true };
  }

  try {
    await updateAutomationRun(claim.run.id, { status: 'gathering_context', startedAt: now });
    const evidence = await gatherStandupEvidence(input.orgId, now, local.dateKey);
    const deftyUserId = await ensureDeftyMembership(input.orgId);
    const synthesis = await synthesizeStandup(input.orgId, org.name, deftyUserId, evidence);
    const summary = renderStandupDraft(synthesis.draft);

    // The standup row, its channel message and the run's delivered state are
    // written in one transaction under a row lock on the run, so a failed or
    // reclaimed (stale) run can never leave a posted standup behind that a
    // retry would post again. Realtime emission happens only after commit.
    const delivery = await db.transaction(async (tx) => {
      const [lockedRun] = await tx.select({
        status: automationRuns.status,
        result_entity_id: automationRuns.result_entity_id,
      }).from(automationRuns)
        .where(eq(automationRuns.id, claim.run.id))
        .for('update');
      if (lockedRun?.result_entity_id) {
        const [existing] = await tx.select().from(standups)
          .where(and(eq(standups.id, lockedRun.result_entity_id), eq(standups.org_id, input.orgId)))
          .limit(1);
        if (existing) {
          const [run] = lockedRun.status === 'delivered'
            ? await tx.select().from(automationRuns).where(eq(automationRuns.id, claim.run.id))
            : await tx.update(automationRuns)
              .set({ status: 'delivered', error: null, completed_at: new Date() })
              .where(eq(automationRuns.id, claim.run.id))
              .returning();
          return { standup: existing, run: run ?? null, message: null, alreadyExisted: true };
        }
      }

      const [standup] = await tx.insert(standups).values({
        org_id: input.orgId,
        date: now,
        generated_by: deftyUserId,
        summary,
        raw_data: {
          audience: STANDUP_MEMBERS_AUDIENCE,
          date_key: local.dateKey,
          generator: synthesis.generator,
          model: synthesis.model,
          evidence,
          draft: synthesis.draft,
        },
      }).returning();
      if (!standup) throw new Error('Standup insert returned no row');

      const [defaultSpace] = await tx.select({ id: spaces.id }).from(spaces)
        .where(and(
          eq(spaces.org_id, input.orgId),
          eq(spaces.is_default, true),
          eq(spaces.is_archived, false),
          inArray(spaces.type, ['public', 'private']),
        )).limit(1);
      let message: typeof messages.$inferSelect | null = null;
      if (defaultSpace) {
        await tx.insert(spaceMembers).values({ space_id: defaultSpace.id, user_id: deftyUserId })
          .onConflictDoNothing();
        const [inserted] = await tx.insert(messages).values({
          org_id: input.orgId,
          space_id: defaultSpace.id,
          user_id: deftyUserId,
          content: `**Daily standup**\n\n${summary}`,
          metadata: { automation_run_id: claim.run.id, generator: synthesis.generator },
        }).returning();
        message = inserted ?? null;
      }

      const [run] = await tx.update(automationRuns).set({
        status: 'delivered',
        generator: synthesis.generator,
        output: { draft: synthesis.draft, model: synthesis.model, message_id: message?.id ?? null },
        result_entity_id: standup.id,
        error: null,
        completed_at: new Date(),
      }).where(eq(automationRuns.id, claim.run.id)).returning();
      return { standup, run: run ?? null, message, alreadyExisted: false };
    });

    if (delivery.message) {
      // Only the destination channel's members (the `space:` room joined after
      // a membership check) may receive the post, never the whole-org room.
      await emitCurrentMessageToSpaceViewers(getIO(), delivery.message.space_id, 'message:new', {
        ...delivery.message,
        user_name: DEFTY_NAME,
        user_avatar: null,
      });
    }
    return { standup: delivery.standup, run: delivery.run, alreadyExisted: delivery.alreadyExisted };
  } catch (error) {
    await failAutomationRun(claim.run.id, error);
    throw error;
  }
}
