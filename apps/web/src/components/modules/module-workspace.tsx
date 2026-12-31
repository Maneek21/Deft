'use client';

import { useDeferredValue, useEffect, useState } from 'react';
import Link from 'next/link';
import { useParams, useRouter, useSearchParams } from 'next/navigation';
import {
  Loader2,
  Plus,
  Settings2,
  TableProperties,
} from 'lucide-react';
import { EmptyState } from '@/components/empty-state';
import { TaskExportButton } from '@/components/task-export-button';
import { ModuleCollectionNav } from '@/components/modules/module-collection-nav';
import { ModuleRecordExplorer } from '@/components/modules/module-record-explorer';
import { ModuleRecordSummary } from '@/components/modules/module-record-summary';
import { ModuleSelectionCreate } from '@/components/modules/module-selection-create';
import { hasModuleCsvImport, ModuleImportDialog } from '@/components/modules/module-import-dialog';
import { ModuleDuplicateReview } from '@/components/modules/module-duplicate-review';
import { ModuleArchiveDialog } from '@/components/modules/module-archive-dialog';
import { ModuleRecordFormDialog } from '@/components/modules/module-record-form';
import { ModuleSavedViews } from '@/components/modules/module-saved-views';
import { ModuleFollowUpQueue } from '@/components/modules/module-followup-queue';
import { moduleBoardMovePayload, type ModuleBoardMove } from '@/lib/module-board';
import { ModulePageHold, useHeldModulePage } from '@/components/modules/module-page-hold';
import {
  ModuleErrorState,
  ModuleIcon,
  ModuleLoadingState,
  ModuleGoneState,
  ModuleOffState,
} from '@/components/modules/module-primitives';
import { api } from '@/lib/api';
import { getAppNavigationItems, getAppNavigationModuleOwner } from '@/lib/app-navigation';
import { APPS_ENABLED } from '@/lib/feature-flags';
import { moduleTaskCalendarDay } from '@/lib/module-task-links';
import {
  moduleCollectionListHref,
  moduleRecordHrefWithListContext,
  parseModuleListContext,
  type ModuleListContext,
} from '@/lib/module-list-context';
import { useAuth } from '@/lib/auth-context';
import {
  getDefaultModuleCollection,
  isModuleGoneError,
  isModuleOffError,
  modulePageTrouble,
  moduleRequestError,
  moduleCollectionHref,
  resolveModuleView,
} from '@/lib/modules';
import {
  moduleFieldFilterToQuery,
  moduleQueryFilterToFieldFilter,
  moduleSavedViewSortToRecordSort,
  moduleSavedViewToView,
  moduleViewOwnSort,
  usableModuleSort,
  type ModuleSavedView,
} from '@/lib/module-saved-views';
import {
  refreshModuleCaches,
  useModule,
  useModuleRealtime,
  useModuleRecords,
  useModuleSavedViews,
} from '@/hooks/use-modules';
import { useAppNavigation } from '@/hooks/use-apps';
import { moduleListControlsHref, moduleSearchHref, moduleSearchValue, reconcileModuleSearch, type ModuleSearchBuffer } from '@/lib/module-search-buffer';
import { MODULE_SETTINGS_HREF } from '@/lib/module-navigation';

const CELLS_PASTE_NOTICE = "Cells can't be pasted here. Save them as a CSV file and use Import CSV under Tools & saved views.";

