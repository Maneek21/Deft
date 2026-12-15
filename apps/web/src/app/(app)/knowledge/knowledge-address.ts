/**
 * What the Knowledge address holds (170): the view, and for the map its scope, so that Back, a page opened beside the
 * map and a shared link all come back to the same map. Kept apart from page.tsx so that it can be tested by itself.
 */

export type KnowledgeView = 'pages' | 'graph' | 'activity' | 'stats' | 'doctor';

export const KNOWLEDGE_VIEWS: ReadonlyArray<KnowledgeView> = ['pages', 'graph', 'activity', 'stats', 'doctor'];

/**
 * The view an address asks for. Knowledge opens on the map: with no ?view= it is the graph, unless the address filters
 * the list (?type=), as older links to the list do.
 */
export function viewOfAddress(params: URLSearchParams): KnowledgeView {
  const view = params.get('view');
  if (view && (KNOWLEDGE_VIEWS as readonly string[]).includes(view)) return view as KnowledgeView;
  if (params.get('type')) return 'pages';
  return 'graph';
}

export type GraphScope = { mode: 'org' | 'space'; spaceId: string; includeOrg: boolean };

/** Older names for the map's scope, still read from links but never written. */
const OLD_SCOPE_NAMES = ['graph', 'space', 'spaceId', 'graph_space_id', 'includeOrg'];

/** The address with the map's scope written in it: one name for each setting, and the older names gone. */
export function withGraphScope(params: URLSearchParams, scope: GraphScope): URLSearchParams {
  const next = new URLSearchParams(params.toString());
  for (const name of OLD_SCOPE_NAMES) next.delete(name);
  next.set('graphMode', scope.mode);
  if (scope.mode === 'space' && scope.spaceId) {
    next.set('space_id', scope.spaceId);
    next.set('include_org', String(scope.includeOrg));
  } else {
    next.delete('space_id');
    next.delete('include_org');
  }
  return next;
}
