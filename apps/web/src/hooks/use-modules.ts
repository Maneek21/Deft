'use client';

import { useEffect, useMemo } from 'react';
import useSWR, { mutate as mutateSWR } from 'swr';
import useSWRInfinite, { unstable_serialize } from 'swr/infinite';
import { ModuleRelatedLatestResponseSchema } from '@deft/shared/modules';
import { api } from '@/lib/api';
import { onConnectionReturn } from '@/lib/connection-return';
import { getSocket } from '@/lib/socket';
import { DELETED_APPS_PATH, type DeletedApp } from '@/lib/deleted-apps';
import { createCoalescedRefetch, taskOnlyMoved, type TaskEventPayload } from '@/lib/task-event-refetch';
import { useAuth } from '@/lib/auth-context';
import {
  getActiveSessionCacheScope,
  isActiveSessionCacheKey,
  sessionSWRKey,
  sessionSWRPath,
} from '@/lib/session-cache';
import { moduleSessionRequestPath } from '@/lib/module-session-cache';
import { onSessionEnd } from '@/lib/session-local-data';
import { subscribeModulePageResume } from '@/lib/module-page-resume';
import {
  ModuleRequestError,
  normalizeBundledModulesResponse,
  normalizeIncomingLinksPage,
  normalizeInstalledModulesResponse,
  normalizeModuleInstallation,
  normalizeModuleActivityResponse,
  normalizeModuleMembersResponse,
  normalizeModuleRecordPage,
  normalizeModuleRecordResponse,
  normalizeResourceOptionsResponse,
  normalizeResourceRelationResponse,
  type BundledModule,
  type ModuleInstallation,
  type ModuleRecord,
  type ResourceProjection,
  type ResourceRelation,
} from '@/lib/modules';
import {
  normalizeModuleSavedViewsResponse,
  type ModuleQueryFilter,
  type ModuleQuerySort,
  type ModuleSavedView,
} from '@/lib/module-saved-views';

async function fetchModuleJson(path: string): Promise<unknown> {
  path = sessionSWRPath(path);
  const response = await api.get(path);
  if (!response.ok) {
    const body = await response.json().catch(() => ({})) as { error?: unknown; code?: unknown };
    throw new ModuleRequestError(
      typeof body.error === 'string' ? body.error : 'Unable to load app data.',
      typeof body.code === 'string' ? body.code : null,
      response.status,
    );
  }
  return response.json();
}

export function useInstalledModules(enabled = true) {
  const { sessionCacheScope } = useAuth();
  const swr = useSWR<unknown>(sessionSWRKey(sessionCacheScope, enabled ? '/api/modules' : null), fetchModuleJson, {
    revalidateOnFocus: false,
    revalidateOnReconnect: true,
  });
  const normalized = useMemo(() => {
    try {
      return { modules: normalizeInstalledModulesResponse(swr.data), error: null as Error | null };
    } catch (error) {
      return { modules: [], error: error instanceof Error ? error : new Error('This app’s file could not be read.') };
    }
  }, [swr.data]);
  return { ...swr, modules: normalized.modules, error: swr.error ?? normalized.error };
}

export function useBundledModules() {
  const { sessionCacheScope } = useAuth();
  const swr = useSWR<unknown>(sessionSWRKey(sessionCacheScope, '/api/modules/bundled'), fetchModuleJson, {
    revalidateOnFocus: false,
    revalidateOnReconnect: true,
  });
  const modules: BundledModule[] = useMemo(() => normalizeBundledModulesResponse(swr.data), [swr.data]);
  return { ...swr, modules };
}

/** A server without this list has nothing to bring back: that is not a failure. */
const fetchDeletedApps = (path: string) => fetchModuleJson(path).catch((error: unknown) => {
  if (error instanceof ModuleRequestError && error.status === 404) return null;
  throw error;
});

/** The apps that can still be brought back, newest first; only for owners and admins. */
export function useDeletedApps(enabled: boolean) {
  const { sessionCacheScope } = useAuth();
  const swr = useSWR<unknown>(sessionSWRKey(sessionCacheScope, enabled ? DELETED_APPS_PATH : null), fetchDeletedApps, {
    revalidateOnFocus: false,
    revalidateOnReconnect: true,
  });
  const rows = (swr.data as { deleted_apps?: DeletedApp[] } | null | undefined)?.deleted_apps;
  return { ...swr, deletedApps: enabled && Array.isArray(rows) ? rows : [] };
}

