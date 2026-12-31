import { logId, logNumber } from '../lib/log-metadata.js';
// People Graph — nightly processing service for Deft Manager Intelligence
// Builds interaction matrices, extracts expertise, analyzes patterns, detects relationships
import { db } from '../lib/db.js';
import { llm } from '../lib/llm.js';
import { getOrgAIConfig, hasAnyAIProvider } from '../lib/org-ai-config.js';
import {
  messages,
  spaces,
  spaceMembers,
  users,
  orgMembers,
  tasks,
  taskActivity,
  peopleInteractions,
  peopleExpertise,
  peoplePatterns,
  peopleRelationships,
  wikiPages,
  wikiLinks,
  labels,
  taskLabels,
} from '@deft/db/schema';
import { eq, and, gte, sql, inArray, desc, asc } from 'drizzle-orm';
import { unrestrictedTaskCondition } from '../lib/task-visibility.js';
import { workspaceReadableSpaceSql } from '../lib/space-visibility.js';
import { workspaceWikiPageCondition } from '../lib/wiki-visibility.js';

export type PeopleGraphOptions = {
  signal?: AbortSignal;
  deadlineMs?: number;
};

class PeopleGraphStoppedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PeopleGraphStoppedError';
  }
}

const UPSERT_CHUNK_SIZE = 200;

function throwIfStopped(opts?: PeopleGraphOptions): void {
  if (opts?.signal?.aborted) {
    throw opts.signal.reason instanceof Error
      ? opts.signal.reason
      : new PeopleGraphStoppedError('people-graph aborted');
  }
  if (opts?.deadlineMs !== undefined && Date.now() >= opts.deadlineMs) {
    throw new PeopleGraphStoppedError('people-graph budget exceeded');
  }
}

function chunkArray<T>(items: T[], size = UPSERT_CHUNK_SIZE): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

// The People Graph is shared by the whole workspace: Defty's find_expert,
// get_team_dynamics, analyze_skills_gap and get_team_health, and the 1:1
// prep, read it for people other than its subjects. So it is built only from
// content every member can read: messages in public, unarchived rooms
// (workspaceReadableSpaceSql), unrestricted tasks (unrestrictedTaskCondition)
// and org wiki pages (workspaceWikiPageCondition). A private room, a DM, a group DM
// or an archived room adds nothing to it.

/** Messages of `orgId` in a room every member can read. */
function workspaceReadableMessage(orgId: string) {
  return and(eq(messages.org_id, orgId), workspaceReadableSpaceSql(messages.space_id, messages.org_id));
}

// ═══ INTERACTION MATRIX ═══

/**
 * Build/update the interaction matrix for an org based on last 24h of messages
 * in rooms every member can read (no DMs, group DMs, private or archived
 * rooms, so dm_count no longer grows).
 * For channel messages: interaction between sender and each other space member.
 * For @mentions: +2 interaction_count, +1 mention_count.
 * For thread replies: increment thread_co_participation between replier and parent author.
 */
export async function buildInteractionMatrix(orgId: string, opts?: PeopleGraphOptions): Promise<void> {
  throwIfStopped(opts);
  const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000);

  // Messages from the last 24 hours in rooms every member can read
  const recentMessages = await db
    .select({
      id: messages.id,
      space_id: messages.space_id,
      user_id: messages.user_id,
      content: messages.content,
      parent_id: messages.parent_id,
      created_at: messages.created_at,
    })
    .from(messages)
    .where(
      and(
        workspaceReadableMessage(orgId),
        eq(messages.is_deleted, false),
        gte(messages.created_at, cutoff),
      ),
    );

  if (recentMessages.length === 0) return;

  // Collect all unique space IDs
  const spaceIds = [...new Set(recentMessages.map((m) => m.space_id))];

  // Fetch space members for all relevant spaces
  const memberRows = await db
    .select({ space_id: spaceMembers.space_id, user_id: spaceMembers.user_id })
    .from(spaceMembers)
    .where(inArray(spaceMembers.space_id, spaceIds));

  const spaceMembersMap = new Map<string, string[]>();
  for (const row of memberRows) {
    const members = spaceMembersMap.get(row.space_id) || [];
    members.push(row.user_id);
    spaceMembersMap.set(row.space_id, members);
  }

  // Build a map of message ID -> author for thread resolution
  // First collect parent IDs we need
  const parentIds = recentMessages
    .filter((m) => m.parent_id)
    .map((m) => m.parent_id!);
  const parentAuthorMap = new Map<string, string>();

  if (parentIds.length > 0) {
    const uniqueParentIds = [...new Set(parentIds)];
    const parentMessages = await db
      .select({ id: messages.id, user_id: messages.user_id })
      .from(messages)
      .where(and(workspaceReadableMessage(orgId), inArray(messages.id, uniqueParentIds)));
    for (const pm of parentMessages) {
      parentAuthorMap.set(pm.id, pm.user_id);
    }
  }

  // Accumulator: key = "userA:userB" (sorted), value = deltas
  type InteractionDelta = {
    interaction_count: number;
    dm_count: number;
    mention_count: number;
    thread_co_participation: number;
  };
  const deltas = new Map<string, InteractionDelta>();

  function pairKey(a: string, b: string): string {
    return a < b ? `${a}:${b}` : `${b}:${a}`;
  }

  function addDelta(userA: string, userB: string, field: keyof InteractionDelta, amount: number) {
    if (userA === userB) return;
    const key = pairKey(userA, userB);
    const existing = deltas.get(key) || {
      interaction_count: 0,
      dm_count: 0,
      mention_count: 0,
      thread_co_participation: 0,
    };
    existing[field] += amount;
    deltas.set(key, existing);
  }

  for (const msg of recentMessages) {
    const members = spaceMembersMap.get(msg.space_id) || [];

    // Channel message: interaction between sender and each other space member
    for (const memberId of members) {
      if (memberId !== msg.user_id) {
        addDelta(msg.user_id, memberId, 'interaction_count', 1);
      }
    }

    // @mentions: look for @user patterns in content
    const mentionMatches = msg.content.match(/@([a-zA-Z0-9_-]+)/g);
    if (mentionMatches) {
      // Check if the message content contains user IDs directly (common in rich text editors)
      for (const memberId of members) {
        if (memberId !== msg.user_id && msg.content.includes(memberId)) {
          addDelta(msg.user_id, memberId, 'interaction_count', 2);
          addDelta(msg.user_id, memberId, 'mention_count', 1);
        }
      }
    }

    // Thread replies: increment thread_co_participation between replier and parent author
    if (msg.parent_id) {
      const parentAuthor = parentAuthorMap.get(msg.parent_id);
      if (parentAuthor && parentAuthor !== msg.user_id) {
        addDelta(msg.user_id, parentAuthor, 'thread_co_participation', 1);
      }
    }
  }

  // Batch-upsert all deltas into peopleInteractions
  const now = new Date();
  const rows = [...deltas.entries()].map(([key, delta]) => {
    const [userAId, userBId] = key.split(':');
    return {
      org_id: orgId,
      user_a_id: userAId!,
      user_b_id: userBId!,
      interaction_count: delta.interaction_count,
      dm_count: delta.dm_count,
      mention_count: delta.mention_count,
      thread_co_participation: delta.thread_co_participation,
      recency_weighted_score: delta.interaction_count + delta.dm_count + delta.mention_count + delta.thread_co_participation,
      last_interaction_at: now,
    };
  });

  for (const chunk of chunkArray(rows)) {
    throwIfStopped(opts);
    await db
      .insert(peopleInteractions)
      .values(chunk)
      .onConflictDoUpdate({
        target: [peopleInteractions.org_id, peopleInteractions.user_a_id, peopleInteractions.user_b_id],
        set: {
          interaction_count: sql`${peopleInteractions.interaction_count} + excluded.interaction_count`,
          dm_count: sql`${peopleInteractions.dm_count} + excluded.dm_count`,
          mention_count: sql`${peopleInteractions.mention_count} + excluded.mention_count`,
          thread_co_participation: sql`${peopleInteractions.thread_co_participation} + excluded.thread_co_participation`,
          recency_weighted_score: sql`${peopleInteractions.recency_weighted_score} * 0.95 + excluded.recency_weighted_score`,
          last_interaction_at: sql`excluded.last_interaction_at`,
          updated_at: sql`excluded.updated_at`,
        },
      });
  }

  console.log(`[people-graph] Interaction matrix built for org ${logId(orgId)}: ${logNumber(deltas.size)} pairs updated`);
}

