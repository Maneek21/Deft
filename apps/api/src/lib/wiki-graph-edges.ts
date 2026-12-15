/**
 * The knowledge map's lines (170), worked out when the map is read, without AI. Every fact handed in here must already
 * be one the viewer can open: the route reads origins and citations through the guarded values of wiki-provenance.ts,
 * and only for the pages it draws. This file only decides which pairs to join and says why in plain words.
 *
 * Kinds, strongest first. One line per pair (either way round); the strongest kind wins.
 * - link: a stored wiki_links row, saved with a page (the API's related_slugs) or made by AI. The page shows them under Linked Pages.
 * - mention: a page's text holds a page mention of the other ([[deft:wiki_page:<id>]] or its chip).
 * - same_message: both pages come from the same chat message, or from the same thread.
 * - same_source: both pages cite the same source.
 * - shared_tag: both carry a tag that only SHARED_TAG_MIN to SHARED_TAG_MAX of the drawn pages carry.
 */

export type WikiGraphEdgeKind = 'link' | 'mention' | 'same_message' | 'same_source' | 'shared_tag';

export type WikiGraphEdge = {
  source: string;
  target: string;
  kind: WikiGraphEdgeKind;
  reason: string;
  /** Kept for older readers. Always null: a stored link's context is free text with no rule for where it came from. */
  context: null;
};

export type WikiGraphNodeFacts = {
  id: string;
  tags: string[];
  /** Ids of the pages this page's text mentions. */
  mentions: string[];
  /** The chat message the page came from, when the viewer can open it; `root` is its thread's first message. */
  origin: { message: string; root: string; place: string | null } | null;
  /** The sources the page cites that the viewer can open, as `type:id`, with the channel's name when it may be named. */
  sources: Array<{ key: string; place: string | null }>;
};

/**
 * A tag joins pages only when SHARED_TAG_MIN to SHARED_TAG_MAX of the DRAWN pages carry it. One page joins nothing; a
 * tag on more is too common to say the pages belong together. The count is over the drawn pages only: when the limit
 * cuts, a tag carried by many pages in the scope but drawn on a few still joins those few.
 */
export const SHARED_TAG_MIN = 2;
export const SHARED_TAG_MAX = 5;
/** A group up to this size is joined pair by pair; a bigger one is joined to its first page, as a star. */
const FULL_GROUP_MAX = 6;
/** Marks the app sets on a page, which say nothing about its topic. */
const NOT_TOPICS = new Set(['reversed']);

const pairKey = (a: string, b: string) => (a < b ? `${a}\u0000${b}` : `${b}\u0000${a}`);

/**
 * Two steps. First the groups choose which pairs get a line: every pair of a small group, a star for a big one. Then
 * each chosen pair is given the strongest fact the two pages share, whichever group chose it, so a pair chosen by a
 * tag that also shares a message is called the same message.
 */
