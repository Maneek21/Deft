import { db } from '../lib/db.js';
import {
  connectedAccounts,
  events,
  projects,
  tasks,
  taskActivity,
  taskComments,
  users,
  orgMembers,
} from '@deft/db/schema';
import { eq, and, inArray, asc, ne, sql, type SQL } from 'drizzle-orm';
import crypto from 'node:crypto';
import { decrypt } from '../lib/encryption.js';
import { logId } from '../lib/log-metadata.js';
import { startTaskRules } from '../lib/task-rules.js';
import { spawnNextRecurringTaskIfNeeded } from '../lib/task-recurrence-service.js';
import { writableTaskCondition } from '../lib/deleted-project.js';
import { holdAccounts, runWithHeldAccounts } from '../lib/task-held.js';
import { emitOrgTaskEvent } from '../socket.js';

// Task 5.6 — `PREFIX-N` references in a merged PR's title, body and branch.
// The parser is shared with the task page's "Copy branch name"
// (packages/shared/src/task-refs.ts), so a branch named there closes its task.
import { parseTaskRefs } from '@deft/shared/task-refs';
export { TASK_REF_REGEX, parseTaskRefs } from '@deft/shared/task-refs';

interface MergedPRInput {
  org_id: string;
  /** GitHub PR number (e.g. 123). */
  pr_number: number;
  /** Full PR title. */
  title: string;
  /** PR body; may be null/empty. */
  body: string | null;
  /** Canonical HTML URL of the PR (null if not available). */
  url: string | null;
  /** The PR's branch (e.g. `REF-12-repaint-the-hull`, as "Copy branch name" gives it); may be null. */
  head_branch?: string | null;
  /** Whose GitHub connection reported it. */
  connected_by?: string | null;
}

interface MergedPRCloseResult {
  /** Task IDs that transitioned to `done`. */
  closed_task_ids: string[];
  /** Refs parsed out of the PR (may include tasks that didn't close). */
  matched_refs: Array<{ prefix: string; number: number }>;
}

/**
 * Pick a stable user_id to attribute the close action to. Preference order:
 *   1. An `is_agent` shadow user that is an active member of the org
 *      (consistent with existing GitHub-originated comments from workers).
 *   2. The earliest active org member (rough fallback for "org owner").
 * Returns null if neither is available — caller must handle (log + skip).
 */
async function pickActorUserId(orgId: string): Promise<string | null> {
  const [agent] = await db
    .select({ id: users.id })
    .from(users)
    .innerJoin(orgMembers, and(eq(orgMembers.user_id, users.id), eq(orgMembers.org_id, orgId), eq(orgMembers.is_active, true)))
    .where(eq(users.is_agent, true))
    .limit(1);
  if (agent) return agent.id;

  const [owner] = await db
    .select({ id: orgMembers.user_id })
    .from(orgMembers)
    .where(and(eq(orgMembers.org_id, orgId), eq(orgMembers.is_active, true)))
    .orderBy(asc(orgMembers.created_at))
    .limit(1);
  return owner?.id ?? null;
}

/**
 * Task 5.6 — When a PR is merged, parse PREFIX-N refs from its title, body and branch
 * and move every matched task (in the same org) from (todo|in_progress|in_review)
 * to `done`. Writes one task_activity row (field=status, action=status_changed,
 * old/new) + one task_comments row per closed task. Tasks already `done` or
 * `cancelled` are not touched. Idempotent per-call: subsequent invocations on
 * the same PR will find the tasks already in `done` and skip them.
 */
