/**
 * The green dot (170): what was captured as Knowledge, beside the message or
 * document it came from. This file decides which page a dot names and what it
 * says; components/knowledge-dot.tsx draws it.
 *
 * A message has a dot only when the server lists it as the source of a page
 * the viewer can open (GET /api/spaces/:id/knowledge/sources?ids=…): a page
 * that cites it (Save to Knowledge among them), names it as its origin, or was
 * made or updated from it by a capture. The server checks each page, and sends
 * the page's current title and slug; nothing here reads a capture receipt's own
 * copy. A document has one when a page was made from it
 * (GET /api/documents/:id/knowledge).
 */

/** A message that is the source of a page, as the server lists it. */
export type KnowledgeSource = { message_id: string; page_id: string; slug: string; title: string; updated?: boolean };

/** A page made from a document, as the server lists it. */
export type DocumentKnowledgePage = { id: string; slug: string; title: string };

/** What one dot shows: the page it opens, and how many more pages came from the same place. */
export type KnowledgeMark = { slug: string; title: string; updated: boolean; more: number };

/**
 * What a chat's room hears when a page is saved, changed or removed: which
 * page, which chat, which message. No title, slug or text: the dot and the
 * Knowledge panel read those again through the checked reads.
 */
export type KnowledgeChangeNotice = { id: string; space_id: string; source_message_id: string | null };

/** The most messages one sources read asks about (the server's limit). */
export const KNOWLEDGE_IDS_PER_READ = 100;

export function knowledgeHref(slug: string): string {
  return `/knowledge?slug=${encodeURIComponent(slug)}`;
}

/** The dot's text alternative, read by screen readers and shown on hover. */
export function knowledgeDotLabel(mark: KnowledgeMark): string {
  const more = mark.more > 0 ? `, plus ${mark.more} more page${mark.more === 1 ? '' : 's'}` : '';
  return `${mark.updated ? 'Knowledge updated' : 'Captured in Knowledge'}: ${mark.title}${more}`;
}

/** A message's "…" when the message has a page: its own name, then what the badge on it means. */
export function knowledgeActionsLabel(name: string, mark: KnowledgeMark | null | undefined): string {
  return mark ? `${name}, ${mark.updated ? 'Knowledge updated' : 'Captured in Knowledge'}` : name;
}

/** The first row of a message's actions when it has a page: the link to that page. */
export function knowledgeOpenLabel(mark: KnowledgeMark): string {
  return `Open in Knowledge: ${mark.title}`;
}

// A read that is not a list (a stand-in, an old cache entry) counts as no page.
const listOf = <T,>(value: readonly T[] | undefined): readonly T[] => (Array.isArray(value) ? value : []);

/** The sources read for one chat, without its message ids: every read of the chat starts with it. */
export function knowledgeSourcesBase(spaceId: string): string {
  return `/api/spaces/${encodeURIComponent(spaceId)}/knowledge/sources`;
}

/** The messages shown, each once, in reads of at most KNOWLEDGE_IDS_PER_READ. */
export function knowledgeIdBatches(messageIds: readonly string[]): string[][] {
  const ids = [...new Set(messageIds.filter((id) => typeof id === 'string' && id.length > 0))];
  const batches: string[][] = [];
  for (let at = 0; at < ids.length; at += KNOWLEDGE_IDS_PER_READ) batches.push(ids.slice(at, at + KNOWLEDGE_IDS_PER_READ));
  return batches;
}

/** One read: the chat's sources for these messages. */
export function knowledgeSourcesUrl(spaceId: string, messageIds: readonly string[]): string {
  return `${knowledgeSourcesBase(spaceId)}?ids=${messageIds.map(encodeURIComponent).join(',')}`;
}

/**
 * One mark per message: the pages the server listed for it, each page once.
 * The dot opens the first; it says "updated" when that page was changed from
 * the message rather than made from it.
 */
export function knowledgeMarksByMessage(sources: readonly KnowledgeSource[] | undefined): Record<string, KnowledgeMark> {
  const pagesByMessage = new Map<string, Map<string, KnowledgeSource>>();
  for (const source of listOf(sources)) {
    if (!source || !source.message_id || !source.slug) continue;
    const pages = pagesByMessage.get(source.message_id) ?? new Map<string, KnowledgeSource>();
    const known = pages.get(source.page_id);
    if (known) pages.set(source.page_id, { ...known, updated: known.updated === true || source.updated === true });
    else pages.set(source.page_id, source);
    pagesByMessage.set(source.message_id, pages);
  }
  const marks: Record<string, KnowledgeMark> = {};
  for (const [messageId, pages] of pagesByMessage) {
    const [primary, ...rest] = [...pages.values()];
    if (!primary) continue;
    marks[messageId] = { slug: primary.slug, title: primary.title, updated: primary.updated === true, more: rest.length };
  }
  return marks;
}

/** `next`, with the marks (and, when nothing changed, the whole record) that `before` already had. */
export function sameKnowledgeMarks(before: Record<string, KnowledgeMark>, next: Record<string, KnowledgeMark>): Record<string, KnowledgeMark> {
  const ids = Object.keys(next);
  let same = ids.length === Object.keys(before).length;
  const marks: Record<string, KnowledgeMark> = {};
  for (const id of ids) {
    const [was, now] = [before[id], next[id]!];
    const kept = was && was.slug === now.slug && was.title === now.title && was.updated === now.updated && was.more === now.more;
    marks[id] = kept ? was : now;
    if (!kept) same = false;
  }
  return same ? before : marks;
}

/** The sources without a page that was just removed, so its dot goes at once. */
export function withoutKnowledgePage(sources: readonly KnowledgeSource[] | undefined, pageId: string): KnowledgeSource[] {
  return listOf(sources).filter((source) => source?.page_id !== pageId);
}

/**
 * Whether a notice is about this chat: its page was saved from this chat, or
 * from a message shown here. A notice from any other chat reads nothing again.
 */
export function noticeConcernsChat(notice: unknown, spaceId: string, shownMessageIds: ReadonlySet<string> = new Set()): notice is KnowledgeChangeNotice {
  if (!notice || typeof notice !== 'object') return false;
  const { space_id: noticeSpace, source_message_id: messageId } = notice as Partial<KnowledgeChangeNotice>;
  if (typeof noticeSpace === 'string' && noticeSpace === spaceId) return true;
  return typeof messageId === 'string' && shownMessageIds.has(messageId);
}

/** The mark for a document: its newest page, or null when none was made from it. */
export function documentKnowledgeMark(pages: readonly DocumentKnowledgePage[] | undefined): KnowledgeMark | null {
  const [first, ...rest] = listOf(pages);
  if (!first) return null;
  return { slug: first.slug, title: first.title, updated: false, more: rest.length };
}
