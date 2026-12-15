/**
 * What "Include company memory" does on a channel's Knowledge graph (Q23).
 * Off, the graph holds the channel's own pages; on, it also holds pages from
 * outside the channel (company pages) that were made from it or cite it
 * (wiki-visibility.ts, wikiPageRelevantToSpaceCondition). When there are none,
 * nothing changes, so the screen says so instead of seeming to ignore the press.
 */
export const INCLUDE_COMPANY_MEMORY_HINT = 'Also shows company pages made from or citing this channel.';

/** Whether the graph holds a page from outside channel `spaceId`. */
export function hasPagesFromOutside(nodes: ReadonlyArray<{ space_id?: string | null }>, spaceId: string): boolean {
  return nodes.some((node) => (node.space_id ?? null) !== spaceId);
}

/** The line under the graph's controls: only with the toggle on, once the graph is read, and nothing from outside came. */
export function companyMemoryNote(state: {
  mode: 'org' | 'space';
  includeOrg: boolean;
  /** The graph as read; null while loading or after a failed read. */
  nodes: ReadonlyArray<{ space_id?: string | null }> | null;
  spaceId: string;
  channelName: string | null | undefined;
}): string | null {
  if (state.mode !== 'space' || !state.includeOrg || !state.nodes || !state.spaceId) return null;
  if (hasPagesFromOutside(state.nodes, state.spaceId)) return null;
  return state.channelName
    ? `No company pages come from or cite #${state.channelName}.`
    : 'No company pages come from or cite this channel.';
}