export async function closeTasksForMergedPR(input: MergedPRInput): Promise<MergedPRCloseResult> {
  const refs = parseTaskRefs(`${input.title}\n${input.body ?? ''}\n${input.head_branch ?? ''}`);
  const result: MergedPRCloseResult = { closed_task_ids: [], matched_refs: refs };
  if (refs.length === 0) return result;

  // Group refs by prefix so we issue one query per project prefix.
  const byPrefix = new Map<string, number[]>();
  for (const r of refs) {
    const existing = byPrefix.get(r.prefix) ?? [];
    existing.push(r.number);
    byPrefix.set(r.prefix, existing);
  }

  const actorUserId = await pickActorUserId(input.org_id);
  if (!actorUserId) {
    // No actor available — we can't attribute the activity/comment. Logging
    // here matches the guidance in Task 5.6: prefer an agent user, fall back
    // to org owner; if neither exists we skip rather than fabricate data.
    console.warn('[github-sync] cannot close tasks for PR', 'in org', '— no eligible actor user');
    return result;
  }

  const CLOSABLE_STATUSES = ['todo', 'in_progress', 'in_review'] as const;
  const commentBody = `Closed by merging PR #${input.pr_number}: ${input.title}${input.url ? `\n\n${input.url}` : ''}`;

  for (const [prefix, numbers] of byPrefix) {
    const candidates = await db
      .select({
        id: tasks.id,
        number: tasks.number,
        status: tasks.status,
        prefix: projects.prefix,
        project_id: tasks.project_id,
        assignee_id: tasks.assignee_id,
        created_by: tasks.created_by,
        metadata: tasks.metadata,
        recurrence: tasks.recurrence,
      })
      .from(tasks)
      .innerJoin(projects, eq(tasks.project_id, projects.id))
      .where(
        and(
          eq(tasks.org_id, input.org_id),
          eq(projects.org_id, input.org_id),
          eq(projects.prefix, prefix),
          inArray(tasks.number, numbers),
          eq(tasks.is_deleted, false),
          eq(projects.is_deleted, false),
        ),
      );

    for (const task of candidates) {
      if (!CLOSABLE_STATUSES.includes(task.status as (typeof CLOSABLE_STATUSES)[number])) {
        // Already done or cancelled — don't touch, per spec.
        continue;
      }
      const oldStatus = task.status;

      const closed = await db.transaction(async (tx) => {
        await holdAccounts(tx, [actorUserId]);
        // Recheck the actor and project with fresh statements after any wait for this task.
        const target = and(eq(tasks.id, task.id), eq(tasks.org_id, input.org_id), eq(tasks.status, oldStatus));
        const [locked] = await tx.select({ id: tasks.id }).from(tasks).where(target).for('no key update');
        if (!locked) return null;
        const [activeActor] = await tx
          .select({ id: orgMembers.id })
          .from(orgMembers)
          .where(and(eq(orgMembers.org_id, input.org_id), eq(orgMembers.user_id, actorUserId), eq(orgMembers.is_active, true)))
          .limit(1);
        if (!activeActor) return null;
        // Guard against races by scoping the UPDATE on the old status and live task/project writability.
        const [updated] = await tx
          .update(tasks)
          .set({ status: 'done', updated_at: new Date() })
          .where(and(target, writableTaskCondition()))
          .returning({
            id: tasks.id,
            project_id: tasks.project_id,
            assignee_id: tasks.assignee_id,
            makerId: tasks.created_by,
            metadata: tasks.metadata,
            recurrence: tasks.recurrence,
          });
        if (!updated) return null;

        await tx.insert(taskActivity).values({
          org_id: input.org_id,
          task_id: task.id,
          user_id: actorUserId,
          action: 'status_changed',
          field: 'status',
          old_value: oldStatus,
          new_value: 'done',
        });

        await tx.insert(taskComments).values({
          org_id: input.org_id,
          task_id: task.id,
          user_id: actorUserId,
          content: commentBody,
        });

        await startTaskRules(tx, {
          orgId: input.org_id, actorUserId, changes: [{ taskId: task.id, start: 'task.status_changed', status: 'done' }],
        });
        return updated;
      });
      if (!closed) continue;

      result.closed_task_ids.push(task.id);
      emitOrgTaskEvent(input.org_id, 'task:updated', { id: task.id, project_id: closed.project_id, changed_fields: ['status', 'comments'] });
      if (!closed.recurrence) continue;
      try {
        // The account above only signs the change. GitHub does not say who in the
        // workspace merged it, so it counts for the person whose connection it is.
        const next = await runWithHeldAccounts(
          (fn) => db.transaction(fn),
          [actorUserId, closed.assignee_id, closed.makerId],
          async (tx, held, needAccounts) => {
            const [live] = await tx
              .select({
                assignee_id: tasks.assignee_id,
                created_by: tasks.created_by,
                id: tasks.id,
                metadata: tasks.metadata,
                recurrence: tasks.recurrence,
                is_deleted: tasks.is_deleted,
              })
              .from(tasks)
              .where(and(eq(tasks.id, task.id), eq(tasks.org_id, input.org_id), eq(tasks.is_deleted, false)))
              .for('no key update');
            if (!live || live.is_deleted || !live.recurrence) return { created: false, nextTaskId: null };
            const needed = [live.assignee_id, live.created_by].filter((id): id is string => Boolean(id && !held.has(id)));
            if (needed.length > 0) needAccounts(needed);
            return spawnNextRecurringTaskIfNeeded({ task: live, nextStatus: 'done', actorUserId, finishedBy: { assignedBy: input.connected_by } }, tx);
          },
        );
        if (next?.nextTaskId) emitOrgTaskEvent(input.org_id, 'task:created', { id: next.nextTaskId, project_id: closed.project_id });
      } catch {
        // This task stays closed, and the pull request's other tasks still close.
        console.error('[github-sync] could not make the next repeating task', logId(task.id));
      }
    }
  }

  return result;
}

