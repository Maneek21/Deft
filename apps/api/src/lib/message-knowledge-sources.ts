// Which messages in a chat are the source of a Knowledge page, for the green
// dot beside them (170). Read-only: nothing here captures anything.
//
// A message is a page's source when the page cites it (wiki_citations,
// source_type 'message': Save to Knowledge, Defty's own saves, quiet-discussion
// capture) or names it as its origin (wiki_pages.origin_message_id). Thread
// replies are messages of the same chat, so they are included. A page is
// listed only while it is live, in the caller's workspace, and the caller can
// open it (wiki-visibility.ts); the route checks first that the caller may
// read the chat.

import { and, desc, eq, isNull, or, type AnyColumn } from 'drizzle-orm';
import { messages, wikiCitations, wikiPages } from '@deft/db/schema';
import { db } from './db.js';
import { visibleWikiPageCondition } from './wiki-visibility.js';

/** The most source links one chat answers with, newest messages first. */
export const MESSAGE_KNOWLEDGE_SOURCE_LIMIT = 1000;

export type MessageKnowledgeSource = { message_id: string; page_id: string; slug: string; title: string };

export async function messageKnowledgeSources(orgId: string, userId: string, spaceId: string): Promise<MessageKnowledgeSource[]> {
  const sourceMessage = (messageId: AnyColumn) => and(
    eq(messages.id, messageId),
    eq(messages.org_id, orgId),
    eq(messages.space_id, spaceId),
    eq(messages.is_deleted, false),
  );
  const livePage = and(eq(wikiPages.org_id, orgId), eq(wikiPages.is_deleted, false), visibleWikiPageCondition(userId, orgId));
  const columns = { page_id: wikiPages.id, slug: wikiPages.slug, title: wikiPages.title, at: messages.created_at };

  const [cited, origins] = await Promise.all([
    db.select({ message_id: wikiCitations.source_id, ...columns })
      .from(wikiCitations)
      .innerJoin(wikiPages, eq(wikiPages.id, wikiCitations.page_id))
      .innerJoin(messages, sourceMessage(wikiCitations.source_id))
      .where(and(
        eq(wikiCitations.source_type, 'message'),
        or(eq(wikiCitations.org_id, orgId), isNull(wikiCitations.org_id)),
        livePage,
      ))
      .orderBy(desc(messages.created_at))
      .limit(MESSAGE_KNOWLEDGE_SOURCE_LIMIT),
    db.select({ message_id: messages.id, ...columns })
      .from(wikiPages)
      .innerJoin(messages, sourceMessage(wikiPages.origin_message_id))
      .where(livePage)
      .orderBy(desc(messages.created_at))
      .limit(MESSAGE_KNOWLEDGE_SOURCE_LIMIT),
  ]);

  const seen = new Set<string>();
  const sources: Array<MessageKnowledgeSource & { at: Date }> = [];
  for (const row of [...cited, ...origins]) {
    const key = `${row.message_id}:${row.page_id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    sources.push(row);
  }
  return sources
    .sort((a, b) => b.at.getTime() - a.at.getTime())
    .slice(0, MESSAGE_KNOWLEDGE_SOURCE_LIMIT)
    .map(({ message_id, page_id, slug, title }) => ({ message_id, page_id, slug, title }));
}
