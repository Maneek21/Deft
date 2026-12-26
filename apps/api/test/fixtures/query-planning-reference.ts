/**
 * Four reads as they were at c344e46f, before each got a cheap read in front of it, kept as the reference the current
 * code must match (query-planning-db.test.ts). Copied from src/lib/message-knowledge-sources.ts,
 * src/lib/chat-mention-seen.ts and the settled-by-space route of src/routes/agent.ts. Do not edit: it is the oracle.
 */
import { and, desc, eq, inArray, isNull, or, sql, type AnyColumn, type SQL, type SQLWrapper } from 'drizzle-orm';
import { agentActions, messages, wikiCitations, wikiPages, workIntents } from '@deft/db/schema';
import { actionsInRoomSql } from '../../src/lib/agent-action-placement.js';
import { dismissalSql } from '../../src/lib/agent-action-receipts.js';
import { visibleCaptureActionSql } from '../../src/lib/agent-action-visibility.js';
import { db } from '../../src/lib/db.js';
import { MESSAGE_KNOWLEDGE_IDS_PER_READ, type MessageKnowledgeSource } from '../../src/lib/message-knowledge-sources.js';
import { visibleModuleActionSql } from '../../src/lib/module-action-visibility.js';
import { nativeDeliveryAccessSql } from '../../src/lib/native-mention-visibility.js';
import { readableSpaceIdsSubquerySql } from '../../src/lib/wiki-provenance.js';
import { visibleWikiPageCondition } from '../../src/lib/wiki-visibility.js';

export async function messageKnowledgeSources(
  orgId: string,
  userId: string,
  spaceId: string,
  messageIds: readonly string[],
): Promise<MessageKnowledgeSource[]> {
  const ids = [...new Set(messageIds)].slice(0, MESSAGE_KNOWLEDGE_IDS_PER_READ);
  if (ids.length === 0) return [];
  const readableSpaces = readableSpaceIdsSubquerySql(userId, orgId);
  const readableOrUnset = (spaceIdColumn: SQLWrapper) => sql`(${spaceIdColumn} IS NULL OR ${spaceIdColumn} IN (${readableSpaces}))`;
  const sourceMessage = (messageId: AnyColumn) => and(
    eq(messages.id, messageId),
    inArray(messages.id, ids),
    eq(messages.org_id, orgId),
    eq(messages.space_id, spaceId),
    eq(messages.is_deleted, false),
  );
  const livePage = and(eq(wikiPages.org_id, orgId), eq(wikiPages.is_deleted, false), visibleWikiPageCondition(userId, orgId));
  const columns = { message_id: messages.id, page_id: wikiPages.id, slug: wikiPages.slug, title: wikiPages.title, updated_at: wikiPages.updated_at };
  // The page a receipt names: by id, or by slug for a receipt written before ids were kept.
  const receiptPageId = sql`${workIntents.metadata}->>'converted_wiki_page_id'`;
  const receiptNamesPage = or(
    eq(wikiPages.id, receiptPageId),
    and(sql`${receiptPageId} IS NULL`, eq(wikiPages.slug, sql`${workIntents.metadata}->>'converted_wiki_slug'`)),
  );

  const [cited, origins, receipts] = await Promise.all([
    db.select(columns)
      .from(wikiCitations)
      .innerJoin(wikiPages, eq(wikiPages.id, wikiCitations.page_id))
      .innerJoin(messages, sourceMessage(wikiCitations.source_id))
      .where(and(
        eq(wikiCitations.source_type, 'message'),
        or(eq(wikiCitations.org_id, orgId), isNull(wikiCitations.org_id)),
        readableOrUnset(wikiCitations.source_space_id),
        livePage,
      )),
    db.select(columns)
      .from(wikiPages)
      .innerJoin(messages, sourceMessage(wikiPages.origin_message_id))
      .where(and(readableOrUnset(wikiPages.origin_space_id), livePage)),
    db.select({
      ...columns,
      updated: sql<boolean>`(${workIntents.proposed_action} = 'wiki_update' OR ${workIntents.metadata}->>'update_kind' = 'wiki_content')`,
    })
      .from(workIntents)
      .innerJoin(messages, sourceMessage(workIntents.source_message_id))
      .innerJoin(wikiPages, and(receiptNamesPage, livePage))
      .where(and(eq(workIntents.org_id, orgId), eq(workIntents.status, 'converted'), readableOrUnset(workIntents.space_id))),
  ]);

  const byKey = new Map<string, MessageKnowledgeSource & { changed: number }>();
  for (const row of [...cited, ...origins, ...receipts]) {
    const key = `${row.message_id}:${row.page_id}`;
    const updated = 'updated' in row && row.updated === true;
    const known = byKey.get(key);
    if (known) known.updated ||= updated;
    else byKey.set(key, { message_id: row.message_id, page_id: row.page_id, slug: row.slug, title: row.title, updated, changed: new Date(row.updated_at).getTime() });
  }
  return [...byKey.values()]
    .sort((a, b) => (b.changed - a.changed) || (a.page_id < b.page_id ? -1 : a.page_id > b.page_id ? 1 : 0))
    .map(({ changed: _changed, ...source }) => source);
}