/** How long one sync may hold its connection before another sync may start. */
const SYNC_LEASE_MS = 5 * 60_000;
/** Every sync stops calling GitHub after this long, well inside its lease. */
const SYNC_DEADLINE_MS = 4 * 60_000;
/** Consecutive failures double the wait, up to 2^4 = 16 intervals. */
const MAX_BACKOFF_EXPONENT = 4;
export const SYNC_ALREADY_RUNNING_ERROR = 'A sync of this connection is already running';

export interface GitHubSyncOptions {
  /** The workspace the connection must belong to (the scheduled path sets it). */
  orgId?: string;
  /** Aborts every GitHub request of this sync. */
  signal?: AbortSignal;
  /** A scheduled turn: run only while `next_at` still equals it. */
  turn?: string;
}

type SyncOutcome = { kind: 'ok' } | { kind: 'failed' } | { kind: 'rate_limited'; resetAt: Date };

/**
 * Scheduled sync interval from `DEFT_GITHUB_SYNC_INTERVAL_MIN`, in
 * milliseconds; 0 when the schedule is off (`0`, `off`, or anything that is
 * not a whole number of minutes). Unset means 10 minutes.
 */
export function githubSyncIntervalMs(raw = process.env.DEFT_GITHUB_SYNC_INTERVAL_MIN): number {
  const value = (raw ?? '10').trim();
  return /^\d+$/.test(value) ? Number(value) * 60_000 : 0;
}

/** `delayMs` from now with +/-10 % jitter, as a jsonb timestamp. */
export function jitteredFromNow(delayMs: number | SQL): SQL {
  const ms = typeof delayMs === 'number' ? Math.round(delayMs) : delayMs;
  return sql`to_jsonb(now() + ((${ms})::float8 * (0.9 + random() * 0.2)) * interval '1 millisecond')`;
}

/**
 * GitHub's reset time for a rate-limited response, or null when it is not
 * one. Without reset headers GitHub asks clients to wait at least a minute.
 */
export function rateLimitResetAt(res: Response, bodyText: string, now = Date.now()): Date | null {
  if (res.status !== 403 && res.status !== 429) return null;
  // Wait for the latest bound GitHub gives.
  const retryAfter = res.headers.get('retry-after');
  const reset = Number(res.headers.get('x-ratelimit-reset'));
  const bounds = [
    retryAfter && /^\d+$/.test(retryAfter) ? now + Number(retryAfter) * 1000 : null,
    res.headers.get('x-ratelimit-remaining') === '0' ? (reset > 0 ? reset * 1000 : now + 60_000) : null,
    res.status === 429 || /rate limit/i.test(bodyText) ? now + 60_000 : null,
  ].filter((b): b is number => b !== null);
  return bounds.length > 0 ? new Date(Math.max(...bounds)) : null;
}