// ═══ EXPERTISE EXTRACTION ═══

/**
 * Extract expertise topics from messages using LLM classification.
 * Batches messages in groups of 50, calls Haiku to extract 1-3 topics per message.
 * Also processes completed tasks for topic extraction.
 */
export async function extractExpertise(orgId: string, opts?: PeopleGraphOptions): Promise<void> {
  throwIfStopped(opts);
  const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000);

  // Accumulator: key = "userId\0topic", value = delta
  const expertiseDeltas = new Map<string, number>();
  const taskExpertiseDeltas = new Map<string, number>();

  const aiEnabled = await hasAnyAIProvider(orgId);
  if (aiEnabled) {
    // BYOK — resolve once, reuse across all batches below.
    const orgConfig = await getOrgAIConfig(orgId);

    // Recent messages in rooms every member can read (no DMs, group DMs,
    // private or archived rooms): only these reach the model.
    const recentMessages = await db
      .select({
        id: messages.id,
        user_id: messages.user_id,
        content: messages.content,
        space_id: messages.space_id,
      })
      .from(messages)
      .where(
        and(
          workspaceReadableMessage(orgId),
          eq(messages.is_deleted, false),
          gte(messages.created_at, cutoff),
        ),
      );

    // Process messages in batches of 50
    for (let i = 0; i < recentMessages.length; i += 50) {
      throwIfStopped(opts);
      const batch = recentMessages.slice(i, i + 50);

      const messagesForPrompt = batch.map((m, idx) => ({
        idx,
        user_id: m.user_id,
        content: m.content.slice(0, 300), // Truncate for the prompt only
      }));

      const prompt = `Extract expertise topics from these messages. For each message, output 1-3 short topic labels (e.g. "react", "database", "ci/cd", "design", "security", "onboarding", "payments").

Messages:
${messagesForPrompt.map((m) => `[${m.idx}] ${m.content}`).join('\n')}

Respond ONLY with valid JSON array. Each element: { "idx": number, "topics": string[] }
If a message has no clear expertise topic, use an empty topics array.`;

      try {
        const response = await llm({
          task: 'extract',
          messages: [{ role: 'user', content: prompt }],
          maxTokens: 1024,
          orgConfig,
        });

        // Parse JSON from response
        const jsonMatch = response.text.match(/\[[\s\S]*\]/);
        if (!jsonMatch) continue;

        const results: { idx: number; topics: string[] }[] = JSON.parse(jsonMatch[0]);

        for (const result of results) {
          if (!result.topics || !Array.isArray(result.topics)) continue;
          const msg = batch[result.idx];
          if (!msg) continue;

          for (const topic of result.topics) {
            const normalizedTopic = topic.toLowerCase().trim();
            if (!normalizedTopic || normalizedTopic.length > 50) continue;
            const key = `${msg.user_id}\0${normalizedTopic}`;
            expertiseDeltas.set(key, (expertiseDeltas.get(key) || 0) + 1);
          }
        }
      } catch (err) {
        console.error("[people-graph] Expertise extraction LLM error for batch at <redacted>:");
        // Continue with next batch
      }
    }

    // Process completed tasks in last 24h — extract topics from task titles
    throwIfStopped(opts);
    const completedTasks = await db
      .select({
        task_id: taskActivity.task_id,
        user_id: taskActivity.user_id,
        task_title: tasks.title,
      })
      .from(taskActivity)
      .innerJoin(tasks, eq(taskActivity.task_id, tasks.id))
      .where(
        and(
          eq(tasks.org_id, orgId),
          // The graph is shared by the whole workspace: no restricted or deleted task (lib/task-visibility.ts).
          unrestrictedTaskCondition(),
          eq(tasks.is_deleted, false),
          eq(taskActivity.action, 'status_changed'),
          eq(taskActivity.new_value, 'done'),
          gte(taskActivity.created_at, cutoff),
        ),
      );

    // For completed tasks, do a batch LLM call to extract topics from titles
    const taskCompletionsByUser = new Map<string, string[]>();
    for (const ct of completedTasks) {
      if (!ct.user_id) continue;
      const titles = taskCompletionsByUser.get(ct.user_id) || [];
      titles.push(ct.task_title);
      taskCompletionsByUser.set(ct.user_id, titles);
    }

    if (taskCompletionsByUser.size > 0) {
      const allTitles: { user_id: string; title: string; idx: number }[] = [];
      let idx = 0;
      for (const [userId, titles] of taskCompletionsByUser) {
        for (const title of titles) {
          allTitles.push({ user_id: userId, title, idx: idx++ });
        }
      }

      // Batch in groups of 50
      for (let i = 0; i < allTitles.length; i += 50) {
        throwIfStopped(opts);
        const batch = allTitles.slice(i, i + 50);
        const prompt = `Extract 1-3 expertise topic labels from these completed task titles:

${batch.map((t) => `[${t.idx}] ${t.title}`).join('\n')}

Respond ONLY with valid JSON array. Each element: { "idx": number, "topics": string[] }`;

        try {
          const response = await llm({
            task: 'extract',
            messages: [{ role: 'user', content: prompt }],
            maxTokens: 1024,
            orgConfig,
          });

          const jsonMatch = response.text.match(/\[[\s\S]*\]/);
          if (!jsonMatch) continue;

          const results: { idx: number; topics: string[] }[] = JSON.parse(jsonMatch[0]);
          const byIdx = new Map(batch.map((b) => [b.idx, b]));

          for (const result of results) {
            if (!result.topics || !Array.isArray(result.topics)) continue;
            const item = byIdx.get(result.idx);
            if (!item) continue;

            for (const topic of result.topics) {
              const normalizedTopic = topic.toLowerCase().trim();
              if (!normalizedTopic || normalizedTopic.length > 50) continue;
              const key = `${item.user_id}\0${normalizedTopic}`;
              taskExpertiseDeltas.set(key, (taskExpertiseDeltas.get(key) || 0) + 1);
            }
          }
        } catch (err) {
          console.error(`[people-graph] Task expertise extraction error:`);
        }
      }
    }
  }

  const now = new Date();

  // Batch-upsert task-based expertise deltas
  const taskRows = [...taskExpertiseDeltas.entries()].map(([key, count]) => {
    const sep = key.indexOf('\0');
    return {
      org_id: orgId,
      user_id: key.slice(0, sep),
      topic: key.slice(sep + 1),
      tasks_completed_count: count,
      updated_at: now,
    };
  });
  for (const chunk of chunkArray(taskRows)) {
    throwIfStopped(opts);
    await db
      .insert(peopleExpertise)
      .values(chunk)
      .onConflictDoUpdate({
        target: [peopleExpertise.org_id, peopleExpertise.user_id, peopleExpertise.topic],
        set: {
          tasks_completed_count: sql`${peopleExpertise.tasks_completed_count} + excluded.tasks_completed_count`,
          updated_at: sql`excluded.updated_at`,
        },
      });
  }

  // Batch-upsert message-based expertise deltas
  const msgRows = [...expertiseDeltas.entries()].map(([key, count]) => {
    const sep = key.indexOf('\0');
    return {
      org_id: orgId,
      user_id: key.slice(0, sep),
      topic: key.slice(sep + 1),
      message_count: count,
      expertise_score: count * 1, // Initial score from messages
      updated_at: now,
    };
  });
  for (const chunk of chunkArray(msgRows)) {
    throwIfStopped(opts);
    await db
      .insert(peopleExpertise)
      .values(chunk)
      .onConflictDoUpdate({
        target: [peopleExpertise.org_id, peopleExpertise.user_id, peopleExpertise.topic],
        set: {
          message_count: sql`${peopleExpertise.message_count} + excluded.message_count`,
          updated_at: sql`excluded.updated_at`,
        },
      });
  }

  // Recalculate expertise_score for all affected users in this org
  // expertise_score = (message_count * 1) + (question_answered_count * 5) + (mentioned_for_help_count * 8) + (tasks_completed_count * 3)
  if (taskRows.length > 0 || msgRows.length > 0) {
    throwIfStopped(opts);
    await db.execute(sql`
      UPDATE people_expertise
      SET expertise_score = (message_count * 1) + (question_answered_count * 5) + (mentioned_for_help_count * 8) + (tasks_completed_count * 3),
          updated_at = now()
      WHERE org_id = ${orgId}
    `);
  }

  // ── Wiki authorship signal ──────────────────────────────────────────────────
  // Users who author wiki pages tagged with topic X get +5 × confidence added
  // to their expertise score on X. Covers pages created in the last 24 hours
  // (matches the existing extraction cadence).
  //
  // We pull all recent pages for the org (not per-user) to avoid N+1 queries,
  // then accumulate per-user/topic deltas and upsert in one pass.
  throwIfStopped(opts);
  const recentWikiPages = await db
    .select({
      user_id: wikiPages.user_id,
      tags: wikiPages.tags,
      confidence: wikiPages.confidence,
    })
    .from(wikiPages)
    .where(
      and(
        eq(wikiPages.org_id, orgId),
        // Org pages only: a private or space page is not every member's to read.
        workspaceWikiPageCondition(),
        eq(wikiPages.is_deleted, false),
        sql`${wikiPages.created_at} > NOW() - INTERVAL '24 hours'`,
      ),
    );

  // Accumulate wiki score deltas: key = "userId\0topic", value = score delta
  const wikiScoreDeltas = new Map<string, number>();
  for (const page of recentWikiPages) {
    if (!page.user_id) continue; // agent-authored pages have no user_id
    for (const tag of page.tags ?? []) {
      if (!tag || tag === 'commitment' || tag === 'reversed') continue;
      const key = `${page.user_id}\0${tag}`;
      wikiScoreDeltas.set(key, (wikiScoreDeltas.get(key) ?? 0) + 5 * (page.confidence ?? 1));
    }
  }

  // Batch-upsert wiki-derived expertise rows and apply the score boost
  const wikiRows = [...wikiScoreDeltas.entries()].map(([key, scoreDelta]) => {
    const sep = key.indexOf('\0');
    return {
      org_id: orgId,
      user_id: key.slice(0, sep),
      topic: key.slice(sep + 1),
      expertise_score: scoreDelta,
      updated_at: now,
    };
  });
  for (const chunk of chunkArray(wikiRows)) {
    throwIfStopped(opts);
    await db
      .insert(peopleExpertise)
      .values(chunk)
      .onConflictDoUpdate({
        target: [peopleExpertise.org_id, peopleExpertise.user_id, peopleExpertise.topic],
        set: {
          expertise_score: sql`${peopleExpertise.expertise_score} + excluded.expertise_score`,
          updated_at: sql`excluded.updated_at`,
        },
      });
  }

  // ── Task-completion signal (label-driven) ─────────────────────────────────
  // When a user's task transitions to status='done' within the last 24h,
  // each label on that task becomes a topic for the assignee with a
  // `+3 × label_weight` contribution to their expertise score.
  //
  // NOTE: the `tasks` table does not carry a `completed_at` column today
  // (see packages/db/src/schema.ts). Falling back to `updated_at` with
  // `status='done'` is a close proxy — it overcounts only when a done task
  // is edited after completion, which is rare in practice. The `labels`
  // table likewise has no `weight` column, so `label_weight` defaults to 1.
  throwIfStopped(opts);
  const completedTaskLabelRows = await db
    .select({
      assignee_id: tasks.assignee_id,
      label_name: labels.name,
    })
    .from(tasks)
    .innerJoin(taskLabels, eq(taskLabels.task_id, tasks.id))
    .innerJoin(labels, eq(labels.id, taskLabels.label_id))
    .where(
      and(
        eq(tasks.org_id, orgId),
        // The graph is shared by the whole workspace: no restricted task (lib/task-visibility.ts).
        unrestrictedTaskCondition(),
        eq(tasks.status, 'done'),
        eq(tasks.is_deleted, false),
        sql`${tasks.updated_at} > NOW() - INTERVAL '24 hours'`,
      ),
    );

  // Accumulate: key = "userId\0topic", value = +3 × label_weight per completion.
  const taskLabelScoreDeltas = new Map<string, number>();
  for (const row of completedTaskLabelRows) {
    if (!row.assignee_id) continue; // unassigned → no-one gets credit
    const topic = row.label_name?.toLowerCase().trim();
    if (!topic || topic.length > 50) continue;
    const key = `${row.assignee_id}\0${topic}`;
    const labelWeight = 1; // labels table has no weight column → default 1
    taskLabelScoreDeltas.set(key, (taskLabelScoreDeltas.get(key) ?? 0) + 3 * labelWeight);
  }

  const labelRows = [...taskLabelScoreDeltas.entries()].map(([key, scoreDelta]) => {
    const sep = key.indexOf('\0');
    return {
      org_id: orgId,
      user_id: key.slice(0, sep),
      topic: key.slice(sep + 1),
      expertise_score: scoreDelta,
      updated_at: now,
    };
  });
  for (const chunk of chunkArray(labelRows)) {
    throwIfStopped(opts);
    await db
      .insert(peopleExpertise)
      .values(chunk)
      .onConflictDoUpdate({
        target: [peopleExpertise.org_id, peopleExpertise.user_id, peopleExpertise.topic],
        set: {
          expertise_score: sql`${peopleExpertise.expertise_score} + excluded.expertise_score`,
          updated_at: sql`excluded.updated_at`,
        },
      });
  }

  console.log(`[people-graph] Expertise extracted for org ${logId(orgId)}: ${logNumber(expertiseDeltas.size)} topic-user pairs; wiki signal applied for ${logNumber(wikiScoreDeltas.size)} topic-user pairs; task-completion label signal applied for ${logNumber(taskLabelScoreDeltas.size)} topic-user pairs`);
}

