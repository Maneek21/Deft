// Which Knowledge pages a document became, for the green dot by its title
// (170). Read-only: nothing here captures anything.
//
// Today one path records that a document became a Knowledge page: the
// note_to_wiki action (lib/agent-actions.ts), which keeps the document's id
// in its after_state as `source_document_id` beside the new page's
// `wiki_page_id`. Classification capture works on chat messages, and
// connected-app capture on outside threads, so neither names a document.
//
// A page is listed only when the caller can open it (wiki-visibility.ts) and
// it is live, in the caller's workspace; a guest is told of none, since a
// guest never reads team-wide Knowledge through a document. The caller's
// access to the document itself is checked by the route first.

import { and, desc, eq, sql } from 'drizzle-orm';
import { agentActions, wikiPages } from '@deft/db/schema';
import { db } from './db.js';
import { isGuestMember } from './guest-org-memory.js';
import { visibleWikiPageCondition } from './wiki-visibility.js';

/** The most pages one document lists. */
export const DOCUMENT_KNOWLEDGE_PAGE_LIMIT = 20;

export type DocumentKnowledgePage = { id: string; slug: string; title: string };

export async function documentKnowledgePages(orgId: string, userId: string, documentId: string): Promise<DocumentKnowledgePage[]> {
  if (await isGuestMember(orgId, userId)) return [];
  return db
    .select({ id: wikiPages.id, slug: wikiPages.slug, title: wikiPages.title })
    .from(wikiPages)
    .where(and(
      eq(wikiPages.org_id, orgId),
      eq(wikiPages.is_deleted, false),
      visibleWikiPageCondition(userId, orgId),
      sql`exists (
        select 1 from ${agentActions}
        where ${agentActions.org_id} = ${orgId}
          and ${agentActions.action} = 'note_to_wiki'
          and ${agentActions.executed_at} is not null
          and ${agentActions.after_state}->>'source_document_id' = ${documentId}
          and ${agentActions.after_state}->>'wiki_page_id' = ${wikiPages.id}
      )`,
    ))
    .orderBy(desc(wikiPages.updated_at))
    .limit(DOCUMENT_KNOWLEDGE_PAGE_LIMIT);
}
