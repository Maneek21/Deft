/**
 * The knowledge map's lines (170): what each kind looks like, the key that says so, and the words the map shows.
 * The lines themselves are worked out by the server (GET /api/wiki/graph), only from what the viewer can open.
 * Kept apart from graph.tsx so that it is read without the drawing library.
 */

export type GraphEdgeKind = 'link' | 'mention' | 'same_message' | 'same_source' | 'shared_tag';

export type GraphEdgeData = {
  source: string;
  target: string;
  /** Older answers have no kind: they were all stored links. */
  kind?: GraphEdgeKind;
  reason?: string;
  context?: string | null;
};

/** A link a person or AI made is solid; one the map found by itself is dashed. Never colour alone. */
export const isMadeLink = (kind: GraphEdgeKind | undefined) => kind === undefined || kind === 'link';

/** The dash, in px on screen, for a line of this kind; null for a solid line. */
export const dashFor = (kind: GraphEdgeKind | undefined): [number, number] | null => (isMadeLink(kind) ? null : [6, 4]);

/** Every line is drawn in this token: 3:1 or better against the map in light and dark (knowledge-mounted.test.ts). */
export const LINE_COLOUR = 'var(--input-border)';

export const KEY_MADE = 'Linked by a person or AI';
export const KEY_FOUND = 'Found by Deft: a mention, the same source or a tag';

/** The reason a line is drawn, for one that came without one. */
export const reasonOf = (edge: GraphEdgeData) => edge.reason || 'One page lists the other as a related page.';

/** The words for a line: the two pages and why they are joined. */
export function lineWords(edge: GraphEdgeData, titleOf: (id: string) => string) {
  return `${titleOf(edge.source)} and ${titleOf(edge.target)}: ${reasonOf(edge)}`;
}

/** The lines of a page and the page at the other end of each. */
export function linesOf(edges: GraphEdgeData[], id: string) {
  return edges.flatMap((edge) => (edge.source === id ? [{ edge, other: edge.target }] : edge.target === id ? [{ edge, other: edge.source }] : []));
}

/** The totals above the map. When the limit cuts pages, it says how many of how many are shown. */
export function graphCountWords(shown: number, total: number | undefined, lines: number) {
  const pages = total !== undefined && total > shown ? `showing ${shown} of ${total} pages` : `${shown} ${shown === 1 ? 'page' : 'pages'}`;
  return `${pages} · ${lines} ${lines === 1 ? 'connection' : 'connections'}`;
}

function Sample({ made }: { made: boolean }) {
  return (
    <svg width="22" height="8" viewBox="0 0 22 8" aria-hidden="true" className="shrink-0">
      <line x1="1" y1="4" x2="21" y2="4" strokeWidth="2" strokeLinecap="round" style={{ stroke: LINE_COLOUR }}
        {...(made ? {} : { strokeDasharray: '6 4', 'data-dashed': '' })} />
    </svg>
  );
}

/** The key under the map: what a solid and a dashed line mean. */
export function GraphLineKey() {
  return (
    <>
      <span className="deft-chip" data-key-line="made"><Sample made /> {KEY_MADE}</span>
      <span className="deft-chip" data-key-line="found"><Sample made={false} /> {KEY_FOUND}</span>
    </>
  );
}

/** Pages but no lines: says so, and how to join them. */
export function GraphNoLines() {
  return (
    <div data-graph-no-lines role="note" className="flex-shrink-0 border-b border-[var(--ghost-border)] px-3 py-2 text-[13px]" style={{ color: 'var(--on-surface-variant)' }}>
      <span className="font-medium" style={{ color: 'var(--on-surface)' }}>No lines between these pages yet.</span>{' '}
      To join two pages, add one under Related pages when you edit a page, or @-mention a page in another page&apos;s text.
    </div>
  );
}
