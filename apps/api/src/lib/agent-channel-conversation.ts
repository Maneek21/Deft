import { sql, type SQL } from 'drizzle-orm';
import { htmlToText, taskDescriptionText } from '@deft/shared/rich-text';
import type { agentChannelEvents } from '@deft/db/schema';
import { agentMayActOnEventSql, askingRequestSql } from './agent-channel-authority.js';
import type { AgentChannelPrincipal } from './agent-channel.js';
import { manifestsByMessageId } from './attachment-manifests.js';
import { db } from './db.js';
import { messageAuthorForAgentsSql } from './message-author-for-agents.js';
import { sanitizeActionParamsForReceipt, sanitizeActionResultForReceipt } from './receipt-params.js';

export const MAX_EARLIER_ITEMS = 20;
export const MAX_EARLIER_CHARS = 12_000;
export const MAX_OTHER_STEPS = 20;

type Said = { author: string; from_you: boolean; text: string; attachments: string[] };

export type AgentEventConversation = {
  /** The task's or document's current title; null for chat. */
  title: string | null;
  /** Who wrote the message or comment this event is about. */
  author: string | null;
  author_is_agent: boolean;
  /** What was said before it, oldest first. */
  earlier: Said[];
  /** True when older items, or the start of the oldest one, were left out. */
  shortened: boolean;
};

export type AgentStepState = 'waiting' | 'running' | 'done' | 'failed' | 'rejected' | 'expired';

/** What a decision (`approval.resolved`) was about, for a runtime that starts fresh on it. */
export type AgentEventDecision = {
  /** An earlier delivery reached a runtime, which never said how that ended. */
  started_before: boolean;
  /** The request the proposal was made for. */
  asked: { kind: string; author: string; text: string; attachments: string[]; title: string | null; document_id: string | null };
  /** The rest of that conversation: before the request, and from then until the decision. Oldest first. */
  earlier: Said[];
  since: Said[];
  shortened: boolean;
  /** `reason`: the error, or why it was rejected. */
  proposal: { action: string; state: AgentStepState; params: Record<string, unknown>; result: Record<string, unknown> | null; reason: string | null };
  /** What else this agent did or proposed for the same request. Oldest first. */
  other_steps: Array<{ action: string; state: AgentStepState; name: string | null; result: Record<string, unknown> | null; reason: string | null }>;
};

type ChannelEvent = typeof agentChannelEvents.$inferSelect;
type Row = {
  source_id: string; title: string | null; source_author: string; source_by_agent: boolean; source_text: string | null;
  id: string | null; author: string; from_you: boolean; text: string; after_source: boolean;
};

/**
 * What was said around an event, for a runtime that starts fresh on each one:
 * the chat thread (or the direct message), or the comments so far on the task
 * or in the document's thread. Read when the event is claimed and under the
 * event's own access rule, so what the employee may no longer read is gone
 * here too. Later items by other people are left out. The employee's own are
 * not: its answer may have been posted after the next question was asked.
 */
export async function loadAgentEventConversation(
  event: ChannelEvent,
  principal: AgentChannelPrincipal,
): Promise<AgentEventConversation | null> {
  const parts = partsOf(event);
  if (!parts) return null;
  const read = await readConversation(event.id, parts, principal);
  if (!read) return null;
  const kept = keepNewest(read.items);
  return {
    title: read.source.title,
    author: read.source.source_author,
    author_is_agent: read.source.source_by_agent,
    earlier: kept.earlier.map(said),
    shortened: kept.shortened,
  };
}

function partsOf(event: Pick<ChannelEvent, 'kind' | 'thread_id'>) {
  return event.kind === 'message.created' ? chatSql(event.thread_id)
    : event.kind === 'task.commented' ? taskSql()
      : event.kind === 'document.commented' ? documentSql()
        : null;
}