/**
 * Claim the connection for one sync. The claim stores a fresh lease id under
 * `metadata.github_sync.lease`; it succeeds only when no unexpired lease is
 * there. The lease outlives the sync's own deadline, and the outcome is
 * written only while the lease still holds that id.
 */
async function claimSyncLease(accountId: string, orgId: string, turn?: string): Promise<{ id: string; leftMs: number } | null> {
  const leaseId = crypto.randomUUID();
  const claimed = await db.execute(sql`
    UPDATE connected_accounts
    SET metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object('github_sync',
      coalesce(metadata->'github_sync', '{}'::jsonb) || jsonb_build_object('lease', jsonb_build_object(
        'id', ${leaseId}::text,
        'until', clock_timestamp() + (${SYNC_LEASE_MS} * interval '1 millisecond'))))
    WHERE id = ${accountId} AND org_id = ${orgId}
      AND (metadata->'github_sync'->'lease'->>'until' IS NULL
        OR (metadata->'github_sync'->'lease'->>'until')::timestamptz <= clock_timestamp())
      ${turn ? sql`AND metadata->'github_sync'->>'next_at' = ${turn}::text` : sql``}
    RETURNING extract(epoch FROM (metadata->'github_sync'->'lease'->>'until')::timestamptz - clock_timestamp()) * 1000 AS left_ms`);
  // The lease time still left once the row was taken (the claim may have waited for it).
  const [row] = (claimed as unknown as { rows: Array<{ left_ms: string | number }> }).rows;
  return row ? { id: leaseId, leftMs: Number(row.left_ms) } : null;
}

/**
 * Record the schedule outcome and release the lease in one write, only
 * while this sync still holds the lease. Success: next run one interval on.
 * Failure: the interval doubles per consecutive failure, capped at 16x.
 * Rate limit: not before GitHub's reset and not before one interval.
 */
async function finishSync(accountId: string, orgId: string, leaseId: string, outcome: SyncOutcome): Promise<void> {
  const intervalMs = githubSyncIntervalMs();
  const failures = outcome.kind === 'ok' ? sql`0`
    : outcome.kind === 'failed' ? sql`coalesce((metadata->'github_sync'->>'failures')::int, 0) + 1`
    : sql`coalesce((metadata->'github_sync'->>'failures')::int, 0)`;
  let schedule = sql`'{}'::jsonb`;
  if (intervalMs > 0) {
    const nextAt = outcome.kind === 'ok' ? jitteredFromNow(intervalMs)
      : outcome.kind === 'failed'
        ? jitteredFromNow(sql`${intervalMs}::float8 * power(2, least(${failures}, ${MAX_BACKOFF_EXPONENT}))`)
        : sql`to_jsonb(now() + (${Math.round(Math.max(intervalMs,
          outcome.resetAt.getTime() - Date.now()))} * interval '1 millisecond'))`;
    schedule = sql`jsonb_build_object('failures', ${failures}, 'next_at', ${nextAt})`;
  }
  await db.execute(sql`
    UPDATE connected_accounts
    SET metadata = metadata || jsonb_build_object('github_sync',
      ((metadata->'github_sync') - 'lease') || ${schedule})
    WHERE id = ${accountId} AND org_id = ${orgId}
      AND metadata->'github_sync'->'lease'->>'id' = ${leaseId}::text`);
}