export function useModule(slug: string) {
  const { sessionCacheScope } = useAuth();
  const key = slug ? `/api/modules/${encodeURIComponent(slug)}` : null;
  const swr = useSWR<unknown>(sessionSWRKey(sessionCacheScope, key), fetchModuleJson, {
    revalidateOnFocus: false,
    revalidateOnReconnect: true,
  });
  const normalized = useMemo<{ module: ModuleInstallation | null; error: Error | null }>(() => {
    if (!swr.data) return { module: null, error: null };
    try {
      const body = swr.data && typeof swr.data === 'object' && !Array.isArray(swr.data)
        ? swr.data as Record<string, unknown>
        : {};
      return { module: normalizeModuleInstallation(body.module ?? swr.data), error: null };
    } catch (error) {
      return { module: null, error: error instanceof Error ? error : new Error('This app’s file could not be read.') };
    }
  }, [swr.data]);
  return { ...swr, module: normalized.module, error: swr.error ?? normalized.error };
}

export type ModuleRecordQueryOptions = {
  today?: string;
  search?: string;
  filters?: ModuleQueryFilter[];
  sort?: ModuleQuerySort;
};

const MODULE_QUERY_KEY_SEPARATOR = '::module-query::';

async function fetchModuleQuery(key: string): Promise<unknown> {
  key = sessionSWRPath(key);
  const separator = key.indexOf(MODULE_QUERY_KEY_SEPARATOR);
  if (separator < 0) throw new Error('Unable to load app records.');
  const path = key.slice(0, separator);
  const body = JSON.parse(decodeURIComponent(key.slice(separator + MODULE_QUERY_KEY_SEPARATOR.length))) as unknown;
  const response = await api.post(path, body);
  if (!response.ok) {
    const payload = await response.json().catch(() => ({})) as { error?: unknown };
    throw new Error(typeof payload.error === 'string' ? payload.error : 'Unable to search app records.');
  }
  return response.json();
}

export function useModuleRecords(
  slug: string,
  collectionKey: string,
  query?: ModuleRecordQueryOptions,
) {
  const { sessionCacheScope } = useAuth();
  const queryJson = query === undefined ? null : JSON.stringify({
    ...(query.search?.trim() ? { search: query.search.trim() } : {}),
    filters: query.filters ?? [],
    ...(query.today ? { today: query.today } : {}),
    ...(query.sort ? { sort: query.sort } : {}),
  });
  const getKey = (pageIndex: number, previous: unknown) => {
    if (!slug || !collectionKey) return null;
    const previousPage = pageIndex > 0 ? normalizeModuleRecordPage(previous) : null;
    if (pageIndex > 0 && !previousPage?.nextCursor) return null;
    if (queryJson !== null) {
      const input = {
        collection_key: collectionKey,
        ...JSON.parse(queryJson) as Record<string, unknown>,
        limit: 50,
        ...(previousPage?.nextCursor ? { cursor: previousPage.nextCursor } : {}),
      };
      const path = `/api/modules/${encodeURIComponent(slug)}/records/query`;
      return sessionSWRKey(sessionCacheScope, `${path}${MODULE_QUERY_KEY_SEPARATOR}${encodeURIComponent(JSON.stringify(input))}`);
    }
    if (pageIndex > 0) {
      return sessionSWRKey(sessionCacheScope, `/api/modules/${encodeURIComponent(slug)}/records?collection_key=${encodeURIComponent(collectionKey)}&limit=50&cursor=${encodeURIComponent(previousPage!.nextCursor!)}`);
    }
    return sessionSWRKey(sessionCacheScope, `/api/modules/${encodeURIComponent(slug)}/records?collection_key=${encodeURIComponent(collectionKey)}&limit=50`);
  };
  const swr = useSWRInfinite<unknown>(getKey, queryJson === null ? fetchModuleJson : fetchModuleQuery, {
    revalidateOnFocus: false,
    revalidateOnReconnect: false,
    revalidateOnMount: true,
    revalidateFirstPage: false,
  });
  useEffect(
    () => subscribeModulePageResume(sessionCacheScope, () => swr.mutate(), window, document),
    [sessionCacheScope, swr.mutate],
  );
  const listKey = unstable_serialize(getKey);
  useEffect(
    () => registerModuleInfiniteCacheRevalidator(sessionCacheScope, slug, () => swr.mutate(), { listKey }),
    [sessionCacheScope, slug, swr.mutate, listKey],
  );
  const pages = useMemo(() => (swr.data ?? []).map(normalizeModuleRecordPage), [swr.data]);
  const records = useMemo<ModuleRecord[]>(() => {
    const seen = new Set<string>();
    return pages.flatMap((page) => page.records).filter((record) => {
      if (seen.has(record.id)) return false;
      seen.add(record.id);
      return true;
    });
  }, [pages]);
  const nextCursor = pages.at(-1)?.nextCursor ?? null;
  return {
    ...swr,
    records,
    nextCursor,
    loadMore: () => swr.setSize((size) => size + 1),
    isLoadingMore: swr.isValidating && (swr.data?.length ?? 0) < swr.size,
  };
}