/** The items of a conversation, newest first. `decisionId`: read on until that decision was made. */
async function readConversation(
  eventId: string,
  parts: { source: SQL; items: SQL; files?: boolean },
  principal: AgentChannelPrincipal,
  decisionId?: string,
): Promise<{ source: Row; sourceFiles: string[]; items: Array<Said & { after_source: boolean }> } | null> {
  const inTime = decisionId
    ? sql`entry.created_at <= (SELECT decision.created_at FROM agent_channel_events decision WHERE decision.id = ${decisionId})`
    : sql`(entry.created_at, entry.id) < (source.created_at, source.id)`;
  const result = await db.execute(sql`
    SELECT source.id AS source_id, source.title, source.author AS source_author, source.by_agent AS source_by_agent, source.text AS source_text,
      item.id, item.author, item.from_you, item.text, (item.created_at, item.id) > (source.created_at, source.id) AS after_source
    FROM agent_channel_events event
    JOIN agent_employees me ON me.id = event.agent_employee_id AND me.org_id = event.org_id
    CROSS JOIN LATERAL (${parts.source}) source
    LEFT JOIN LATERAL (
      SELECT entry.id, entry.author, entry.text, entry.created_at, entry.author_id = me.user_id AS from_you
      FROM (${parts.items}) entry
      WHERE entry.id <> source.id
        AND (entry.author_id = me.user_id OR ${inTime})
      ORDER BY entry.created_at DESC, entry.id DESC
      LIMIT ${MAX_EARLIER_ITEMS + 1}
    ) item ON true
    WHERE event.id = ${eventId} AND event.org_id = ${principal.org_id}
      AND event.agent_employee_id = ${principal.employee_id}
      AND ${agentMayActOnEventSql(sql`event.id`)}
    ORDER BY item.created_at DESC, item.id DESC
  `);
  const rows = (result.rows ?? []) as Row[];
  const [source] = rows;
  if (!source) return null;
  const items = rows.filter((row) => row.id !== null);
  const withFiles = [...(decisionId ? [source.source_id] : []), ...items.map((row) => row.id!)];
  const files = parts.files && withFiles.length > 0
    ? await manifestsByMessageId({ messageIds: withFiles, orgId: principal.org_id })
    : null;
  const filesOf = (id: string) => (files?.get(id) ?? []).map((file) => file.name);
  return {
    source,
    sourceFiles: filesOf(source.source_id),
    items: items.map((row) => ({
      author: row.author, from_you: row.from_you, text: plainText(row.text), attachments: filesOf(row.id!), after_source: row.after_source,
    })),
  };
}

const plainText = (html: string) => htmlToText(html, { blockSeparator: '\n' }).replace(/\n{3,}/g, '\n\n').trim();

/** Requests a decision can go back to. Nothing else has words of a person to go on with. */
const ASKED_IN_A_CONVERSATION = sql.raw("('message.created', 'task.assigned', 'task.commented', 'document.commented')");

/** The request behind a decision, if it was asked in the place the decision was sent to. */
const requestOfDecisionSql = () => sql`CROSS JOIN LATERAL ${askingRequestSql(sql`event.id`)} asked
  JOIN agent_channel_events root ON root.id = asked.id AND root.kind IN ${ASKED_IN_A_CONVERSATION}
    AND root.source_kind IS NOT DISTINCT FROM event.source_kind AND root.source_id = event.source_id
    AND root.space_id IS NOT DISTINCT FROM event.space_id`;

/**
 * Where the request behind a decision was asked, as far as only the request's
 * own event says it: a direct message itself or a thread in it, and the
 * document of a comment. So the answer goes there.
 */
export async function loadDecisionReplyPlace(eventId: string): Promise<Record<string, unknown> | null> {
  const { rows } = await db.execute(sql`
    SELECT jsonb_build_object('is_dm', root.payload->'is_dm', 'parent_id', root.payload->'parent_id', 'document_id', root.payload->'document_id') AS place
    FROM agent_channel_events event ${requestOfDecisionSql()}
    WHERE event.id = ${eventId} AND event.kind = 'approval.resolved'`);
  return (rows[0]?.place as Record<string, unknown> | undefined) ?? null;
}

type StepRow = { id: string; action: string; params: unknown; result: unknown; error: string | null; approval_status: string; executed: boolean };

/**
 * What was decided and what for: the request with its conversation, the
 * proposal with its outcome, and the agent's other steps for the same request.
 * Null when nobody asked for the work in a conversation, or the agent may no
 * longer read the place. A step of a plan is left out too: Deft carries on
 * with the plan itself.
 */