export async function syncGitHubForUser(accountId: string, options: GitHubSyncOptions = {}) {
  // 1. Get connection record
  const [account] = await db.select().from(connectedAccounts)
    .where(and(
      eq(connectedAccounts.id, accountId),
      options.orgId ? eq(connectedAccounts.org_id, options.orgId) : undefined,
    )).limit(1);
  if (!account) return { error: 'Account not found' };

  // One sync per connection at a time, manual or scheduled.
  const lease = await claimSyncLease(account.id, account.org_id, options.turn);
  if (!lease) return { error: SYNC_ALREADY_RUNNING_ERROR };
  // Stop at least a minute before the lease runs out.
  const deadline = AbortSignal.timeout(Math.max(0, Math.floor(Math.min(SYNC_DEADLINE_MS, lease.leftMs - 60_000)) || 0));
  const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
  const run = { outcome: { kind: 'failed' } as SyncOutcome };
  try {
    return await runGitHubSync(account, lease.id, signal, run);
  } finally {
    await finishSync(account.id, account.org_id, lease.id, run.outcome).catch((err) => {
      console.warn('[github-sync] could not record the sync outcome of');
    });
  }
}

async function runGitHubSync(
  account: typeof connectedAccounts.$inferSelect,
  leaseId: string,
  signal: AbortSignal,
  run: { outcome: SyncOutcome },
) {
  // Connection writes happen only while this sync holds the lease.
  const owned = and(eq(connectedAccounts.id, account.id), eq(connectedAccounts.org_id, account.org_id),
    sql`${connectedAccounts.metadata}->'github_sync'->'lease'->>'id' = ${leaseId}::text`);
  try {
    // 2. Decrypt access token
    const accessToken = decrypt(account.access_token_encrypted);
    const headers = {
      Authorization: `token ${accessToken}`,
      Accept: 'application/vnd.github.v3+json',
    };

    // 3. Fetch user's repos (up to 30 most recently pushed)
    const reposRes = await fetch('https://api.github.com/user/repos?sort=pushed&per_page=30', { headers, signal });
    if (!reposRes.ok) {
      const errText = await reposRes.text();
      const resetAt = rateLimitResetAt(reposRes, errText);
      if (resetAt) run.outcome = { kind: 'rate_limited', resetAt };
      await db.update(connectedAccounts).set({ sync_error: `GitHub API error: ${reposRes.status}` })
        .where(owned);
      return { error: `GitHub API error: ${reposRes.status}` };
    }

    const repos = await reposRes.json() as any[];
    let synced = 0;
    let repoFailed = false;
    let rateLimited: Date | null = null;

    // 4. For each repo, fetch recent PRs
    for (const repo of repos.slice(0, 10)) {
      const repoFullName = repo.full_name;
      const prRes = await fetch(
        `https://api.github.com/repos/${repoFullName}/pulls?state=all&sort=updated&direction=desc&per_page=20`,
        { headers, signal },
      );

      if (!prRes.ok) {
        // A repository that cannot be read counts against the schedule;
        // a spent rate limit stops this run.
        const resetAt = rateLimitResetAt(prRes, await prRes.text());
        if (resetAt) {
          rateLimited = resetAt;
          break;
        }
        repoFailed = true;
        continue;
      }
      const prs = await prRes.json() as any[];

      for (const pr of prs) {
        signal.throwIfAborted();
        // `events.external_id` is unique per source across all workspaces, so
        // new rows carry the workspace id in a namespace (`gh-pr:`) distinct
        // from the older `pr-<repo>-<n>` ids, which stay addressable by their
        // own workspace.
        const legacyExternalId = `pr-${repoFullName}-${pr.number}`;
        const externalId = `gh-pr:${account.org_id}:${repoFullName}#${pr.number}`;
        let eventType: string;
        if (pr.merged_at) {
          eventType = 'pr_merged';
        } else if (pr.state === 'closed') {
          eventType = 'pr_closed';
        } else {
          eventType = 'pr_opened';
        }

        const eventData = {
          org_id: account.org_id,
          source: 'github' as const,
          event_type: eventType,
          external_id: externalId,
          title: `${pr.title} (#${pr.number})`,
          body: pr.body || null,
          url: pr.html_url || null,
          actor: pr.user?.login || null,
          timestamp: new Date(pr.updated_at || pr.created_at),
          metadata: {
            repo: repoFullName,
            number: pr.number,
            state: pr.state,
            merged: !!pr.merged_at,
            head_branch: pr.head?.ref || null,
            additions: pr.additions ?? null,
            deletions: pr.deletions ?? null,
            draft: pr.draft || false,
            labels: (pr.labels || []).map((l: any) => l.name),
            requested_reviewers: (pr.requested_reviewers || []).map((r: any) => r.login),
          },
          user_id: account.user_id,
          connected_account_id: account.id,
        };

        // An update never names org_id: an event keeps its workspace
        // (meeting-notes links rely on it; test/events-org-id-immutable.test.ts).
        // The updates below are pinned to this workspace by their WHERE.
        const { org_id: _eventOrg, ...eventChanges } = eventData;

        // Upsert within this workspace by source + external_id
        const existing = await db.select({ id: events.id, event_type: events.event_type, external_id: events.external_id })
          .from(events)
          .where(and(
            eq(events.org_id, account.org_id),
            eq(events.source, 'github'),
            inArray(events.external_id, [externalId, legacyExternalId]),
          ))
          .limit(1);

        // A merged event is final: it is never rewritten, so a stale poll
        // cannot move it back and the merge transition is claimed by exactly
        // one write (the insert, or the update that leaves a non-merged row).
        signal.throwIfAborted();
        let claimedWrite = false;
        if (existing.length > 0) {
          const updated = await db.update(events)
            .set({ ...eventChanges, external_id: existing[0]!.external_id })
            .where(and(
              eq(events.id, existing[0]!.id),
              eq(events.org_id, account.org_id),
              ne(events.event_type, 'pr_merged'),
            ))
            .returning({ id: events.id });
          claimedWrite = updated.length > 0;
        } else {
          const inserted = await db.insert(events).values(eventData)
            .onConflictDoNothing()
            .returning({ id: events.id });
          claimedWrite = inserted.length > 0;
          if (!claimedWrite) {
            // Another sync of this workspace inserted it first; apply this
            // snapshot to that row unless it already records the merge.
            const updated = await db.update(events)
              .set(eventChanges)
              .where(and(
                eq(events.org_id, account.org_id),
                eq(events.source, 'github'),
                eq(events.external_id, externalId),
                ne(events.event_type, 'pr_merged'),
              ))
              .returning({ id: events.id });
            claimedWrite = updated.length > 0;
          }
        }
        synced++;

        // Task 5.6 — When this write moved the PR into pr_merged, parse
        // PREFIX-N refs and close linked tasks. Fail-soft: a closure error
        // must never abort the sync run.
        if (eventType === 'pr_merged' && claimedWrite) {
          try {
            await closeTasksForMergedPR({
              org_id: account.org_id,
              pr_number: pr.number,
              title: pr.title,
              body: pr.body ?? null,
              url: pr.html_url ?? null,
              head_branch: pr.head?.ref ?? null,
              connected_by: account.user_id,
            });
          } catch (err) {
            const msg = err instanceof Error ? err.message : 'Unknown error';
            console.error('[github-sync] closeTasksForMergedPR failed for PR');
          }
        }
      }
    }

    // 5. Update last_sync_at
    await db.update(connectedAccounts).set({ last_sync_at: new Date(), sync_error: null })
      .where(owned);

    run.outcome = rateLimited ? { kind: 'rate_limited', resetAt: rateLimited }
      : repoFailed ? { kind: 'failed' } : { kind: 'ok' };
    return { synced, repos_checked: Math.min(repos.length, 10) };
  } catch (err) {
    // Never store or return the error text: a request error can quote the
    // request, including its authorization header.
    const name = err instanceof Error ? err.name : '';
    const msg = name === 'TimeoutError' || name === 'AbortError' ? 'GitHub sync timed out' : 'GitHub sync failed';
    await db.update(connectedAccounts).set({ sync_error: msg })
      .where(owned);
    return { error: msg };
  }
}