export function useModuleSavedViews(slug: string, collectionKey: string, enabled = true) {
  const { sessionCacheScope } = useAuth();
  const key = slug && collectionKey && enabled
    ? `/api/modules/${encodeURIComponent(slug)}/saved-views?collection_key=${encodeURIComponent(collectionKey)}`
    : null;
  const swr = useSWR<unknown>(sessionSWRKey(sessionCacheScope, key), fetchModuleJson, {
    revalidateOnFocus: false,
    revalidateOnReconnect: true,
  });
  const views = useMemo<ModuleSavedView[]>(
    () => normalizeModuleSavedViewsResponse(swr.data),
    [swr.data],
  );
  return { ...swr, views };
}

export function useIncomingModuleRecords(slug: string, recordId: string, collectionKey: string, fieldKey: string, dateField?: string) {
  const { sessionCacheScope } = useAuth();
  const swr = useSWRInfinite<unknown>((pageIndex, previous) => {
    if (!slug || !recordId) return null;
    const cursor = pageIndex > 0 ? normalizeModuleRecordPage(previous).nextCursor : null;
    if (pageIndex > 0 && !cursor) return null;
    const query = new URLSearchParams({ collection_key: collectionKey, field_key: fieldKey, limit: '10' });
    if (dateField) query.set('date_field', dateField);
    if (cursor) query.set('cursor', cursor);
    return sessionSWRKey(sessionCacheScope, `/api/modules/${encodeURIComponent(slug)}/records/${encodeURIComponent(recordId)}/incoming-relations?${query}`);
  }, fetchModuleJson, { revalidateOnFocus: false, revalidateOnReconnect: true });
  useEffect(
    () => registerModuleInfiniteCacheRevalidator(sessionCacheScope, slug, () => swr.mutate()),
    [sessionCacheScope, slug, swr.mutate],
  );
  const pages = (swr.data ?? []).map(normalizeModuleRecordPage);
  const records = [...new Map(pages.flatMap((page) => page.records).map((record) => [record.id, record])).values()];
  return {
    ...swr,
    records,
    nextCursor: pages.at(-1)?.nextCursor ?? null,
    loadMore: () => swr.setSize((size) => size + 1),
    isLoadingMore: swr.isValidating && (swr.data?.length ?? 0) < swr.size,
  };
}

/**
 * What links to this record from other apps, a page at a time. A change in any app reads it again: the sidebar's
 * useModuleRealtime refreshes every registered list.
 */
export function useIncomingModuleLinks(slug: string, recordId: string) {
  const { sessionCacheScope } = useAuth();
  const swr = useSWRInfinite<unknown>((pageIndex, previous) => {
    if (!slug || !recordId) return null;
    const cursor = pageIndex > 0 ? normalizeIncomingLinksPage(previous).nextCursor : null;
    if (pageIndex > 0 && !cursor) return null;
    return sessionSWRKey(sessionCacheScope, `/api/modules/${encodeURIComponent(slug)}/records/${encodeURIComponent(recordId)}/incoming-links${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`);
  }, fetchModuleJson, { revalidateOnFocus: false, revalidateOnReconnect: true });
  useEffect(
    () => registerModuleInfiniteCacheRevalidator(sessionCacheScope, slug, () => swr.mutate()),
    [sessionCacheScope, slug, swr.mutate],
  );
  const pages = (swr.data ?? []).map(normalizeIncomingLinksPage);
  return {
    ...swr,
    links: [...new Map(pages.flatMap((page) => page.links).map((link) => [link.id, link])).values()],
    nextCursor: pages.at(-1)?.nextCursor ?? null,
    loadMore: () => swr.setSize((size) => size + 1),
    isLoadingMore: swr.isValidating && (swr.data?.length ?? 0) < swr.size,
  };
}

