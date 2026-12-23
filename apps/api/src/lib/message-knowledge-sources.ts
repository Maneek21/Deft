// Which messages in a chat are the source of a Knowledge page, for the green
// dot beside them (170). Read-only: nothing here captures anything.
//
// A message is a page's source when the page cites it (wiki_citations,
// source_type 'message': Save to Knowledge, Defty's own saves, quiet-discussion
// capture), names it as its origin (wiki_pages.origin_message_id), or a capture
// receipt (a converted work intent) names the page it made from it. Thread
// replies are messages of the same chat, so they are included.
//
// The caller names the messages it shows (at most MESSAGE_KNOWLEDGE_IDS_PER_READ
// at a time), so an old message saved today gets its dot however busy the chat.
// A page is listed only while it is live, in the caller's workspace, and the
// caller can open it (wiki-visibility.ts). A room recorded beside the link (the
// citation's source_space_id, the page's origin_space_id, the receipt's
// space_id) must be readable too, as Knowledge's own provenance requires
// (wiki-provenance.ts). The route checks first that the caller may read the
// chat. A receipt's own copy of the page's title and slug, stored when it was
// converted, is never sent: only the page's current ones are.
//
// The list is in a fixed order, the page changed last first and then by page id, so a
// message's first page (the one its dot opens) stays the same from read to read.

import { and, eq, inArray, isNull, or, sql, type AnyColumn, type SQLWrapper } from 'drizzle-orm';
import { messages, wikiCitations, wikiPages, workIntents } from '@deft/db/schema';
import { db } from './db.js';
import { readableSpaceIdsSubquerySql } from './wiki-provenance.js';
import { visibleWikiPageCondition } from './wiki-visibility.js';

/** The most messages one read asks about; the web reads a longer chat in batches of this size. */
export const MESSAGE_KNOWLEDGE_IDS_PER_READ = 100;

/** `updated`: a capture receipt says this message changed the page rather than made it. */
export type MessageKnowledgeSource = { message_id: string; page_id: string; slug: string; title: string; updated: boolean };

export async function messageKnowledgeSources(
  orgId: string,
  userId: string,
  spaceId: string,
  messageIds: readonly string[],
): Promise<MessageKnowledgeSource[]> {
  const ids = [...new Set(messageIds)].slice(0, MESSAGE_KNOWLEDGE_IDS_PER_READ);
  if (ids.length === 0) return [];
  // Few messages are a source of any page: the statements below, which carry the access rules and take long to plan,
  // are sent only for the messages, and the kinds of link, that this finds.
  const linked = await db.execute<{ via: 'citation' | 'origin' | 'receipt'; message_id: string }>(sql`
    SELECT 'citation' AS via, source_id AS message_id FROM wiki_citations
      WHERE (org_id = ${orgId} OR org_id IS NULL) AND source_type = 'message' AND source_id = ANY(${sql.param(ids)}::text[])
    UNION SELECT 'origin', origin_message_id FROM wiki_pages
      WHERE org_id = ${orgId} AND is_deleted = false AND origin_message_id = ANY(${sql.param(ids)}::text[])
    UNION SELECT 'receipt', source_message_id FROM work_intents
      WHERE org_id = ${orgId} AND status = 'converted' AND source_message_id = ANY(${sql.param(ids)}::text[])`);
  const linkedBy = (via: 'citation' | 'origin' | 'receipt') => linked.rows.filter((row) => row.via === via).map((row) => row.message_id);
  const [citedIds, originIds, receiptIds] = [linkedBy('citation'), linkedBy('origin'), linkedBy('receipt')];
  const readableSpaces = readableSpaceIdsSubquerySql(userId, orgId);
  const readableOrUnset = (spaceIdColumn: SQLWrapper) => sql`(${spaceIdColumn} IS NULL OR ${spaceIdColumn} IN (${readableSpaces}))`;
  const sourceMessage = (messageId: AnyColumn, among: string[]) => and(
    eq(messages.id, messageId),
    inArray(messages.id, among),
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
    citedIds.length === 0 ? [] : db.select(columns)
      .from(wikiCitations)
      .innerJoin(wikiPages, eq(wikiPages.id, wikiCitations.page_id))
      .innerJoin(messages, sourceMessage(wikiCitations.source_id, citedIds))
      .where(and(
        eq(wikiCitations.source_type, 'message'),
        or(eq(wikiCitations.org_id, orgId), isNull(wikiCitations.org_id)),
        readableOrUnset(wikiCitations.source_space_id),
        livePage,
      )),
    originIds.length === 0 ? [] : db.select(columns)
      .from(wikiPages)
      .innerJoin(messages, sourceMessage(wikiPages.origin_message_id, originIds))
      .where(and(readableOrUnset(wikiPages.origin_space_id), livePage)),
    receiptIds.length === 0 ? [] : db.select({
      ...columns,
      updated: sql<boolean>`(${workIntents.proposed_action} = 'wiki_update' OR ${workIntents.metadata}->>'update_kind' = 'wiki_content')`,
    })
      .from(workIntents)
      .innerJoin(messages, sourceMessage(workIntents.source_message_id, receiptIds))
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