export async function loadAgentEventDecision(event: ChannelEvent, principal: AgentChannelPrincipal): Promise<AgentEventDecision | null> {
  if (event.kind !== 'approval.resolved') return null;
  const found = await db.execute(sql`
    SELECT root.id, root.kind, root.thread_id, root.payload->>'document_id' AS document_id, decided.id AS action_id,
      coalesce((SELECT run.status IN ('started', 'abandoned') FROM agent_channel_delivery_attempts run
        WHERE run.event_id = event.id AND run.direction = 'outbound_runtime' ORDER BY run.created_at DESC, run.id DESC LIMIT 1), false) AS started_before
    FROM agent_channel_events event ${requestOfDecisionSql()}
    JOIN agent_actions decided ON decided.id = split_part(event.idempotency_key, ':', 2) AND decided.org_id = event.org_id
      AND decided.agent_employee_id = event.agent_employee_id AND decided.plan_id IS NULL
    WHERE event.id = ${event.id} AND event.org_id = ${principal.org_id} AND event.agent_employee_id = ${principal.employee_id}
      AND ${agentMayActOnEventSql(sql`event.id`)}`);
  const root = found.rows[0] as { id: string; kind: string; thread_id: string | null; document_id: string | null; action_id: string; started_before: boolean } | undefined;
  if (!root) return null;

  const read = await readConversation(root.id, partsOf(root) ?? assignedTaskSql(), principal, event.id);
  // A request that was taken back is not gone on with.
  if (!read || read.source.source_text === null) return null;
  const kept = keepNewest(read.items);

  const steps = (await db.execute(sql`
    WITH RECURSIVE part AS (
      SELECT ${root.id}::text AS id, 0 AS depth
      UNION ALL
      SELECT later.id, part.depth + 1 FROM part
      JOIN agent_actions step ON step.org_id = ${principal.org_id} AND step.agent_employee_id = ${principal.employee_id} AND step.channel_event_id = part.id
      JOIN agent_channel_events later ON later.org_id = step.org_id AND later.agent_employee_id = step.agent_employee_id
        AND later.idempotency_key = 'approval.resolved:' || step.id || ':' || step.approval_status
      WHERE part.depth < 16
    )
    SELECT step.id, step.action, step.params, step.result, step.error, step.approval_status, step.executed_at IS NOT NULL AS executed
    FROM agent_actions step
    WHERE step.org_id = ${principal.org_id} AND step.agent_employee_id = ${principal.employee_id}
      AND (step.id = ${root.action_id} OR (step.channel_event_id IN (SELECT id FROM part)
        -- The request itself, as it waits in the agent's list of work.
        AND step.action NOT IN ('chat_mention', 'task_assigned', 'heartbeat_tick', 'trigger_dispatch', 'delegation_self_report')))
    ORDER BY step.id = ${root.action_id} DESC, step.created_at DESC, step.id DESC
    LIMIT ${MAX_OTHER_STEPS + 1}`)).rows as StepRow[];
  const [proposal, ...others] = steps;
  if (!proposal) return null;

  return {
    started_before: root.started_before,
    asked: {
      kind: root.kind,
      author: read.source.source_author,
      text: root.kind === 'task.assigned' ? taskDescriptionText(read.source.source_text) : plainText(read.source.source_text),
      attachments: read.sourceFiles,
      title: read.source.title,
      document_id: root.document_id,
    },
    earlier: kept.earlier.filter((item) => !item.after_source).map(said),
    since: kept.earlier.filter((item) => item.after_source).map(said),
    shortened: kept.shortened,
    proposal: { ...outcomeOf(proposal), params: paramsOf(proposal) },
    other_steps: others.reverse().map((step) => ({ ...outcomeOf(step), name: nameOf(paramsOf(step)) })),
  };
}

const said = ({ author, from_you, text, attachments }: Said): Said => ({ author, from_you, text, attachments });

function outcomeOf(step: StepRow) {
  const state: AgentStepState = step.approval_status === 'pending' ? 'waiting'
    : step.approval_status === 'rejected' ? 'rejected'
      : step.approval_status !== 'approved' ? 'expired'
        : !step.executed ? 'running'
          : step.error ? 'failed' : 'done';
  return { action: step.action, state, result: state === 'done' ? resultOf(step) : null, reason: state === 'waiting' || state === 'running' ? null : step.error };
}

const recordOf = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};

/** What the agent itself proposed, as a receipt keeps it, without what Deft added to it. */
function paramsOf(step: StepRow): Record<string, unknown> {
  return Object.fromEntries(Object.entries(sanitizeActionParamsForReceipt(step.action, step.params, step.result))
    .filter(([key, value]) => value !== null && !/^(?:__|resolved_|requested_by_agent$)/.test(key)));
}

/** The ids and numbers the next step may need. Never content, which the agent reads with its own access. */
function resultOf(step: StepRow): Record<string, unknown> | null {
  const kept = Object.entries(recordOf(sanitizeActionResultForReceipt(step.action, step.result))).filter(([key, value]) =>
    /(?:^|_)(?:id|identifier|prefix|number|slug|status|revision|count)$/.test(key)
    && (typeof value === 'number' || (typeof value === 'string' && value.length > 0 && value.length <= 200)));
  return kept.length > 0 ? Object.fromEntries(kept) : null;
}