export function buildWikiGraphEdges(input: {
  nodes: WikiGraphNodeFacts[];
  links: Array<{ source: string; target: string }>;
}): WikiGraphEdge[] {
  const order = new Map(input.nodes.map((n, i) => [n.id, i]));
  const facts = new Map(input.nodes.map((n) => [n.id, n]));
  const chosen = new Map<string, [string, string]>();

  const choose = (a: string, b: string) => {
    if (a === b || !order.has(a) || !order.has(b)) return;
    const key = pairKey(a, b);
    if (chosen.has(key)) return;
    chosen.set(key, order.get(a)! <= order.get(b)! ? [a, b] : [b, a]);
  };

  /** Chooses a group's pairs: every pair while it is small, else each page with the first. */
  const join = (ids: string[]) => {
    const members = [...new Set(ids)].filter((id) => order.has(id)).sort((a, b) => order.get(a)! - order.get(b)!);
    if (members.length < 2) return;
    if (members.length <= FULL_GROUP_MAX) {
      for (let i = 0; i < members.length; i++) {
        for (let j = i + 1; j < members.length; j++) choose(members[i]!, members[j]!);
      }
      return;
    }
    for (const other of members.slice(1)) choose(members[0]!, other);
  };

  const groupBy = <K>(pick: (page: WikiGraphNodeFacts) => Iterable<K>) => {
    const groups = new Map<K, string[]>();
    for (const page of input.nodes) {
      for (const key of new Set(pick(page))) {
        const ids = groups.get(key);
        if (ids) ids.push(page.id); else groups.set(key, [page.id]);
      }
    }
    return groups;
  };

  const linked = new Set<string>();
  for (const link of input.links) {
    if (link.source === link.target || !order.has(link.source) || !order.has(link.target)) continue;
    linked.add(pairKey(link.source, link.target));
    // A stored link keeps the way round it was made.
    if (!chosen.has(pairKey(link.source, link.target))) chosen.set(pairKey(link.source, link.target), [link.source, link.target]);
  }
  const mentioned = new Set<string>();
  for (const page of input.nodes) {
    for (const other of page.mentions) {
      if (other === page.id || !order.has(other)) continue;
      mentioned.add(pairKey(page.id, other));
      choose(page.id, other);
    }
  }

  const topicsOf = (page: WikiGraphNodeFacts) => new Map(page.tags.map((t) => t.trim()).filter(Boolean)
    .filter((t) => !NOT_TOPICS.has(t.toLowerCase())).map((t) => [t.toLowerCase(), t] as const));
  const byTag = groupBy((page) => topicsOf(page).keys());
  const rareTags = new Set([...byTag].filter(([, ids]) => ids.length >= SHARED_TAG_MIN && ids.length <= SHARED_TAG_MAX).map(([tag]) => tag));

  for (const ids of groupBy((page) => (page.origin ? [page.origin.message] : [])).values()) join(ids);
  for (const ids of groupBy((page) => (page.origin ? [page.origin.root] : [])).values()) join(ids);
  for (const ids of groupBy((page) => page.sources.map((s) => s.key)).values()) join(ids);
  for (const [tag, ids] of byTag) if (rareTags.has(tag)) join(ids);

  /** The strongest fact a and b share, strongest kind first. */
  const strongest = (a: WikiGraphNodeFacts, b: WikiGraphNodeFacts): Omit<WikiGraphEdge, 'source' | 'target' | 'context'> | null => {
    const key = pairKey(a.id, b.id);
    if (linked.has(key)) return { kind: 'link', reason: 'One page links to the other.' };
    if (mentioned.has(key)) return { kind: 'mention', reason: 'One page mentions the other.' };
    if (a.origin && b.origin && a.origin.message === b.origin.message) {
      const place = a.origin.place;
      return { kind: 'same_message', reason: place ? `Both come from the same message in #${place}.` : 'Both come from the same chat message.' };
    }
    if (a.origin && b.origin && a.origin.root === b.origin.root) {
      const place = a.origin.place;
      return { kind: 'same_message', reason: place ? `Both come from the same thread in #${place}.` : 'Both come from the same chat thread.' };
    }
    const shared = a.sources.find((s) => b.sources.some((t) => t.key === s.key));
    if (shared) {
      const what = shared.key.startsWith('message:') ? 'message' : 'source';
      return {
        kind: 'same_source',
        reason: shared.place ? `Both cite the same ${what} in #${shared.place}.` : `Both cite the same ${what === 'message' ? 'chat message' : 'source'}.`,
      };
    }
    const theirs = topicsOf(b);
    const tag = [...topicsOf(a)].find(([k]) => rareTags.has(k) && theirs.has(k));
    if (tag) return { kind: 'shared_tag', reason: `Both are tagged “${tag[1]}”.` };
    return null;
  };

  const edges: WikiGraphEdge[] = [];
  for (const [a, b] of chosen.values()) {
    const fact = strongest(facts.get(a)!, facts.get(b)!);
    if (fact) edges.push({ source: a, target: b, ...fact, context: null });
  }
  return edges.sort((x, y) => (order.get(x.source)! - order.get(y.source)!) || (order.get(x.target)! - order.get(y.target)!));
}