export function useModuleRecord(slug: string, collectionKey: string, recordId: string) {
  const { sessionCacheScope } = useAuth();
  const key = slug && collectionKey && recordId
    ? `/api/modules/${encodeURIComponent(slug)}/records/${encodeURIComponent(recordId)}?collection_key=${encodeURIComponent(collectionKey)}`
    : null;
  const swr = useSWR<unknown>(sessionSWRKey(sessionCacheScope, key), fetchModuleJson, {
    revalidateOnFocus: false,
    revalidateOnReconnect: true,
  });
  const record = useMemo(() => normalizeModuleRecordResponse(swr.data), [swr.data]);
  return { ...swr, record };
}

export function useResourceRelation(
  slug: string,
  recordId: string,
  fieldKey: string,
  enabled = true,
) {
  const { sessionCacheScope } = useAuth();
  const key = slug && recordId && fieldKey && enabled
    ? `/api/modules/${encodeURIComponent(slug)}/records/${encodeURIComponent(recordId)}/resource-relations/${encodeURIComponent(fieldKey)}`
    : null;
  const swr = useSWR<unknown>(sessionSWRKey(sessionCacheScope, key), fetchModuleJson, {
    revalidateOnFocus: false,
    revalidateOnReconnect: true,
  });
  const relation = useMemo<ResourceRelation>(
    () => normalizeResourceRelationResponse(swr.data),
    [swr.data],
  );
  return { ...swr, relation };
}

export function useResourceRelationOptions(
  slug: string,
  recordId: string,
  fieldKey: string,
  query: string,
  /** The first 25, or up to 100 of the same search. */
  limit: 25 | 100,
  enabled = true,
) {
  const { sessionCacheScope } = useAuth();
  const suffix = `?${new URLSearchParams({ ...(query.trim() ? { q: query.trim() } : {}), limit: String(limit) })}`;
  const key = slug && recordId && fieldKey && enabled
    ? `/api/modules/${encodeURIComponent(slug)}/records/${encodeURIComponent(recordId)}/resource-relations/${encodeURIComponent(fieldKey)}/options${suffix}`
    : null;
  const swr = useSWR<unknown>(sessionSWRKey(sessionCacheScope, key), fetchModuleJson, {
    revalidateOnFocus: false,
    revalidateOnReconnect: true,
    // The first ones stay on the page while the rest are fetched; another search starts empty.
    keepPreviousData: limit > 25,
  });
  const options = useMemo<ResourceProjection[]>(
    () => normalizeResourceOptionsResponse(swr.data),
    [swr.data],
  );
  return { ...swr, options, hasMore: (swr.data as { has_more?: unknown } | undefined)?.has_more === true };
}

export function useModuleRecordActivity(recordId: string, enabled = true) {
  const { sessionCacheScope } = useAuth();
  const key = recordId && enabled
    ? `/api/audit?entity_type=module_record&entity_id=${encodeURIComponent(recordId)}&limit=30`
    : null;
  const swr = useSWR<unknown>(sessionSWRKey(sessionCacheScope, key), fetchModuleJson, {
    revalidateOnFocus: true,
    revalidateOnReconnect: true,
  });
  const activity = useMemo(() => normalizeModuleActivityResponse(swr.data), [swr.data]);
  return { ...swr, activity };
}

export function useModuleMembers(enabled = true) {
  const { sessionCacheScope } = useAuth();
  const swr = useSWR<unknown>(sessionSWRKey(sessionCacheScope, enabled ? '/api/members' : null), fetchModuleJson, {
    revalidateOnFocus: false,
    revalidateOnReconnect: true,
  });
  const members = useMemo(() => normalizeModuleMembersResponse(swr.data), [swr.data]);
  return { ...swr, members };
}