function isEditableTarget(node: EventTarget | null): boolean {
  if (!(node instanceof Element)) return false;
  const element = node instanceof HTMLElement ? node : node.parentElement;
  if (!element) return false;
  if (element.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"])')) return true;
  return element.isContentEditable;
}

function looksLikeSpreadsheetCells(text: string): boolean {
  if (!text.trim()) return false;
  const trimmed = text.replace(/\r?\n$/, '');
  return trimmed.includes('\t') || /[\r\n]/.test(trimmed);
}

export function ModuleWorkspace() {
  const params = useParams<{ slug: string; collectionKey?: string }>();
  const router = useRouter();
  const searchParams = useSearchParams();
  const showFollowUps = searchParams.get('workspace') === 'follow-ups';
  const { user, sessionCacheScope } = useAuth();
  const slug = params?.slug ?? '';
  const appNavigationState = useAppNavigation(Boolean(user && user.role !== 'guest'));
  const appNavigationGroups = APPS_ENABLED ? getAppNavigationItems(appNavigationState.navigation) : [];
  const appOwner = getAppNavigationModuleOwner(slug, appNavigationGroups);
  const hasAuthoritativeAppNavigation = APPS_ENABLED
    && !appNavigationState.isLoading
    && !appNavigationState.error
    && Boolean(appOwner);
  const moduleState = useModule(slug);
  const { kept, value: pageHold } = useHeldModulePage(
    !moduleState.error && moduleState.module?.enabled ? moduleState.module : null,
    modulePageTrouble(moduleState.error, moduleState.module?.enabled === false),
  );
  const installedModule = kept ?? moduleState.module;
  const compatibilityCollection = searchParams.get('collection');
  const requestedCollection = params?.collectionKey ?? compatibilityCollection;
  const matchedCollection = installedModule
    ? installedModule.manifest.collections.find((candidate) => candidate.key === requestedCollection)
    : null;
  const collection = installedModule
    ? matchedCollection ?? getDefaultModuleCollection(installedModule.manifest)
    : null;
  const requestedView = searchParams.get('view');
  const manifestView = installedModule && collection
    ? resolveModuleView(installedModule.manifest, collection, requestedView)
    : null;
  const resolvedViewKey = manifestView?.key ?? null;
  const requestedSavedViewId = searchParams.get('saved');
  const savedViewsState = useModuleSavedViews(
    slug,
    collection?.key ?? '',
    Boolean(installedModule?.enabled && collection && user?.role !== 'guest'),
  );
  const activeSavedView = savedViewsState.views.find((candidate) => candidate.id === requestedSavedViewId) ?? null;
  const view = activeSavedView ? moduleSavedViewToView(activeSavedView) : manifestView;
  const parsedListContext = parseModuleListContext(searchParams);
  const useSavedViewDefaults = Boolean(activeSavedView && !parsedListContext.filtersExplicit);
  const searchIdentity = `${sessionCacheScope ?? ''}:${slug}:${collection?.key ?? ''}`;
  const urlSearch = parsedListContext.search;
  const renderedQuery = searchParams.toString();
  const [searchBuffer, setSearchBuffer] = useState<ModuleSearchBuffer>(() => ({ identity: searchIdentity, value: urlSearch }));
  const search = moduleSearchValue(searchBuffer, searchIdentity, urlSearch);
  useEffect(() => {
    setSearchBuffer((buffer) => reconcileModuleSearch(
      buffer, searchIdentity, urlSearch, renderedQuery, new URLSearchParams(window.location.search).toString(),
    ));
  }, [searchIdentity, urlSearch, renderedQuery]);
  const changeSearch = (value: string) => {
    const bounded = value.slice(0, 500);
    setSearchBuffer({ identity: searchIdentity, value: bounded });
    // Next integrates native same-page history updates with useSearchParams.
    // Typing must not wait for an asynchronous router transition to echo q.
    window.history.replaceState(null, '', moduleSearchHref(window.location.href, bounded));
  };
  const filters = useSavedViewDefaults ? activeSavedView!.config.filters : parsedListContext.filters;
  const sort = usableModuleSort(collection, useSavedViewDefaults ? activeSavedView!.config.sort : parsedListContext.sort);
  const [today, setToday] = useState(moduleTaskCalendarDay);
  useEffect(() => {
    const update = () => setToday(moduleTaskCalendarDay());
    const timer = window.setInterval(update, 30000);
    window.addEventListener('focus', update);
    return () => { window.clearInterval(timer); window.removeEventListener('focus', update); };
  }, []);
  const deferredSearch = useDeferredValue(search);
  const fieldFilter = collection ? moduleQueryFilterToFieldFilter(collection, filters) : null;
  const recordSort = moduleSavedViewSortToRecordSort(sort);
  /** What the rows on screen answer; the export asks the same, not a search that is typed but not shown yet. */
  // `sort` is only what the person or the saved view chose: the order a timeline has by itself is nothing to clear.
  const shownSort = sort ?? moduleViewOwnSort(collection, view);
  const shownQuery = { search: deferredSearch.trim(), filters, today, ...(shownSort ? { sort: shownSort } : {}) };
  const recordsState = useModuleRecords(
    slug,
    installedModule?.enabled && !showFollowUps ? collection?.key ?? '' : '',
    shownQuery,
  );
  const [creating, setCreating] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  useModuleRealtime(slug);

  const canManage = user?.role === 'owner' || user?.role === 'admin';
  const canWrite = Boolean(installedModule?.enabled && user && user.role !== 'guest');
  const canImportCsv = Boolean(canWrite && !showFollowUps && collection && view && hasModuleCsvImport(collection));
  const hasActiveQuery = Boolean(search.trim() || filters.length > 0 || sort || activeSavedView);

  useEffect(() => {
    if (!canImportCsv) return;
    const onPaste = (event: ClipboardEvent) => {
      if (creating) return;
      if (isEditableTarget(event.target) || isEditableTarget(document.activeElement)) return;
      if (document.querySelector('[role="dialog"], [role="alertdialog"], [aria-modal="true"], dialog[open]')) return;
      const plain = event.clipboardData?.getData('text/plain') ?? '';
      if (!looksLikeSpreadsheetCells(plain)) return;
      setActionError(null);
      setNotice(CELLS_PASTE_NOTICE);
    };
    window.addEventListener('paste', onPaste);
    return () => {
      window.removeEventListener('paste', onPaste);
      // It speaks of a button that may be gone.
      setNotice((shown) => (shown === CELLS_PASTE_NOTICE ? null : shown));
    };
  }, [canImportCsv, creating]);

  useEffect(() => {
    if (showFollowUps || !installedModule || !collection || !resolvedViewKey) return;
    const invalidCollection = Boolean(params?.collectionKey && !matchedCollection);
    const invalidView = Boolean(!requestedSavedViewId && requestedView && requestedView !== resolvedViewKey);
    const compatibilityUrl = !params?.collectionKey;
    const conflictingView = Boolean(requestedSavedViewId && requestedView);
    if (!invalidCollection && !invalidView && !compatibilityUrl && !conflictingView) return;
    router.replace(
      moduleCollectionListHref(installedModule.slug, collection.key, {
        viewKey: requestedSavedViewId ? null : resolvedViewKey,
        savedViewId: requestedSavedViewId,
        search,
        filters,
        sort,
        filtersExplicit: Boolean(requestedSavedViewId) || filters.length > 0,
      }),
      { scroll: false },
    );
  }, [collection, filters, installedModule, matchedCollection, params?.collectionKey, requestedSavedViewId, requestedView, resolvedViewKey, router, search, showFollowUps, sort]);

  useEffect(() => {
    if (
      !requestedSavedViewId
      || savedViewsState.data === undefined
      || activeSavedView
      || !installedModule
      || !collection
      || !resolvedViewKey
    ) return;
    router.replace(moduleCollectionHref(installedModule.slug, collection.key, resolvedViewKey), { scroll: false });
  }, [activeSavedView, collection, installedModule, requestedSavedViewId, resolvedViewKey, router, savedViewsState.data]);

  const handleCreate = async (data: Record<string, unknown>, idempotencyKey: string, _unsetFields: string[], relations: Record<string, string[]>) => {
    if (!installedModule?.manifestDigest || !collection) throw new Error('This app’s current version is unavailable. Reload the page and try again.');
    const response = await api.post(`/api/modules/${encodeURIComponent(installedModule.slug)}/records`, {
      collection_key: collection.key,
      data,
      relations,
      expected_manifest_digest: installedModule.manifestDigest,
      idempotency_key: idempotencyKey,
    });
    if (!response.ok) throw await moduleRequestError(response, `Unable to create ${collection.singularName.toLowerCase()}.`, { collection, data });
    await recordsState.mutate();
    await refreshModuleCaches(installedModule.slug);
    setNotice(`${collection.singularName} created.`);
  };

  const handleBoardMove: ModuleBoardMove = async (record, field, value, manifestDigest, idempotencyKey) => {
    const change = moduleBoardMovePayload(record, field, value, manifestDigest, idempotencyKey);
    const response = await api.patch(`/api/modules/${encodeURIComponent(slug)}/records/${encodeURIComponent(record.id)}`, change);
    if (!response.ok) {
      if (response.status === 409) {
        setActionError('This record or its app changed. Reopen the record to review its latest values.');
        await recordsState.mutate().catch(() => undefined);
        await refreshModuleCaches(slug).catch(() => undefined);
        throw new Error('This record or its app changed. Close this dialog and reopen it to use the latest values.');
      }
      throw await moduleRequestError(response, 'Unable to change this record.', collection ? { collection, data: { ...record.data, ...change.patch } } : undefined);
    }
    await recordsState.mutate();
    await refreshModuleCaches(slug);
    setActionError(null);
  };

  const listContext: ModuleListContext = {
    viewKey: activeSavedView ? null : resolvedViewKey,
    savedViewId: activeSavedView?.id ?? null,
    search,
    filters,
    sort,
    filtersExplicit: Boolean(activeSavedView) || filters.length > 0,
  };
  const quickFilterOptions = view
    ? [{ key: 'all', name: 'All records', filters: [] }, ...(view.quickFilters ?? manifestView?.quickFilters ?? [])]
    : [];

  const replaceListContext = (next: Partial<Pick<ModuleListContext, 'search' | 'filters' | 'sort'>>) => {
    if (!installedModule || !collection) return;
    if (next.search !== undefined) setSearchBuffer({ identity: searchIdentity, value: next.search });
    // Merge each event against the current URL, not an earlier React render.
    window.history.replaceState(null, '', moduleListControlsHref(window.location.href, next));
  };

  const chooseCollection = (collectionKey: string) => {
    const nextCollection = installedModule?.manifest.collections.find((candidate) => candidate.key === collectionKey);
    if (!installedModule || !nextCollection) return;
    const nextView = resolveModuleView(installedModule.manifest, nextCollection);
    router.push(moduleCollectionHref(installedModule.slug, nextCollection.key, nextView.key), { scroll: false });
  };

  const chooseView = (viewKey: string) => {
    if (!installedModule || !collection) return;
    router.push(moduleCollectionListHref(installedModule.slug, collection.key, {
      viewKey,
      savedViewId: null,
      search,
      filters: [],
      sort: undefined,
      filtersExplicit: false,
    }), { scroll: false });
  };

  const chooseSavedView = (savedView: ModuleSavedView | null) => {
    if (!installedModule || !collection || !manifestView) return;
    if (!savedView) {
      router.replace(moduleCollectionListHref(installedModule.slug, collection.key, {
        viewKey: manifestView.key,
        savedViewId: null,
        search,
        filters: [],
        sort: undefined,
        filtersExplicit: false,
      }), { scroll: false });
      return;
    }
    router.replace(moduleCollectionListHref(installedModule.slug, collection.key, {
      viewKey: null,
      savedViewId: savedView.id,
      search,
      filters: savedView.config.filters,
      sort: savedView.config.sort,
      filtersExplicit: true,
    }), { scroll: false });
  };

  if (!kept && user?.role !== 'guest' && isModuleOffError(moduleState.error)) return <ModuleOffState canManage={canManage} />;
  if (!kept && user?.role !== 'guest' && isModuleGoneError(moduleState.error)) return <ModuleGoneState />;
  if (moduleState.isLoading) return <ModuleLoadingState label="Loading app…" />;
  if ((moduleState.error && !kept) || !installedModule) {
    return (
      <ModuleErrorState
        isGuest={user?.role === 'guest'}
        message={moduleState.error instanceof Error ? moduleState.error.message : 'This app was not found.'}
        onRetry={() => void moduleState.mutate()}
      />
    );
  }

  const appName = appOwner?.name ?? installedModule.manifest.name;
  const pageTitle = showFollowUps ? 'Linked tasks' : collection?.name ?? installedModule.manifest.name;

  return (
    <ModulePageHold.Provider value={pageHold}>
    <div className="flex h-full min-h-0 flex-1 flex-col overflow-hidden">
      <header
        className="flex flex-shrink-0 flex-wrap items-start gap-x-3 gap-y-2 px-4 py-3 md:items-center md:px-6 md:py-4"
        style={{ borderBottom: '1px solid var(--ghost-border)' }}
      >
        <span
          className="flex h-10 w-10 flex-shrink-0 items-center justify-center rounded-xl"
          style={{ color: 'var(--primary)', background: 'var(--bg-active)' }}
        >
          <ModuleIcon token={installedModule.manifest.icon} size={20} />
        </span>
        <div className="min-w-0 flex-1 basis-40">
          {/* Which app this list belongs to, when the title does not say it. */}
          {appName !== pageTitle && <p className="text-[0.6875rem] font-medium [overflow-wrap:anywhere]" style={{ color: 'var(--on-surface-variant)' }}>{appName}</p>}
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="deft-page-title min-w-0 [overflow-wrap:anywhere]" style={{ color: 'var(--on-surface)' }}>
              {pageTitle}
            </h1>
          </div>
          <p className="mt-0.5 hidden sm:block line-clamp-1 max-w-2xl text-[0.6875rem] md:text-[0.75rem]" style={{ color: 'var(--on-surface-variant)' }}>
            {installedModule.manifest.description ?? 'Records, fields and views for your workspace.'}
          </p>
        </div>
        <div className="ml-auto flex max-w-full flex-wrap items-center gap-2">
          {!hasAuthoritativeAppNavigation && <Link href={`/modules/${encodeURIComponent(slug)}?workspace=follow-ups`} aria-current={showFollowUps ? 'page' : undefined} className="deft-btn deft-btn-ghost aria-[current=page]:bg-[var(--bg-active)] text-[var(--primary)]">Linked tasks</Link>}
          {canManage && (
            <Link
              href={MODULE_SETTINGS_HREF}
              className="deft-btn deft-btn-secondary hidden sm:inline-flex"
              aria-label="Manage this app in Settings"
            >
              <Settings2 size={14} /> <span className="hidden sm:inline">Manage</span>
            </Link>
          )}
          {canWrite && collection && !showFollowUps && (
            <button
              type="button"
              onClick={() => { setActionError(null); setNotice(null); setCreating(true); }}
              className="deft-btn deft-btn-primary"
            >
              <Plus size={14} /> <span>New {collection.singularName.toLowerCase()}</span>
            </button>
          )}
        </div>
      </header>

      {!hasAuthoritativeAppNavigation && <ModuleCollectionNav
        moduleName={installedModule.manifest.name}
        collections={installedModule.manifest.collections}
        activeKey={showFollowUps ? null : collection?.key ?? null}
        onSelect={chooseCollection}
      />}

      <main className="relative min-h-0 min-w-0 flex-1 overflow-y-auto px-4 pb-[max(1.5rem,env(safe-area-inset-bottom))] pt-4 md:px-6 md:pt-5">
          {(actionError || notice) && (
            <div
              role={actionError ? 'alert' : 'status'}
              className="mb-4 rounded-lg px-3 py-2 text-[0.8125rem]"
              style={actionError ? { color: 'var(--error)', background: 'var(--danger-subtle)' }
                // Nothing was done, so it isn't said in green.
                : notice === CELLS_PASTE_NOTICE ? { color: 'var(--on-surface)', background: 'var(--surface-container-high)' }
                  : { color: 'var(--status-green)', background: 'var(--status-done-bg)' }}
            >
              {actionError ?? notice}
            </div>
          )}

          {!installedModule.enabled ? (
            <ModuleOffState canManage={canManage} />
          ) : showFollowUps ? <ModuleFollowUpQueue key={slug} slug={slug} /> : !collection || !view ? (
            <EmptyState
              icon={<TableProperties size={20} style={{ color: 'var(--outline)' }} />}
              title="No record types"
              description="This app’s file doesn’t declare a record type yet."
            />
          ) : (
            <div className="space-y-3">
              <details>
                <summary className="deft-slim inline-flex min-h-9 cursor-pointer items-center rounded-full border border-[var(--ghost-border)] px-3 text-xs font-medium transition-colors hover:bg-[var(--surface-container-high)]" style={{ color: 'var(--on-surface-variant)', background: 'var(--surface-container-low)' }}>
                  Tools & saved views{activeSavedView ? ` · ${activeSavedView.name}` : ''}
                </summary>
                <div className="mt-2 space-y-3 px-1 py-2">
                <div className="flex flex-wrap gap-2">
              {canWrite && <ModuleDuplicateReview key={`duplicates:${collection.key}`} installedModule={installedModule} collection={collection} />}
              {canWrite && <ModuleArchiveDialog key={`archive:${collection.key}`} installedModule={installedModule} collection={collection} />}
              {canWrite && <ModuleImportDialog key={`import:${collection.key}`} installedModule={installedModule} collection={collection}
                onOpen={() => setNotice((shown) => (shown === CELLS_PASTE_NOTICE ? null : shown))} />}
              <TaskExportButton label="Export this list" what="List" className="deft-btn deft-btn-secondary"
                path={`/api/modules/${encodeURIComponent(installedModule.slug)}/records/export`}
                body={() => ({ collection_key: collection.key, ...shownQuery, search: shownQuery.search || undefined })} />
              {canWrite && <ModuleSelectionCreate key={collection.key} installedModule={installedModule} collection={collection} records={recordsState.records}
                hasMore={Boolean(recordsState.nextCursor)} loading={recordsState.isLoading || recordsState.isLoadingMore}
                error={recordsState.error instanceof Error ? recordsState.error.message : undefined} loadMore={() => void recordsState.loadMore()} />}
              </div>
              <ModuleSavedViews
                slug={installedModule.slug}
                collection={collection}
                currentView={view}
                filters={filters}
                sort={sort}
                views={savedViewsState.views}
                activeView={activeSavedView}
                disabled={!canWrite || savedViewsState.isLoading}
                onSelect={chooseSavedView}
                onViewsChanged={() => savedViewsState.mutate()}
              />
                </div>
              </details>

              {quickFilterOptions.length > 1 ? <div>
                <label className="block sm:hidden">
                  <span className="sr-only">Quick filter</span>
                  <select
                    aria-label="Quick filter"
                    value={quickFilterOptions.find((preset) => JSON.stringify(filters) === JSON.stringify(preset.filters))?.key ?? 'custom'}
                    onChange={(event) => {
                      const preset = quickFilterOptions.find((candidate) => candidate.key === event.target.value);
                      if (preset) replaceListContext({ filters: preset.filters });
                    }}
                  className="deft-input"
                  >
                    {!quickFilterOptions.some((preset) => JSON.stringify(filters) === JSON.stringify(preset.filters)) && <option value="custom">Custom filter</option>}
                    {quickFilterOptions.map((preset) => <option key={preset.key} value={preset.key}>{preset.name}</option>)}
                  </select>
                </label>
                <div className="hidden gap-2 overflow-x-auto pb-1 sm:flex max-[721px]:py-1.5 pointer-coarse:py-1.5" role="group" aria-label="Quick filters">
                {quickFilterOptions.map((preset) => <button
                  key={preset.key} type="button" aria-pressed={JSON.stringify(filters) === JSON.stringify(preset.filters)}
                  onClick={() => replaceListContext({ filters: preset.filters })}
                  className="deft-pill shrink-0" data-active={JSON.stringify(filters) === JSON.stringify(preset.filters) ? 'true' : undefined}
                >{preset.name}</button>)}
                </div>
              </div> : null}
              {filters.some((filter) => filter.operator === 'date_relative') && <p className="text-xs" style={{ color: 'var(--on-surface-variant)' }}>Calendar day: {today} · Your local date. Next 7 days and next 30 days include today.</p>}
              {!recordsState.isLoading && !recordsState.error && recordsState.records.length === 0 && !hasActiveQuery ? (
                <EmptyState
                  icon={<TableProperties size={20} style={{ color: 'var(--primary)' }} />}
                  title={`No ${collection.name.toLowerCase()} yet`}
                  description={`Create the first ${collection.singularName.toLowerCase()} to start using this record type.`}
                  action={canWrite ? { label: `New ${collection.singularName.toLowerCase()}`, onClick: () => setCreating(true) } : undefined}
                />
              ) : (
                <>
                  {view.summary && <ModuleRecordSummary slug={slug} collection={collection} view={view} search={deferredSearch} filters={filters} today={today} pending={search !== deferredSearch} />}
                  <ModuleRecordExplorer
                    key={`${collection.key}:${activeSavedView?.id ?? 'manifest'}`}
                    slug={installedModule.slug}
                    collection={collection}
                    view={view}
                    records={recordsState.records}
                    providerInstanceId={installedModule.id}
                    loading={recordsState.isLoading}
                    error={recordsState.error ? recordsState.error instanceof Error ? recordsState.error.message : 'Records could not be loaded.' : undefined}
                    onRetry={() => void recordsState.mutate()}
                    onMove={canWrite ? handleBoardMove : undefined}
                    manifestDigest={installedModule.manifestDigest ?? undefined}
                    search={search}
                    sort={recordSort}
                    filter={fieldFilter}
                    hasMore={Boolean(recordsState.nextCursor)}
                    isQuerying={recordsState.isValidating || search !== deferredSearch}
                    recordHref={(recordId) => moduleRecordHrefWithListContext(installedModule.slug, collection.key, recordId, listContext)}
                    onViewChange={chooseView}
                    onSearchChange={changeSearch}
                    onSortChange={(nextSort) => replaceListContext({ sort: nextSort
                      ? { field: nextSort.fieldKey, direction: nextSort.direction }
                      : undefined })}
                    onFilterChange={(nextFilter) => replaceListContext({ filters: moduleFieldFilterToQuery(collection, nextFilter) })}
                    onControlsClear={() => replaceListContext({ search: '', filters: [], sort: undefined })}
                  />
                  {recordsState.nextCursor && (
                    <div className="flex justify-center py-5">
                      <button
                        type="button"
                        onClick={() => void recordsState.loadMore()}
                        disabled={recordsState.isLoadingMore}
                        className="deft-btn deft-btn-secondary"
                      >
                        {recordsState.isLoadingMore && <Loader2 size={14} className="animate-spin" />}
                        Load more
                      </button>
                    </div>
                  )}
                </>
              )}
            </div>
          )}
      </main>

      {collection && (
        <ModuleRecordFormDialog
          open={creating}
          collection={collection}
          slug={slug}
          collections={installedModule.manifest.collections}
          onClose={() => setCreating(false)}
          onSubmit={handleCreate}
        />
      )}
    </div>
    </ModulePageHold.Provider>
  );
}