function nameOf(params: Record<string, unknown>): string | null {
  const name = [params.title, params.summary, params.name, recordOf(params.patch).comment, params.content, params.comment]
    .find((value): value is string => typeof value === 'string' && value.trim().length > 0);
  return name ? plainText(name).slice(0, 200) : null;
}

/** Keeps the newest items that fit (`newestFirst` in, oldest first out). */
export function keepNewest<Item extends Said>(newestFirst: Item[]): { earlier: Item[]; shortened: boolean } {
  const earlier: Item[] = [];
  let left = MAX_EARLIER_CHARS;
  let shortened = newestFirst.length > MAX_EARLIER_ITEMS;
  for (const item of newestFirst.slice(0, MAX_EARLIER_ITEMS)) {
    if (!item.text && item.attachments.length === 0) continue;
    if (left <= 0) {
      shortened = true;
      break;
    }
    if (item.text.length > left) shortened = true;
    earlier.unshift({ ...item, text: item.text.slice(0, left) });
    left -= item.text.length;
  }
  return { earlier, shortened };
}

// For each kind: the message or comment the event is about, and everything in the same conversation.
// The text of one that was deleted since is null.

function chatSql(threadId: string | null) {
  return {
    files: true,
    source: sql`SELECT m.id, m.created_at, ${messageAuthorForAgentsSql('m', 'u')} AS author, u.is_agent AS by_agent, NULL::text AS title,
        CASE WHEN m.is_deleted THEN NULL ELSE m.content END AS text
      FROM messages m JOIN users u ON u.id = m.user_id
      WHERE m.id = event.source_id AND m.org_id = event.org_id`,
    // Without a thread id the conversation is the direct message itself.
    items: sql`SELECT m.id, m.created_at, m.user_id AS author_id, ${messageAuthorForAgentsSql('m', 'u')} AS author, m.content AS text
      FROM messages m JOIN users u ON u.id = m.user_id
      WHERE m.org_id = event.org_id AND m.space_id = event.space_id AND m.is_deleted = false
        AND coalesce(m.metadata->>'kind', '') NOT IN ('system_note', 'tool_result')
        AND ${threadId === null ? sql`m.parent_id IS NULL` : sql`(m.id = ${threadId} OR m.parent_id = ${threadId})`}`,
  };
}

const taskComments = sql`SELECT c.id, c.created_at, c.user_id AS author_id, u.name AS author, c.content AS text
  FROM task_comments c JOIN users u ON u.id = c.user_id
  WHERE c.task_id = event.source_id AND c.org_id = event.org_id AND c.is_deleted = false`;

function taskSql() {
  return {
    source: sql`SELECT c.id, c.created_at, u.name AS author, u.is_agent AS by_agent, task.title, CASE WHEN c.is_deleted THEN NULL ELSE c.content END AS text
      FROM task_comments c JOIN tasks task ON task.id = c.task_id JOIN users u ON u.id = c.user_id
      WHERE c.id = event.payload->>'comment_id' AND c.task_id = event.source_id AND c.org_id = event.org_id`,
    items: taskComments,
  };
}

/** The task as it is now, given to the agent when it was assigned. */
function assignedTaskSql() {
  return {
    source: sql`SELECT event.id, event.created_at, u.name AS author, u.is_agent AS by_agent, task.title, coalesce(task.description, '') AS text
      FROM tasks task JOIN users u ON u.id = event.actor_user_id
      WHERE task.id = event.source_id AND task.org_id = event.org_id`,
    items: taskComments,
  };
}

function documentSql() {
  // The comment that opened the thread, then its replies.
  const comments = sql`SELECT c.id, c.created_at, c.body_text,
      coalesce(c.agent_user_id, c.author_user_id) AS author_id
    FROM document_comments c WHERE c.id = event.source_id AND c.org_id = event.org_id AND c.is_deleted = false
    UNION ALL
    SELECT r.id, r.created_at, r.body_text, coalesce(r.agent_user_id, r.author_user_id)
    FROM document_comment_replies r WHERE r.comment_id = event.source_id AND r.org_id = event.org_id AND r.is_deleted = false`;
  return {
    source: sql`SELECT c.id, c.created_at, u.name AS author, u.is_agent AS by_agent, document.title, c.body_text AS text
      FROM (${comments}) c JOIN users u ON u.id = c.author_id
      JOIN document_comments thread ON thread.id = event.source_id
      JOIN documents document ON document.id = thread.document_id AND document.org_id = event.org_id
      WHERE c.id = coalesce(event.payload->>'reply_id', event.source_id)`,
    items: sql`SELECT c.id, c.created_at, c.author_id, u.name AS author, c.body_text AS text
      FROM (${comments}) c JOIN users u ON u.id = c.author_id`,
  };
}
