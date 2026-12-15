/**
 * The green dot (170): what was captured as Knowledge, beside the message or
 * document it came from. This file decides which page a dot names and what it
 * says; components/knowledge-dot.tsx draws it.
 *
 * A message has a dot when it is the source of a Knowledge page the viewer
 * can open (GET /api/spaces/:id/knowledge/sources: a page that cites it, Save
 * to Knowledge among them, or names it as its origin), or when one of its
 * work intents was converted into a page (the capture receipt). A document has
 * one when a page was made from it (GET /api/documents/:id/knowledge).
 */

/** A message that is the source of a page, as the server lists it. */
export type KnowledgeSource = { message_id: string; page_id: string; slug: string; title: string };

/** A work intent as GET /api/work-intents lists it; only converted ones with a page count. */
export type KnowledgeReceipt = {
  id: string;
  status: string;
  title: string | null;
  source_message_id: string | null;
  proposed_action: string | null;
  metadata: Record<string, unknown> | null;
};

/** A page made from a document, as the server lists it. */
export type DocumentKnowledgePage = { id: string; slug: string; title: string };

/** What one dot shows: the page it opens, and how many more pages came from the same place. */
export type KnowledgeMark = { slug: string; title: string; updated: boolean; more: number };

export function knowledgeHref(slug: string): string {
  return `/knowledge?slug=${encodeURIComponent(slug)}`;
}

/** The dot's text alternative, read by screen readers and shown on hover. */
export function knowledgeDotLabel(mark: KnowledgeMark): string {
  const more = mark.more > 0 ? `, plus ${mark.more} more page${mark.more === 1 ? '' : 's'}` : '';
  return `${mark.updated ? 'Knowledge updated' : 'Captured in Knowledge'}: ${mark.title}${more}`;
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

type Page = { key: string; slug: string; title: string; updated: boolean; weight: number };

/** The page of a converted work intent, or null when it made none. */
function receiptPage(intent: KnowledgeReceipt): Page | null {
  if (intent.status !== 'converted') return null;
  const metadata = intent.metadata ?? {};
  const slug = text(metadata.converted_wiki_slug);
  if (!slug) return null;
  return {
    key: text(metadata.converted_wiki_page_id) ?? `slug:${slug}`,
    slug,
    title: text(metadata.converted_wiki_title) ?? text(intent.title) ?? 'Knowledge page',
    updated: intent.proposed_action === 'wiki_update' || metadata.update_kind === 'wiki_content',
    weight: 1,
  };
}

/**
 * One mark per message: the pages its sources and receipts name, each page
 * once. The dot opens the page named most often (a source the server listed
 * wins a tie, being checked for the viewer now).
 */
// A read that is not a list (a stand-in, an old cache entry) counts as no page.
const listOf = <T,>(value: readonly T[] | undefined): readonly T[] => (Array.isArray(value) ? value : []);

export function knowledgeMarksByMessage(
  sources: readonly KnowledgeSource[] | undefined,
  receipts: readonly KnowledgeReceipt[] | undefined,
): Record<string, KnowledgeMark> {
  const pagesByMessage = new Map<string, Map<string, Page>>();
  const add = (messageId: string, page: Page) => {
    const pages = pagesByMessage.get(messageId) ?? new Map<string, Page>();
    const existing = pages.get(page.key) ?? [...pages.values()].find((known) => known.slug === page.slug);
    if (existing) {
      existing.weight += page.weight;
      existing.updated ||= page.updated;
    } else pages.set(page.key, page);
    pagesByMessage.set(messageId, pages);
  };
  for (const source of listOf(sources)) {
    if (!source.message_id || !source.slug) continue;
    add(source.message_id, { key: source.page_id, slug: source.slug, title: source.title, updated: false, weight: 1.5 });
  }
  for (const intent of listOf(receipts)) {
    if (!intent.source_message_id) continue;
    const page = receiptPage(intent);
    if (page) add(intent.source_message_id, page);
  }
  const marks: Record<string, KnowledgeMark> = {};
  for (const [messageId, pages] of pagesByMessage) {
    const all = [...pages.values()];
    const primary = all.reduce((best, page) => (page.weight > best.weight ? page : best));
    marks[messageId] = { slug: primary.slug, title: primary.title, updated: primary.updated, more: all.length - 1 };
  }
  return marks;
}

/** The mark for a document: its newest page, or null when none was made from it. */
export function documentKnowledgeMark(pages: readonly DocumentKnowledgePage[] | undefined): KnowledgeMark | null {
  const [first, ...rest] = listOf(pages);
  if (!first) return null;
  return { slug: first.slug, title: first.title, updated: false, more: rest.length };
}
