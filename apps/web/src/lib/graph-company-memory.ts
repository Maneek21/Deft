/**
 * What "Include company memory" does on a channel's Knowledge graph (Q23).
 * Off, the graph holds the channel's own pages; on, it also holds pages from
 * outside the channel (company pages) that were made from it or cite it
 * (wiki-visibility.ts, wikiPageRelevantToSpaceCondition). When there are none,
 * nothing changes, so the screen says so instead of seeming to ignore the press.
 */
export const INCLUDE_COMPANY_MEMORY_HINT = 'Also shows company pages made from or citing this channel.';

/** What the channel graph holds with the toggle on: said in place of the scope line, so a phone's toolbar keeps one line of text (round 3, point 8). */
export const CHANNEL_WITH_COMPANY_SCOPE = 'Channel pages and company pages made from or citing it';

/** The most pages the graph route returns when asked for no other number (routes/wiki.ts, GET /graph). */
export const GRAPH_PAGE_LIMIT = 200;

/** Whether the graph holds a page from outside channel `spaceId`. */
export function hasPagesFromOutside(nodes: ReadonlyArray<{ space_id?: string | null }>, spaceId: string): boolean {
  return nodes.some((node) => (node.space_id ?? null) !== spaceId);
}

/**
 * The line under the graph's controls: only with the toggle on, once the graph
 * is read for that same toggle (`nodes` null otherwise), and nothing from
 * outside came. A graph at GRAPH_PAGE_LIMIT pages may have been cut, so it is
 * then said of this view only, not of the channel.
 */
export function companyMemoryNote(state: {
  mode: 'org' | 'space';
  includeOrg: boolean;
  /** The graph as read for `includeOrg`; null while loading, after a failed read, or while it is still the graph of the other toggle. */
  nodes: ReadonlyArray<{ space_id?: string | null }> | null;
  spaceId: string;
  channelName: string | null | undefined;
}): string | null {
  if (state.mode !== 'space' || !state.includeOrg || !state.nodes || !state.spaceId) return null;
  if (hasPagesFromOutside(state.nodes, state.spaceId)) return null;
  const channel = state.channelName ? `#${state.channelName}` : 'this channel';
  return state.nodes.length >= GRAPH_PAGE_LIMIT
    ? `No company pages appear in this view of ${channel}.`
    : `No company pages come from or cite ${channel}.`;
}