export function moduleRelatedLatestCacheKey(
  sessionCacheScope: string | null,
  slug: string,
  recordId: string,
): string | null {
  const path = slug && recordId
    ? `/api/modules/${encodeURIComponent(slug)}/records/${encodeURIComponent(recordId)}/latest-related`
    : null;
  return sessionSWRKey(sessionCacheScope, path);
}

export function useModuleRelatedLatest(slug: string, recordId: string) {
  const { sessionCacheScope } = useAuth();
  return useSWR(moduleRelatedLatestCacheKey(sessionCacheScope, slug, recordId), async (key) => {
    const response = await api.get(sessionSWRPath(key));
    if (!response.ok) throw new Error('Unable to load related summaries.');
    return ModuleRelatedLatestResponseSchema.parse(await response.json());
  }, { refreshInterval: 30000, revalidateOnFocus: true, revalidateOnReconnect: true });
}

export function isModuleCacheKey(key: unknown, slug?: string): boolean {
  if (!isActiveSessionCacheKey(key) || typeof key !== 'string') return false;
  const normalizedKey = moduleSessionRequestPath(key);
  if (!slug && normalizedKey === DELETED_APPS_PATH) return true;
  if (!normalizedKey.startsWith('/api/modules')) return false;
  if (!slug) return true;
  return normalizedKey === '/api/modules'
    || normalizedKey === '/api/modules/bundled'
    || normalizedKey.startsWith(`/api/modules/${encodeURIComponent(slug)}`);
}

export function isModuleTaskCacheKey(key: unknown, slug?: string): boolean {
  return isModuleCacheKey(key, slug) && typeof key === 'string'
    && /\/(?:task-queue|records\/next-tasks)(?:\?|$)|\/records\/[^/?]+\/tasks(?:\?|$)/u.test(moduleSessionRequestPath(key));
}

type ModuleInfiniteCacheRevalidator = Readonly<{
  sessionCacheScope: string;
  slug: string;
  taskCache: boolean;
  /** The cache key of a list of records that is on the page. */
  listKey?: string;
  revalidate: () => Promise<unknown>;
}>;

const moduleInfiniteCacheRevalidators = new Set<ModuleInfiniteCacheRevalidator>();
/** Lists of records that were on the page and are still in the cache, by their key. */
const closedModuleLists = new Map<string, ModuleInfiniteCacheRevalidator>();
onSessionEnd(() => closedModuleLists.clear());

export function registerModuleInfiniteCacheRevalidator(
  sessionCacheScope: string | null,
  slug: string,
  revalidate: () => Promise<unknown>,
  options: { taskCache?: boolean; listKey?: string } = {},
): () => void {
  if (!sessionCacheScope || !slug) return () => undefined;
  const entry = { sessionCacheScope, slug, taskCache: options.taskCache === true, listKey: options.listKey, revalidate };
  moduleInfiniteCacheRevalidators.add(entry);
  if (entry.listKey) closedModuleLists.delete(entry.listKey);
  return () => {
    moduleInfiniteCacheRevalidators.delete(entry);
    // Not one that closes with its session, nor one that is still on the page somewhere else.
    if (!entry.listKey || getActiveSessionCacheScope() !== sessionCacheScope) return;
    if ([...moduleInfiniteCacheRevalidators].some((other) => other.listKey === entry.listKey)) return;
    closedModuleLists.set(entry.listKey, entry);
  };
}

function refreshModuleInfiniteCaches(slug?: string, taskCachesOnly = false): Promise<unknown[]> {
  const sessionCacheScope = getActiveSessionCacheScope();
  if (!sessionCacheScope) return Promise.resolve([]);
  return Promise.all([...moduleInfiniteCacheRevalidators]
    .filter((entry) => entry.sessionCacheScope === sessionCacheScope
      && (!slug || entry.slug === slug)
      && (!taskCachesOnly || entry.taskCache))
    .map((entry) => entry.revalidate()));
}