/** The mention items a read of the room or thread (`which`) marked seen. */
export async function mentionsReadInChat(orgId: string, userId: string, which: SQL): Promise<string[]> {
  const result = await db.execute(sql`SELECT ai.id FROM attention_items ai
      JOIN native_mention_deliveries nd ON nd.id = ai.source_id AND nd.org_id = ai.org_id AND nd.recipient_user_id = ai.user_id
      JOIN native_reference_states nr ON nr.id = nd.source_state_id AND nr.org_id = nd.org_id AND nr.source_kind = 'message'
      JOIN messages m ON m.id = nr.source_id AND m.org_id = nr.org_id AND m.is_deleted = false
      WHERE ai.org_id = ${orgId} AND ai.user_id = ${userId}
        AND ai.source_type = 'native_mention' AND ai.state = 'open_unseen'
        AND ${which}
        AND CASE WHEN m.parent_id IS NULL
          THEN EXISTS (SELECT 1 FROM space_members sm WHERE sm.space_id = m.space_id
            AND sm.user_id = ${userId} AND sm.last_read_at >= m.created_at)
          ELSE EXISTS (SELECT 1 FROM thread_reads tr WHERE tr.parent_message_id = m.parent_id
            AND tr.user_id = ${userId} AND tr.last_read_at >= m.created_at) END
        AND ${nativeDeliveryAccessSql(userId, sql`ai.source_id`, sql`ai.org_id`)}
      ORDER BY ai.last_event_at DESC
      LIMIT 100`);
  return result.rows.map((row) => String(row.id));
}

const QUEUED_WORK_ACTIONS = ['chat_mention', 'heartbeat_tick', 'trigger_dispatch', 'task_assigned', 'delegation_self_report'];

/** The ids settled-by-space listed, in its order, for a reader who can read the room. */
export async function settledInRoomIds(user: { id: string; org_id: string; role?: string }, spaceId: string, since?: string): Promise<string[]> {
  const settledInRoom = sql`(
    SELECT a.id, msg.id AS message_id, dismissal.user_id AS dismissed_by,
      CASE a.approval_status WHEN 'rejected' THEN dismissal.at ELSE a.executed_at END AS settled_at
    FROM ${actionsInRoomSql(user.org_id, spaceId)}
    LEFT JOIN LATERAL ${dismissalSql('a')} dismissal ON a.approval_status = 'rejected'
    WHERE (a.approval_status = 'rejected' OR (a.approval_status = 'approved' AND a.error IS NULL
        AND (a.message_id IS NOT NULL OR a.approved_by_user_id IS NOT NULL)))
      AND a.source IS DISTINCT FROM 'defty_capture'
      AND a.action NOT IN (${sql.join(QUEUED_WORK_ACTIONS.map((name) => sql`${name}`), sql`, `)})
    OFFSET 0
  ) placed`;
  const rows = await db.select({ id: agentActions.id }).from(agentActions)
    .innerJoin(settledInRoom, eq(agentActions.id, sql`placed.id`))
    .where(and(
      eq(agentActions.org_id, user.org_id),
      since ? sql`placed.settled_at >= ${sql.param(new Date(since), agentActions.executed_at)}` : sql`placed.settled_at IS NOT NULL`,
      and(visibleCaptureActionSql(user), visibleModuleActionSql(user.role, { userId: user.id, orgId: user.org_id })),
    ))
    .orderBy(sql`placed.settled_at DESC`, desc(agentActions.id))
    .limit(200);
  return rows.map((row) => row.id);
}