// ═══ PATTERN ANALYSIS ═══

/**
 * Analyze communication and activity patterns for each user in the org, from
 * messages in rooms every member can read only (the patterns are read for
 * people other than their subject: get_team_health, the 1:1 prep).
 * Patterns: active_hours, response_time, activity_trend, collaboration_preference.
 */
function firstTimestampAtOrAfter(sorted: number[], target: number): number | null {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (sorted[mid]! < target) lo = mid + 1;
    else hi = mid;
  }
  return lo < sorted.length ? sorted[lo]! : null;
}

export async function analyzePatterns(orgId: string, opts?: PeopleGraphOptions): Promise<void> {
  throwIfStopped(opts);
  // Get all active users in this org
  const orgUsers = await db
    .select({ user_id: orgMembers.user_id })
    .from(orgMembers)
    .where(and(eq(orgMembers.org_id, orgId), eq(orgMembers.is_active, true)));

  if (orgUsers.length === 0) return;

  const userIds = orgUsers.map((u) => u.user_id);
  const userIdSet = new Set(userIds);
  const now = new Date();
  const sevenDaysAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
  const fourteenDaysAgo = new Date(now.getTime() - 14 * 24 * 60 * 60 * 1000);
  const thirtyDaysAgo = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);

  // 1. Grouped active_hours (7d + 30d baseline) in one scan
  throwIfStopped(opts);
  const hourRows = await db
    .select({
      user_id: messages.user_id,
      hour: sql<number>`extract(hour from ${messages.created_at})::int`.as('hour'),
      recent_count: sql<number>`count(*) FILTER (WHERE ${messages.created_at} >= ${sevenDaysAgo})::int`.as('recent_count'),
      baseline_count: sql<number>`count(*)::int`.as('baseline_count'),
    })
    .from(messages)
    .where(
      and(
        workspaceReadableMessage(orgId),
        inArray(messages.user_id, userIds),
        eq(messages.is_deleted, false),
        gte(messages.created_at, thirtyDaysAgo),
      ),
    )
    .groupBy(messages.user_id, sql`extract(hour from ${messages.created_at})::int`);

  const hourDistByUser = new Map<string, Record<number, number>>();
  const baselineDistByUser = new Map<string, Record<number, number>>();
  const recentHourTotalByUser = new Map<string, number>();

  for (const row of hourRows) {
    const h = Number(row.hour);
    const recent = Number(row.recent_count ?? 0);
    const baseline = Number(row.baseline_count ?? 0);
    let bDist = baselineDistByUser.get(row.user_id);
    if (!bDist) {
      bDist = {};
      for (let i = 0; i < 24; i++) bDist[i] = 0;
      baselineDistByUser.set(row.user_id, bDist);
    }
    bDist[h] = baseline;

    if (recent > 0) {
      let rDist = hourDistByUser.get(row.user_id);
      if (!rDist) {
        rDist = {};
        for (let i = 0; i < 24; i++) rDist[i] = 0;
        hourDistByUser.set(row.user_id, rDist);
      }
      rDist[h] = recent;
      recentHourTotalByUser.set(row.user_id, (recentHourTotalByUser.get(row.user_id) ?? 0) + recent);
    }
  }

  // 2. Grouped message activity (recent 7d, prior 7d, thread replies, distinct channels)
  throwIfStopped(opts);
  const msgStatsRows = await db
    .select({
      user_id: messages.user_id,
      recent_count: sql<number>`count(*) FILTER (WHERE ${messages.created_at} >= ${sevenDaysAgo})::int`.as('recent_count'),
      prior_count: sql<number>`count(*) FILTER (WHERE ${messages.created_at} < ${sevenDaysAgo})::int`.as('prior_count'),
      thread_count: sql<number>`count(*) FILTER (WHERE ${messages.created_at} >= ${sevenDaysAgo} AND ${messages.parent_id} IS NOT NULL)::int`.as('thread_count'),
      channels_active: sql<number>`count(distinct ${messages.space_id}) FILTER (WHERE ${messages.created_at} >= ${sevenDaysAgo})::int`.as('channels_active'),
    })
    .from(messages)
    .where(
      and(
        workspaceReadableMessage(orgId),
        inArray(messages.user_id, userIds),
        eq(messages.is_deleted, false),
        gte(messages.created_at, fourteenDaysAgo),
      ),
    )
    .groupBy(messages.user_id);

  const msgStatsByUser = new Map(msgStatsRows.map((r) => [r.user_id, r]));

  // 3. Grouped completed tasks (recent 7d vs prior 7d)
  throwIfStopped(opts);
  const taskStatsRows = await db
    .select({
      user_id: taskActivity.user_id,
      recent_count: sql<number>`count(*) FILTER (WHERE ${taskActivity.created_at} >= ${sevenDaysAgo})::int`.as('recent_count'),
      prior_count: sql<number>`count(*) FILTER (WHERE ${taskActivity.created_at} < ${sevenDaysAgo})::int`.as('prior_count'),
    })
    .from(taskActivity)
    .innerJoin(tasks, eq(taskActivity.task_id, tasks.id))
    .where(
      and(
        eq(tasks.org_id, orgId),
        // The graph is shared by the whole workspace: no restricted or deleted task (lib/task-visibility.ts).
        unrestrictedTaskCondition(),
        eq(tasks.is_deleted, false),
        inArray(taskActivity.user_id, userIds),
        eq(taskActivity.action, 'status_changed'),
        eq(taskActivity.new_value, 'done'),
        gte(taskActivity.created_at, fourteenDaysAgo),
      ),
    )
    .groupBy(taskActivity.user_id);

  const taskStatsByUser = new Map(
    taskStatsRows
      .filter((r): r is typeof r & { user_id: string } => Boolean(r.user_id))
      .map((r) => [r.user_id, r]),
  );

  // 4. Response times: single 7d message scan (replaces per-user LIKE '%userId%' + nested LIMIT 1 N+1)
  throwIfStopped(opts);
  const recentSpaceMessages = await db
    .select({
      space_id: messages.space_id,
      user_id: messages.user_id,
      created_at: messages.created_at,
      content: messages.content,
    })
    .from(messages)
    .where(
      and(
        workspaceReadableMessage(orgId),
        eq(messages.is_deleted, false),
        gte(messages.created_at, sevenDaysAgo),
      ),
    )
    .orderBy(asc(messages.space_id), asc(messages.created_at));

  const replyTimesBySpaceUser = new Map<string, number[]>();
  const mentionsByUser = new Map<string, Array<{ spaceId: string; at: number }>>();

  for (const msg of recentSpaceMessages) {
    const at = msg.created_at.getTime();
    if (userIdSet.has(msg.user_id)) {
      const suKey = `${msg.space_id}\0${msg.user_id}`;
      let times = replyTimesBySpaceUser.get(suKey);
      if (!times) {
        times = [];
        replyTimesBySpaceUser.set(suKey, times);
      }
      times.push(at);
    }
    // Check which org users are referenced in message content without N+1 SQL LIKE scans.
    for (const targetId of userIds) {
      if (targetId === msg.user_id) continue;
      if (!msg.content.includes(targetId)) continue;
      let list = mentionsByUser.get(targetId);
      if (!list) {
        list = [];
        mentionsByUser.set(targetId, list);
      }
      list.push({ spaceId: msg.space_id, at });
    }
  }

  const patternRows: Array<{
    org_id: string;
    user_id: string;
    pattern_type: string;
    pattern_data: Record<string, unknown>;
    baseline_data: Record<string, unknown> | null;
    confidence: number;
    updated_at: Date;
  }> = [];

  for (const userId of userIds) {
    // active_hours
    const hourDistribution = hourDistByUser.get(userId) ?? (() => {
      const empty: Record<number, number> = {};
      for (let h = 0; h < 24; h++) empty[h] = 0;
      return empty;
    })();
    const activeHoursBaseline = baselineDistByUser.get(userId) ?? (() => {
      const empty: Record<number, number> = {};
      for (let h = 0; h < 24; h++) empty[h] = 0;
      return empty;
    })();
    const peakHours = Object.entries(hourDistribution)
      .sort(([, a], [, b]) => b - a)
      .slice(0, 3)
      .map(([h]) => Number(h));
    const totalHourMsgs = recentHourTotalByUser.get(userId) ?? 0;

    patternRows.push({
      org_id: orgId,
      user_id: userId,
      pattern_type: 'active_hours',
      pattern_data: { distribution: hourDistribution, peak_hours: peakHours, period_days: 7 },
      baseline_data: activeHoursBaseline,
      confidence: totalHourMsgs > 0 ? Math.min(totalHourMsgs / 50, 1.0) : 0,
      updated_at: now,
    });

    // response_time
    const responseTimes: number[] = [];
    const mentions = mentionsByUser.get(userId);
    if (mentions) {
      for (const mention of mentions) {
        const times = replyTimesBySpaceUser.get(`${mention.spaceId}\0${userId}`);
        if (!times) continue;
        const replyAt = firstTimestampAtOrAfter(times, mention.at);
        if (replyAt === null) continue;
        const diffMs = replyAt - mention.at;
        if (diffMs > 0 && diffMs < 24 * 60 * 60 * 1000) {
          responseTimes.push(diffMs);
        }
      }
    }
    const sortedResponseTimes = [...responseTimes].sort((a, b) => a - b);
    const avgResponseTime = responseTimes.length > 0
      ? responseTimes.reduce((s, t) => s + t, 0) / responseTimes.length
      : null;
    const medianResponseTime = sortedResponseTimes.length > 0
      ? sortedResponseTimes[Math.floor(sortedResponseTimes.length / 2)]
      : null;
    const p95ResponseTime = sortedResponseTimes.length > 0
      ? sortedResponseTimes[Math.floor(sortedResponseTimes.length * 0.95)]
      : null;

    patternRows.push({
      org_id: orgId,
      user_id: userId,
      pattern_type: 'response_time',
      pattern_data: {
        avg_ms: avgResponseTime,
        median_ms: medianResponseTime,
        p95_ms: p95ResponseTime,
        sample_count: responseTimes.length,
      },
      baseline_data: null,
      confidence: responseTimes.length >= 5 ? 0.8 : responseTimes.length > 0 ? 0.4 : 0,
      updated_at: now,
    });

    // activity_trend
    const msgStats = msgStatsByUser.get(userId);
    const taskStats = taskStatsByUser.get(userId);
    const recentMsgCount = Number(msgStats?.recent_count ?? 0);
    const priorMsgCount = Number(msgStats?.prior_count ?? 0);
    const recentTaskCount = Number(taskStats?.recent_count ?? 0);
    const priorTaskCount = Number(taskStats?.prior_count ?? 0);

    let trend: string;
    const totalRecent = recentMsgCount + recentTaskCount;
    const totalPrior = priorMsgCount + priorTaskCount;
    if (totalPrior === 0) {
      trend = totalRecent > 0 ? 'increasing' : 'stable';
    } else {
      const ratio = totalRecent / totalPrior;
      if (ratio > 1.3) trend = 'increasing';
      else if (ratio < 0.7) trend = 'decreasing';
      else trend = 'stable';
    }

    patternRows.push({
      org_id: orgId,
      user_id: userId,
      pattern_type: 'activity_trend',
      pattern_data: {
        recent_messages: recentMsgCount,
        prior_messages: priorMsgCount,
        recent_tasks_completed: recentTaskCount,
        prior_tasks_completed: priorTaskCount,
        trend,
      },
      baseline_data: { prior_messages: priorMsgCount, prior_tasks: priorTaskCount },
      confidence: (totalRecent + totalPrior) > 10 ? 0.8 : 0.4,
      updated_at: now,
    });

    // collaboration_preference: Public rooms only, so there is no DM share to measure
    const publicCount = recentMsgCount;
    const threadUsageRate = recentMsgCount > 0 ? Number(msgStats?.thread_count ?? 0) / recentMsgCount : 0;

    patternRows.push({
      org_id: orgId,
      user_id: userId,
      pattern_type: 'collaboration_preference',
      pattern_data: {
        public_count: publicCount,
        thread_usage_rate: Math.round(threadUsageRate * 100) / 100,
        channels_active: Number(msgStats?.channels_active ?? 0),
      },
      baseline_data: null,
      confidence: publicCount > 10 ? 0.7 : publicCount > 0 ? 0.3 : 0,
      updated_at: now,
    });
  }

  for (const chunk of chunkArray(patternRows)) {
    throwIfStopped(opts);
    await db
      .insert(peoplePatterns)
      .values(chunk)
      .onConflictDoUpdate({
        target: [peoplePatterns.org_id, peoplePatterns.user_id, peoplePatterns.pattern_type],
        set: {
          pattern_data: sql`excluded.pattern_data`,
          baseline_data: sql`excluded.baseline_data`,
          confidence: sql`excluded.confidence`,
          updated_at: sql`excluded.updated_at`,
        },
      });
  }

  console.log(`[people-graph] Patterns analyzed for org ${logId(orgId)}: ${logNumber(orgUsers.length)} users`);
}