export function invalidateModuleTaskRealtimeCaches(
  sessionCacheScope: string,
  slug?: string,
): Promise<unknown> {
  if (getActiveSessionCacheScope() !== sessionCacheScope) return Promise.resolve();
  return Promise.all([
    mutateSWR((key) => isModuleTaskCacheKey(key, slug)),
    refreshModuleInfiniteCaches(slug, true),
  ]);
}

export function invalidateModuleRealtimeCaches(
  sessionCacheScope: string,
  slug: string | undefined,
  event?: { slug?: string; module_slug?: string },
): Promise<unknown> {
  if (getActiveSessionCacheScope() !== sessionCacheScope) return Promise.resolve();
  const eventSlug = event?.slug ?? event?.module_slug;
  if (slug && eventSlug && eventSlug !== slug) return Promise.resolve();
  return refreshModuleCaches(slug);
}

/** Each connection's one read after it was lost, however many parts of the page listen: the sidebar and the page do. */
const returnReads = new Map<object, { parts: number; stop: () => void }>();
function readModulesOnReturn(socket: Parameters<typeof onConnectionReturn>[0]): () => void {
  const held = returnReads.get(socket) ?? { parts: 0, stop: onConnectionReturn(socket, () => { void refreshModuleCaches(); }) };
  held.parts += 1;
  returnReads.set(socket, held);
  return () => {
    held.parts -= 1;
    if (held.parts > 0) return;
    held.stop();
    returnReads.delete(socket);
  };
}

export function useModuleRealtime(slug?: string) {
  const { sessionCacheScope } = useAuth();
  useEffect(() => {
    if (!sessionCacheScope || getActiveSessionCacheScope() !== sessionCacheScope) return;
    const token = window.localStorage.getItem('deft-access-token');
    if (!token) return;
    const socket = getSocket(token);
    const invalidate = (event?: { slug?: string; module_slug?: string }) => {
      void invalidateModuleRealtimeCaches(sessionCacheScope, slug, event);
    };
    const events = [
      'module:changed',
      'module:record:changed',
      'module:installed',
      'module:updated',
      'module:disabled',
      'module:record_created',
      'module:record_updated',
      'module:record_deleted',
    ] as const;
    // Task events carry ids only; revalidate the task caches once per burst.
    const taskRefetch = createCoalescedRefetch(() => {
      void invalidateModuleTaskRealtimeCaches(sessionCacheScope, slug);
    });
    const invalidateTasks = (payload?: TaskEventPayload) => { if (!taskOnlyMoved(payload)) taskRefetch.schedule(); };
    const taskEvents = ['task:created', 'task:updated', 'task:bulk_updated', 'task:deleted'] as const;
    taskEvents.forEach((event) => socket.on(event, invalidateTasks));
    events.forEach((event) => socket.on(event, invalidate));
    const stopReturn = readModulesOnReturn(socket);
    return () => {
      stopReturn();
      taskRefetch.cancel();
      events.forEach((event) => socket.off(event, invalidate));
      taskEvents.forEach((event) => socket.off(event, invalidateTasks));
    };
  }, [sessionCacheScope, slug]);
}

/** One page of a list of records. */
function isModuleListPageKey(key: unknown, slug?: string): boolean {
  if (!isModuleCacheKey(key)) return false;
  const list = /^\/api\/modules\/([^/?]+)\/records(?:\?|\/query(?:::|$))/u.exec(moduleSessionRequestPath(key as string));
  return Boolean(list) && (!slug || list![1] === encodeURIComponent(slug));
}

/**
 * A list that is not on the page has nobody to read it again, and opened later it would first show, and could keep,
 * what it had. So it is forgotten, and so are the pages, which the open lists read again anyway. `revalidate` also
 * ends what was asked for a moment ago: a list opened again at once must not wait for that.
 */
function forgetClosedModuleLists(slug?: string): void {
  for (const [key, entry] of closedModuleLists) {
    if (slug && entry.slug !== slug) continue;
    closedModuleLists.delete(key);
    void mutateSWR(key, undefined, { revalidate: true });
  }
  void mutateSWR((key) => isModuleListPageKey(key, slug), undefined, { revalidate: true });
}

export function refreshModuleCaches(slug?: string) {
  forgetClosedModuleLists(slug);
  return Promise.all([
    mutateSWR((key) => isModuleCacheKey(key, slug)),
    refreshModuleInfiniteCaches(slug),
  ]);
}
