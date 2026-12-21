import { sql } from 'drizzle-orm';
import { htmlToText } from '@deft/shared/rich-text';
import type { agentChannelEvents } from '@deft/db/schema';
import { currentAgentChannelEventAuthoritySql } from './agent-channel-authority.js';
import type { AgentChannelPrincipal } from './agent-channel.js';
import { manifestsByMessageId } from './attachment-manifests.js';
import { db } from './db.js';
import { messageAuthorForAgentsSql } from './message-author-for-agents.js';

export const MAX_EARLIER_ITEMS = 20;
export const MAX_EARLIER_CHARS = 12_000;

export type AgentEventConversation = {
  /** The task's or document's current title; null for chat. */
  title: string | null;
  /** Who wrote the message or comment this event is about. */
  author: string | null;
  author_is_agent: boolean;
  /** What was said before it, oldest first. */
  earlier: Array<{ author: string; from_you: boolean; text: string; attachments: string[] }>;
  /** True when older items, or the start of the oldest one, were left out. */
  shortened: boolean;
};

type ChannelEvent = typeof agentChannelEvents.$inferSelect;
type Row = {
  title: string | null; source_author: string | null; source_by_agent: boolean;
  id: string | null; author: string; from_you: boolean; text: string;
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
  const parts = event.kind === 'message.created' ? chatSql(event.thread_id)
    : event.kind === 'task.commented' ? taskSql()
      : event.kind === 'document.commented' ? documentSql()
        : null;
  if (!parts) return null;
  const result = await db.execute(sql`
    SELECT source.title, source.author AS source_author, source.by_agent AS source_by_agent, item.id, item.author, item.from_you, item.text
    FROM agent_channel_events event
    JOIN agent_employees me ON me.id = event.agent_employee_id AND me.org_id = event.org_id
    CROSS JOIN LATERAL (${parts.source}) source
    LEFT JOIN LATERAL (
      SELECT entry.id, entry.author, entry.text, entry.created_at, entry.author_id = me.user_id AS from_you
      FROM (${parts.items}) entry
      WHERE entry.id <> source.id
        AND (entry.author_id = me.user_id OR (entry.created_at, entry.id) < (source.created_at, source.id))
      ORDER BY entry.created_at DESC, entry.id DESC
      LIMIT ${MAX_EARLIER_ITEMS + 1}
    ) item ON true
    WHERE event.id = ${event.id} AND event.org_id = ${principal.org_id}
      AND event.agent_employee_id = ${principal.employee_id}
      AND ${currentAgentChannelEventAuthoritySql(sql`event.id`)}
    ORDER BY item.created_at DESC, item.id DESC
  `);
  const rows = (result.rows ?? []) as Row[];
  if (!rows[0]) return null;
  const items = rows.filter((row) => row.id !== null);
  const files = event.kind === 'message.created' && items.length > 0
    ? await manifestsByMessageId({ messageIds: items.map((row) => row.id!), orgId: principal.org_id })
    : null;
  return {
    title: rows[0].title,
    author: rows[0].source_author,
    author_is_agent: rows[0].source_by_agent,
    ...keepNewest(items.map((row) => ({
      author: row.author,
      from_you: row.from_you,
      text: htmlToText(row.text, { blockSeparator: '\n' }).replace(/\n{3,}/g, '\n\n').trim(),
      attachments: (files?.get(row.id!) ?? []).map((file) => file.name),
    }))),
  };
}

/** Keeps the newest items that fit (`newestFirst` in, oldest first out). */
export function keepNewest(
  newestFirst: AgentEventConversation['earlier'],
): Pick<AgentEventConversation, 'earlier' | 'shortened'> {
  const earlier: AgentEventConversation['earlier'] = [];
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

function chatSql(threadId: string | null) {
  return {
    source: sql`SELECT m.id, m.created_at, ${messageAuthorForAgentsSql('m', 'u')} AS author, u.is_agent AS by_agent, NULL::text AS title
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

function taskSql() {
  return {
    source: sql`SELECT c.id, c.created_at, u.name AS author, u.is_agent AS by_agent, task.title
      FROM task_comments c JOIN tasks task ON task.id = c.task_id JOIN users u ON u.id = c.user_id
      WHERE c.id = event.payload->>'comment_id' AND c.task_id = event.source_id AND c.org_id = event.org_id`,
    items: sql`SELECT c.id, c.created_at, c.user_id AS author_id, u.name AS author, c.content AS text
      FROM task_comments c JOIN users u ON u.id = c.user_id
      WHERE c.task_id = event.source_id AND c.org_id = event.org_id AND c.is_deleted = false`,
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
    source: sql`SELECT c.id, c.created_at, u.name AS author, u.is_agent AS by_agent, document.title
      FROM (${comments}) c JOIN users u ON u.id = c.author_id
      JOIN document_comments thread ON thread.id = event.source_id
      JOIN documents document ON document.id = thread.document_id AND document.org_id = event.org_id
      WHERE c.id = coalesce(event.payload->>'reply_id', event.source_id)`,
    items: sql`SELECT c.id, c.created_at, c.author_id, u.name AS author, c.body_text AS text
      FROM (${comments}) c JOIN users u ON u.id = c.author_id`,
  };
}