// ═══ RELATIONSHIP DETECTION ═══

/**
 * Detect relationships between users based on interaction data and task co-assignment.
 * For pairs above the median interaction score: check for close_collaborator, mentor_mentee.
 */
export async function detectRelationships(orgId: string, opts?: PeopleGraphOptions): Promise<void> {
  throwIfStopped(opts);
  // Get all interactions for this org
  const interactions = await db
    .select()
    .from(peopleInteractions)
    .where(eq(peopleInteractions.org_id, orgId));

  if (interactions.length === 0) return;

  // Calculate median recency_weighted_score
  const scores = interactions.map((i) => i.recency_weighted_score).sort((a, b) => a - b);
  const median = scores[Math.floor(scores.length / 2)];

  // Filter to above-median pairs
  const strongPairs = interactions.filter((i) => i.recency_weighted_score > median!);

  const now = new Date();
  const strongUserIds = [...new Set(strongPairs.flatMap((p) => [p.user_a_id, p.user_b_id]))];

  // Preload project assignments and expertise totals for all users in strongPairs
  const projectsByUser = new Map<string, Set<string>>();
  const taskCountByProjectUser = new Map<string, number>();
  const expertiseByUser = new Map<string, number>();

  if (strongUserIds.length > 0) {
    throwIfStopped(opts);
    const [projectTaskRows, expertiseRows] = await Promise.all([
      db
        .select({
          project_id: tasks.project_id,
          assignee_id: tasks.assignee_id,
          count: sql<number>`count(*)::int`.as('count'),
        })
        .from(tasks)
        .where(
          and(
            eq(tasks.org_id, orgId),
            // The graph is shared by the whole workspace: no restricted task (lib/task-visibility.ts).
            unrestrictedTaskCondition(),
            eq(tasks.is_deleted, false),
            inArray(tasks.assignee_id, strongUserIds),
          ),
        )
        .groupBy(tasks.project_id, tasks.assignee_id),
      db
        .select({
          user_id: peopleExpertise.user_id,
          total_score: sql<number>`coalesce(sum(${peopleExpertise.expertise_score}), 0)::double precision`.as('total_score'),
        })
        .from(peopleExpertise)
        .where(
          and(
            eq(peopleExpertise.org_id, orgId),
            inArray(peopleExpertise.user_id, strongUserIds),
          ),
        )
        .groupBy(peopleExpertise.user_id),
    ]);

    for (const row of projectTaskRows) {
      if (!row.assignee_id) continue;
      let userProjects = projectsByUser.get(row.assignee_id);
      if (!userProjects) {
        userProjects = new Set<string>();
        projectsByUser.set(row.assignee_id, userProjects);
      }
      userProjects.add(row.project_id);
      taskCountByProjectUser.set(`${row.project_id}\0${row.assignee_id}`, Number(row.count));
    }

    for (const row of expertiseRows) {
      expertiseByUser.set(row.user_id, Number(row.total_score ?? 0));
    }
  }

  const doNothingRows: Array<typeof peopleRelationships.$inferInsert> = [];

  for (const pair of strongPairs) {
    const evidence: Record<string, any> = {
      interaction_count: pair.interaction_count,
      dm_count: pair.dm_count,
      mention_count: pair.mention_count,
      thread_co_participation: pair.thread_co_participation,
      recency_weighted_score: pair.recency_weighted_score,
    };

    // Check for task co-assignment (both assigned to tasks in the same project)
    const projectsA = projectsByUser.get(pair.user_a_id);
    const projectsB = projectsByUser.get(pair.user_b_id);
    let coAssignedCount = 0;
    if (projectsA && projectsB) {
      for (const projectId of projectsA) {
        if (!projectsB.has(projectId)) continue;
        coAssignedCount += taskCountByProjectUser.get(`${projectId}\0${pair.user_b_id}`) ?? 0;
        if (coAssignedCount >= 5) {
          coAssignedCount = 5;
          break;
        }
      }
    }

    if (coAssignedCount > 0) {
      evidence.co_assigned_tasks = coAssignedCount;

      doNothingRows.push({
        org_id: orgId,
        user_a_id: pair.user_a_id,
        user_b_id: pair.user_b_id,
        relationship_type: 'close_collaborator',
        strength: Math.min(pair.recency_weighted_score / (median! * 3), 1.0),
        direction: 'bidirectional',
        evidence,
      });
    }

    // Check for expertise asymmetry → potential mentor_mentee
    const scoreA = expertiseByUser.get(pair.user_a_id) ?? 0;
    const scoreB = expertiseByUser.get(pair.user_b_id) ?? 0;

    // If one user has significantly more expertise and they interact frequently
    if (scoreA > 0 || scoreB > 0) {
      const maxScore = Math.max(scoreA, scoreB);
      const minScore = Math.min(scoreA, scoreB);
      const asymmetry = maxScore > 0 ? (maxScore - minScore) / maxScore : 0;

      if (asymmetry > 0.5 && pair.thread_co_participation > 2) {
        const mentorId = scoreA > scoreB ? pair.user_a_id : pair.user_b_id;
        const direction = mentorId === pair.user_a_id ? 'a_to_b' : 'b_to_a';

        doNothingRows.push({
          org_id: orgId,
          user_a_id: pair.user_a_id,
          user_b_id: pair.user_b_id,
          relationship_type: 'mentor_mentee',
          strength: Math.min(asymmetry * 0.8, 1.0),
          direction,
          evidence: {
            ...evidence,
            mentor_expertise_score: maxScore,
            mentee_expertise_score: minScore,
            asymmetry,
          },
        });
      }
    }
  }

  for (const chunk of chunkArray(doNothingRows)) {
    throwIfStopped(opts);
    await db
      .insert(peopleRelationships)
      .values(chunk)
      .onConflictDoNothing();
  }

  const upsertRows: Array<typeof peopleRelationships.$inferInsert> = [];

  // ─── Wiki citation → knowledge_dependency edges ───────────────────────────
  // When user-A's wiki page links to user-B's wiki page (via wikiLinks),
  // that signals user-A relies on user-B's documented knowledge.
  throwIfStopped(opts);
  const citationPairs = await db
    .select({
      user_a: wikiPages.user_id,
      user_b: sql<string>`cited.user_id`,
      strength: sql<number>`count(*)::int`,
    })
    .from(wikiLinks)
    .innerJoin(wikiPages, eq(wikiLinks.source_page_id, wikiPages.id))
    .innerJoin(
      sql`wiki_pages AS cited`,
      sql`cited.id = ${wikiLinks.target_page_id}`,
    )
    .where(
      and(
        eq(wikiPages.org_id, orgId),
        sql`cited.org_id = ${orgId}`,
        sql`${wikiPages.user_id} IS NOT NULL`,
        sql`cited.user_id IS NOT NULL`,
        sql`${wikiPages.user_id} != cited.user_id`,
        eq(wikiPages.is_deleted, false),
        sql`cited.is_deleted = false`,
        // Both pages are org pages every member can read.
        workspaceWikiPageCondition(),
        sql`cited.id IN (SELECT ${wikiPages.id} FROM ${wikiPages} WHERE ${workspaceWikiPageCondition()})`,
      ),
    )
    .groupBy(wikiPages.user_id, sql`cited.user_id`)
    .having(sql`count(*) >= 2`);

  for (const pair of citationPairs) {
    if (!pair.user_a || !pair.user_b) continue;
    const normalizedStrength = Math.min(1, Number(pair.strength) / 10);

    upsertRows.push({
      org_id: orgId,
      user_a_id: pair.user_a,
      user_b_id: pair.user_b,
      relationship_type: 'knowledge_dependency',
      strength: normalizedStrength,
      direction: 'a_to_b',
      evidence: {
        wiki_citation_count: Number(pair.strength),
      },
      updated_at: now,
    });
  }

  // ─── delegation_chain edges ───────────────────────────────────────────────
  // user-A creates/assigns ≥5 tasks to user-B in 14 days with no reverse.
  // We use tasks.created_by as the delegator and tasks.assignee_id as the delegatee.
  const fourteenDaysAgo = new Date(now.getTime() - 14 * 24 * 60 * 60 * 1000);

  throwIfStopped(opts);
  const delegationCounts = await db
    .select({
      delegator: tasks.created_by,
      delegatee: tasks.assignee_id,
      count: sql<number>`count(*)::int`,
    })
    .from(tasks)
    .where(
      and(
        eq(tasks.org_id, orgId),
        // The graph is shared by the whole workspace: no restricted task (lib/task-visibility.ts).
        unrestrictedTaskCondition(),
        eq(tasks.is_deleted, false),
        gte(tasks.created_at, fourteenDaysAgo),
        sql`${tasks.assignee_id} IS NOT NULL`,
        sql`${tasks.created_by} != ${tasks.assignee_id}`,
      ),
    )
    .groupBy(tasks.created_by, tasks.assignee_id)
    .having(sql`count(*) >= 5`);

  // Build a lookup map: "delegator:delegatee" -> count
  const delegationMap = new Map<string, number>();
  for (const row of delegationCounts) {
    if (!row.delegatee) continue;
    delegationMap.set(`${row.delegator}:${row.delegatee}`, Number(row.count));
  }

  for (const row of delegationCounts) {
    if (!row.delegatee) continue;
    // Only emit edge if there is NO reverse delegation of ≥5
    const reverseKey = `${row.delegatee}:${row.delegator}`;
    if (delegationMap.has(reverseKey)) continue; // mutual delegation — skip

    const count = Number(row.count);
    const strength = Math.min(1, count / 20);

    upsertRows.push({
      org_id: orgId,
      user_a_id: row.delegator,
      user_b_id: row.delegatee,
      relationship_type: 'delegation_chain',
      strength,
      direction: 'a_to_b',
      evidence: { delegation_count: count, period_days: 14 },
      updated_at: now,
    });
  }

  // ─── cross_team_bridge edges ──────────────────────────────────────────────
  // A user who belongs to ≥3 distinct spaces AND has ≥2 distinct expertise topics
  // is a "bridge". We link them to their highest-scoring interaction partner.

  // Find all users with ≥3 memberships in rooms every member can read (a
  // private room, DM or group DM membership is not every member's to see)
  throwIfStopped(opts);
  const spaceMemberCounts = await db
    .select({
      user_id: spaceMembers.user_id,
      space_count: sql<number>`count(distinct ${spaceMembers.space_id})::int`,
    })
    .from(spaceMembers)
    .innerJoin(spaces, eq(spaceMembers.space_id, spaces.id))
    .where(
      and(
        eq(spaces.org_id, orgId),
        workspaceReadableSpaceSql(spaces.id, spaces.org_id),
      ),
    )
    .groupBy(spaceMembers.user_id)
    .having(sql`count(distinct ${spaceMembers.space_id}) >= 3`);

  const bridgeCandidates = new Set(spaceMemberCounts.map((r) => r.user_id));

  if (bridgeCandidates.size > 0) {
    // Filter to those with ≥2 distinct expertise topics
    const expertiseCounts = await db
      .select({
        user_id: peopleExpertise.user_id,
        topic_count: sql<number>`count(distinct ${peopleExpertise.topic})::int`,
      })
      .from(peopleExpertise)
      .where(
        and(
          eq(peopleExpertise.org_id, orgId),
          inArray(peopleExpertise.user_id, [...bridgeCandidates]),
        ),
      )
      .groupBy(peopleExpertise.user_id)
      .having(sql`count(distinct ${peopleExpertise.topic}) >= 2`);

    const confirmedBridges = new Set(expertiseCounts.map((r) => r.user_id));

    if (confirmedBridges.size > 0) {
      // Reuse already-loaded org interactions sorted by recency_weighted_score
      const sortedInteractions = [...interactions].sort(
        (a, b) => b.recency_weighted_score - a.recency_weighted_score,
      );

      // For each bridge user, collect the best interaction partner
      const bestPartner = new Map<string, { partnerId: string; score: number }>();

      for (const interaction of sortedInteractions) {
        const bridgeIsA = confirmedBridges.has(interaction.user_a_id);
        const bridgeIsB = confirmedBridges.has(interaction.user_b_id);

        // Handle bridge on the A side
        if (bridgeIsA && !confirmedBridges.has(interaction.user_b_id)) {
          const existing = bestPartner.get(interaction.user_a_id);
          if (!existing || interaction.recency_weighted_score > existing.score) {
            bestPartner.set(interaction.user_a_id, {
              partnerId: interaction.user_b_id,
              score: interaction.recency_weighted_score,
            });
          }
        }
        // Handle bridge on the B side
        if (bridgeIsB && !confirmedBridges.has(interaction.user_a_id)) {
          const existing = bestPartner.get(interaction.user_b_id);
          if (!existing || interaction.recency_weighted_score > existing.score) {
            bestPartner.set(interaction.user_b_id, {
              partnerId: interaction.user_a_id,
              score: interaction.recency_weighted_score,
            });
          }
        }
      }

      for (const [bridgeUserId, { partnerId, score }] of bestPartner) {
        const strength = Math.min(1, score / 50);

        upsertRows.push({
          org_id: orgId,
          user_a_id: bridgeUserId,
          user_b_id: partnerId,
          relationship_type: 'cross_team_bridge',
          strength,
          direction: 'a_to_b',
          evidence: { bridge_user_id: bridgeUserId, recency_weighted_score: score },
          updated_at: now,
        });
      }
    }
  }

  for (const chunk of chunkArray(upsertRows)) {
    throwIfStopped(opts);
    await db
      .insert(peopleRelationships)
      .values(chunk)
      .onConflictDoUpdate({
        target: [
          peopleRelationships.user_a_id,
          peopleRelationships.user_b_id,
          peopleRelationships.relationship_type,
        ],
        set: {
          strength: sql`excluded.strength`,
          evidence: sql`excluded.evidence`,
          updated_at: sql`excluded.updated_at`,
        },
      });
  }

  // ─── tension (intentionally stubbed) ─────────────────────────────────────
  // Tension detection requires reliable sentiment or asymmetric engagement signals.
  // The available heuristics (message-count skew + mutual @-mention count) produce
  // too many false positives on small teams and too many false negatives on async
  // communicators. Stubbed until a higher-quality signal is available (e.g. LLM
  // sentiment on sampled message pairs or explicit "block/mute" events).

  console.log(`[people-graph] Relationships detected for org ${logId(orgId)}: ${logNumber(strongPairs.length)} strong pairs analyzed, ${logNumber(citationPairs.length)} knowledge_dependency edges, <redacted> delegation_chain edges`);
}

// ═══ FULL PIPELINE ═══

/**
 * Run the complete People Graph pipeline for an org.
 * Called by the nightly cron job.
 */
export async function runFullPeopleGraph(orgId: string, opts?: PeopleGraphOptions): Promise<void> {
  const start = Date.now();
  console.log(`[people-graph] Starting full pipeline for org ${logId(orgId)}`);

  await buildInteractionMatrix(orgId, opts);
  await extractExpertise(orgId, opts);
  await analyzePatterns(orgId, opts);
  await detectRelationships(orgId, opts);

  const elapsed = ((Date.now() - start) / 1000).toFixed(1);
  console.log(`[people-graph] Full pipeline completed for org ${logId(orgId)} in <redacted>s`);
}
