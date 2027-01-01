import { wikiPages } from '@deft/db/schema';
import type { db } from './db.js';
import { insertWikiPageWithRetry, newWikiPageBaseSlug } from './wiki-page-slug.js';

export type ContextWriteDatabase = Pick<typeof db, 'select' | 'insert'>;
export type ContextCreator = Readonly<{ id: string; org_id: string }>;

/** Shared destination writes: ordinary routes and reviewed Email transfers use
 * the same defaults and provenance. Authorization belongs to the caller, which
 * can hold its existing transaction through both creation and its receipt.
 * Notes are documents since the notes move (F15): nothing writes a note row
 * any more, and a note destination creates a document (lib/legacy-notes.ts). */
export async function createNativeKnowledge(database: ContextWriteDatabase, user: ContextCreator,
  input: { space_id: string; type: typeof wikiPages.$inferInsert.type; title: string; content: string;
    metadata: unknown; source_message_id?: string | null; source_space_id?: string | null;
    created_via?: string }) {
  const base = newWikiPageBaseSlug(input.title, 'knowledge');
  // The actual unique index arbitrates concurrent creates. A preflight lookup
  // alone lets two distinct reviewed requests choose the same slug and fail.
  return insertWikiPageWithRetry(base, (slug) => database.insert(wikiPages).values({ org_id: user.org_id, user_id: user.id,
    space_id: input.space_id, origin_space_id: input.source_space_id ?? input.space_id,
    origin_message_id: input.source_message_id ?? null, origin_user_id: user.id,
    created_via: input.created_via ?? 'space_knowledge_panel', scope: 'space', type: input.type,
    title: input.title, slug, content: input.content || '', metadata: input.metadata, confidence: 0.9 })
    .onConflictDoNothing({ target: [wikiPages.org_id, wikiPages.slug] }).returning());
}
