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

/** The parts of the map's scope an address sets (the names written now, else the older ones); the rest is left as is. */
export function scopeOfAddress(params: URLSearchParams): Partial<GraphScope> {
  const scope: Partial<GraphScope> = {};
  const mode = params.get('graphMode') ?? params.get('graph');
  const space = params.get('space_id') ?? params.get('space') ?? params.get('graph_space_id');
  const includeOrg = params.get('include_org') ?? params.get('includeOrg');
  // With no mode, a channel in the address means that channel's map.
  if (mode === 'org' || mode === 'space') scope.mode = mode;
  else if (space) scope.mode = 'space';
  if (space) scope.spaceId = space;
  if (includeOrg !== null) scope.includeOrg = !['0', 'false', 'no'].includes(includeOrg.toLowerCase());
  return scope;
}

/** The address without the open page, its view named: the same before and after a page was opened or closed. */
export function addressWithoutPage(params: URLSearchParams): string {
  const rest = new URLSearchParams(params.toString());
  rest.set('view', viewOfAddress(params));
  rest.delete('slug');
  rest.delete('id');
  rest.sort();
  return rest.toString();
}

/**
 * How many steps back the list stands that this page was opened from, with only pages opened out of each other between;
 * 0 when there is none, as after a link from elsewhere, or when the browser cannot say.
 */
export function stepsBackToList(params: URLSearchParams): number {
  const navigation = 'navigation' in window ? window.navigation : null;
  const here = navigation?.currentEntry?.index ?? -1;
  const entries = navigation?.entries() ?? [];
  for (let i = here - 1; i >= 0; i -= 1) {
    const url = entries[i]?.url ? new URL(entries[i]!.url!) : null;
    if (url?.pathname !== window.location.pathname || addressWithoutPage(url.searchParams) !== addressWithoutPage(params)) return 0;
    if (!url.searchParams.get('slug') && !url.searchParams.get('id')) return here - i;
  }
  return 0;
}

/** What a fetched map is for: the channel and company memory matter only for a channel's map. */
export const graphKeyOf = (scope: GraphScope) => (scope.mode === 'org' ? 'org' : `space|${scope.spaceId}|${scope.includeOrg}`);
