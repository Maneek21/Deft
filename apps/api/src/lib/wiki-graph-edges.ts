/**
 * The knowledge map's lines (170), worked out when the map is read, without AI. Every fact handed in here must already
 * be one the viewer can open: the route reads origins and citations through the guarded values of wiki-provenance.ts,
 * and only for the pages it draws. This file only decides which pairs to join and says why in plain words.
 *
 * Kinds, strongest first. One line per pair (either way round); the strongest kind wins.
 * - link: a stored wiki_links row, made by a person (Related pages) or by AI.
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

/** A tag on fewer pages joins nothing; a tag on more is too common to say the pages belong together. */
export const SHARED_TAG_MIN = 2;
export const SHARED_TAG_MAX = 5;
/** A group up to this size is joined pair by pair; a bigger one is joined to its first page, as a star. */
const FULL_GROUP_MAX = 6;
/** Marks the app sets on a page, which say nothing about its topic. */
const NOT_TOPICS = new Set(['reversed']);

const STRENGTH: Record<WikiGraphEdgeKind, number> = { link: 5, mention: 4, same_message: 3, same_source: 2, shared_tag: 1 };

const pairKey = (a: string, b: string) => (a < b ? `${a}\u0000${b}` : `${b}\u0000${a}`);
const inPlace = (place: string | null, without: string) => (place ? ` in #${place}` : without);

export function buildWikiGraphEdges(input: {
  nodes: WikiGraphNodeFacts[];
  links: Array<{ source: string; target: string }>;
}): WikiGraphEdge[] {
  const order = new Map(input.nodes.map((n, i) => [n.id, i]));
  const best = new Map<string, WikiGraphEdge>();

  const offer = (source: string, target: string, kind: WikiGraphEdgeKind, reason: string) => {
    if (source === target || !order.has(source) || !order.has(target)) return;
    const key = pairKey(source, target);
    const held = best.get(key);
    if (held && STRENGTH[held.kind] >= STRENGTH[kind]) return;
    best.set(key, { source, target, kind, reason, context: null });
  };

  /** Joins a group's pages: every pair while it is small, else each one to the first. */
  const join = (ids: string[], kind: WikiGraphEdgeKind, reason: (a: string, b: string) => string) => {
    const members = [...new Set(ids)].sort((a, b) => order.get(a)! - order.get(b)!);
    if (members.length < 2) return;
    if (members.length <= FULL_GROUP_MAX) {
      for (let i = 0; i < members.length; i++) {
        for (let j = i + 1; j < members.length; j++) offer(members[i]!, members[j]!, kind, reason(members[i]!, members[j]!));
      }
      return;
    }
    for (const other of members.slice(1)) offer(members[0]!, other, kind, reason(members[0]!, other));
  };

  for (const link of input.links) offer(link.source, link.target, 'link', 'One page lists the other as a related page.');

  for (const page of input.nodes) {
    for (const mentioned of page.mentions) offer(page.id, mentioned, 'mention', 'One page mentions the other.');
  }

  // The same message first, so that a pair from one message is not called a thread.
  const byMessage = new Map<string, string[]>();
  const byRoot = new Map<string, string[]>();
  const places = new Map<string, string | null>();
  for (const page of input.nodes) {
    if (!page.origin) continue;
    byMessage.set(page.origin.message, [...(byMessage.get(page.origin.message) ?? []), page.id]);
    byRoot.set(page.origin.root, [...(byRoot.get(page.origin.root) ?? []), page.id]);
    places.set(page.id, page.origin.place);
  }
  for (const ids of byMessage.values()) {
    join(ids, 'same_message', (a) => `Both come from the same ${places.get(a) ? 'message' : 'chat message'}${inPlace(places.get(a) ?? null, '')}.`);
  }
  for (const ids of byRoot.values()) {
    join(ids, 'same_message', (a) => `Both come from the same ${places.get(a) ? 'thread' : 'chat thread'}${inPlace(places.get(a) ?? null, '')}.`);
  }

  const bySource = new Map<string, { ids: string[]; place: string | null }>();
  for (const page of input.nodes) {
    for (const source of page.sources) {
      const group = bySource.get(source.key) ?? { ids: [], place: source.place };
      group.ids.push(page.id);
      bySource.set(source.key, group);
    }
  }
  for (const [key, group] of bySource) {
    const what = key.startsWith('message:') ? 'message' : 'source';
    join(group.ids, 'same_source', () => (group.place
      ? `Both cite the same ${what} in #${group.place}.`
      : `Both cite the same ${what === 'message' ? 'chat message' : 'source'}.`));
  }

  const byTag = new Map<string, { ids: string[]; shown: string }>();
  for (const page of input.nodes) {
    for (const raw of new Set(page.tags.map((t) => t.trim()).filter(Boolean))) {
      const key = raw.toLowerCase();
      if (NOT_TOPICS.has(key)) continue;
      const group = byTag.get(key) ?? { ids: [], shown: raw };
      if (!group.ids.includes(page.id)) group.ids.push(page.id);
      byTag.set(key, group);
    }
  }
  for (const group of byTag.values()) {
    if (group.ids.length < SHARED_TAG_MIN || group.ids.length > SHARED_TAG_MAX) continue;
    join(group.ids, 'shared_tag', () => `Both are tagged “${group.shown}”.`);
  }

  return [...best.values()].sort((a, b) => (order.get(a.source)! - order.get(b.source)!) || (order.get(a.target)! - order.get(b.target)!));
}
