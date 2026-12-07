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
import { useSetPageContext } from '@/components/app-header-context';
import { ModuleCollectionNav } from '@/components/modules/module-collection-nav';
import { ModuleRecordExplorer } from '@/components/modules/module-record-explorer';
import { ModuleRecordSummary } from '@/components/modules/module-record-summary';
import { ModuleSelectionCreate } from '@/components/modules/module-selection-create';
import { ModuleImportDialog } from '@/components/modules/module-import-dialog';
import { ModuleStatusRulesDialog } from '@/components/modules/module-status-rules-dialog';
import { ModuleDuplicateReview } from '@/components/modules/module-duplicate-review';
import { ModuleArchiveDialog } from '@/components/modules/module-archive-dialog';
import { ModuleRecordFormDialog } from '@/components/modules/module-record-form';
import { ModuleSavedViews } from '@/components/modules/module-saved-views';
import { ModuleFollowUpQueue } from '@/components/modules/module-followup-queue';
import { moduleBoardMovePayload, type ModuleBoardMove } from '@/lib/module-board';
import {
  isModuleCalendarMonth,
  MODULE_CALENDAR_RECORD_CAP,
  moduleCalendarRangeFilters,
  moduleCalendarReschedulePayload,
  moduleCalendarCurrentMonth,
  readModuleCalendarChoice,
  userModuleCalendarZone,
  writeModuleCalendarChoice,
  type ModuleCalendarReschedule,
} from '@/lib/module-calendar';
import {
  ModuleErrorState,
  ModuleGuestNoAccessState,
  ModuleIcon,
  ModuleLoadingState,
} from '@/components/modules/module-primitives';
import { isModuleGuestRefusal } from '@/lib/module-request-error';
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
  getModuleCalendarFields,
  moduleApiError,
  moduleCollectionHref,
  resolveModuleView,
} from '@/lib/modules';
import {
  moduleFieldFilterToQuery,
  moduleQueryFilterToFieldFilter,
  moduleSavedViewSortToRecordSort,
  moduleSavedViewToView,
  type ModuleSavedView,
} from '@/lib/module-saved-views';
import {
  refreshModuleCaches,
  useModule,
  useModuleCapabilities,
  useModuleRealtime,
  useModuleRecords,
  useModuleSavedViews,
} from '@/hooks/use-modules';
import { useAppNavigation } from '@/hooks/use-apps';
import { moduleListControlsHref, moduleSearchHref, moduleSearchValue, reconcileModuleSearch, type ModuleSearchBuffer } from '@/lib/module-search-buffer';
import { MODULE_SETTINGS_HREF } from '@/lib/module-navigation';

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
  const installedModule = moduleState.module;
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
  const sort = useSavedViewDefaults ? activeSavedView!.config.sort : parsedListContext.sort;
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
  // A calendar loads the visible month by the chosen date field, in date
  // order. Month and field live in the URL (?month=, ?date=), so a link opens
  // the same calendar; the last choice is also remembered for this viewer.
  const isCalendar = view?.type === 'calendar';
  const calendarOptions = collection && view && isCalendar
    ? getModuleCalendarFields(collection, view)
    : { options: [], initial: null };
  const requestedCalendarField = searchParams.get('date');
  const calendarField = calendarOptions.options.find((field) => field.key === requestedCalendarField) ?? calendarOptions.initial;
  const requestedCalendarMonth = searchParams.get('month');
  const calendarMonth = isModuleCalendarMonth(requestedCalendarMonth)
    ? requestedCalendarMonth
    : moduleCalendarCurrentMonth(userModuleCalendarZone);
  const calendarIdentity = `${sessionCacheScope ?? ''}:${slug}:${collection?.key ?? ''}:${view?.key ?? ''}`;
  const calendarFilters = isCalendar && calendarField
    ? moduleCalendarRangeFilters(calendarField, calendarMonth, userModuleCalendarZone)
    : [];
  const recordsState = useModuleRecords(
    slug,
    installedModule?.enabled && !showFollowUps ? collection?.key ?? '' : '',
    isCalendar && calendarField
      ? { search: deferredSearch, filters: [...filters, ...calendarFilters], today, sort: { field: calendarField.key, direction: 'asc' } }
      : { search: deferredSearch, filters, today, ...(sort ? { sort } : {}) },
  );
  const calendarCapped = isCalendar && Boolean(recordsState.nextCursor) && recordsState.records.length >= MODULE_CALENDAR_RECORD_CAP;
  const loadMoreRecords = recordsState.loadMore;
  const calendarNeedsPage = isCalendar && Boolean(recordsState.nextCursor) && !calendarCapped
    && !recordsState.isValidating && !recordsState.error;
  useEffect(() => {
    // A month shows all of its records, so its pages load without a button.
    if (calendarNeedsPage) void loadMoreRecords();
  }, [calendarNeedsPage, loadMoreRecords, recordsState.records.length]);
  useEffect(() => {
    if (!isCalendar) return;
    const url = new URL(window.location.href);
    const stored = readModuleCalendarChoice(calendarIdentity);
    let changed = false;
    if (!url.searchParams.has('month') && stored.month) { url.searchParams.set('month', stored.month); changed = true; }
    if (!url.searchParams.has('date') && stored.fieldKey) { url.searchParams.set('date', stored.fieldKey); changed = true; }
    if (changed) window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);
  }, [calendarIdentity, isCalendar, renderedQuery]);
  const changeCalendar = (choice: { month?: string; fieldKey?: string }) => {
    const url = new URL(window.location.href);
    if (choice.month) url.searchParams.set('month', choice.month);
    if (choice.fieldKey) url.searchParams.set('date', choice.fieldKey);
    window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);
    writeModuleCalendarChoice(calendarIdentity, choice);
  };
  const [creating, setCreating] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  useModuleRealtime(slug);
  useSetPageContext(
    <span className="max-w-[55vw] truncate text-[0.875rem] font-semibold">{appOwner?.name ?? installedModule?.manifest.name ?? 'App'}</span>,
    [appOwner?.name, installedModule?.manifest.name],
  );

  const canManage = user?.role === 'owner' || user?.role === 'admin';
  const { statusRulesEnabled } = useModuleCapabilities(canManage);
  const canWrite = Boolean(installedModule?.enabled && user && user.role !== 'guest');
  const hasActiveQuery = Boolean(search.trim() || filters.length > 0 || sort || activeSavedView);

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
    if (!response.ok) throw new Error(await moduleApiError(response, `Unable to create ${collection.singularName.toLowerCase()}.`));
    await recordsState.mutate();
    await refreshModuleCaches(installedModule.slug);
    setNotice(`${collection.singularName} created.`);
  };

  const handleBoardMove: ModuleBoardMove = async (record, field, value, manifestDigest, idempotencyKey) => {
    await patchRecordFromView(record.id, moduleBoardMovePayload(record, field, value, manifestDigest, idempotencyKey));
  };

  const handleCalendarReschedule: ModuleCalendarReschedule = async (record, field, targetDay, manifestDigest, idempotencyKey) => {
    const payload = moduleCalendarReschedulePayload(record, field, targetDay, manifestDigest, idempotencyKey, userModuleCalendarZone);
    if (payload) await patchRecordFromView(record.id, payload);
  };

  /** One field changed straight from a board or calendar; a stale record or app is reloaded, never overwritten. */
  const patchRecordFromView = async (recordId: string, payload: Record<string, unknown>) => {
    const response = await api.patch(`/api/modules/${encodeURIComponent(slug)}/records/${encodeURIComponent(recordId)}`, payload);
    if (!response.ok) {
      if (response.status === 409) {
        setActionError('This record or its app changed. Reopen the record to review its latest values.');
        await recordsState.mutate().catch(() => undefined);
        await refreshModuleCaches(slug).catch(() => undefined);
        throw new Error('This record or its app changed. Close this dialog and reopen it to use the latest values.');
      }
      throw new Error(await moduleApiError(response, 'Unable to change this record.'));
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
    // A record opened from a calendar comes back to the same month and date field.
    ...(isCalendar && calendarField ? { calendarMonth, calendarField: calendarField.key } : {}),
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

  // Checked before "loading": the page re-asks after a failure, and a refused guest keeps this state while it does.
  if (isModuleGuestRefusal(moduleState.error, user?.role)) return <ModuleGuestNoAccessState />;
  if (moduleState.isLoading) return <ModuleLoadingState label="Loading app…" />;
  if (moduleState.error || !installedModule) {
    return (
      <ModuleErrorState
        message={moduleState.error instanceof Error ? moduleState.error.message : 'This app was not found.'}
        onRetry={() => void moduleState.mutate()}
      />
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col overflow-hidden">
      <header
        className="flex flex-shrink-0 flex-wrap items-start gap-x-3 gap-y-2 px-4 py-3 sm:flex-nowrap md:items-center md:px-6 md:py-4"
        style={{ borderBottom: '1px solid var(--ghost-border)' }}
      >
        <span
          className="flex h-10 w-10 flex-shrink-0 items-center justify-center rounded-xl"
          style={{ color: 'var(--primary)', background: 'var(--bg-active)' }}
        >
          <ModuleIcon token={installedModule.manifest.icon} size={20} />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="truncate text-[1rem] font-semibold md:text-[1.0625rem]" style={{ color: 'var(--on-surface)' }}>
              {showFollowUps ? 'Linked tasks' : collection?.name ?? installedModule.manifest.name}
            </h1>
          </div>
          <p className="mt-0.5 hidden sm:block line-clamp-1 max-w-2xl text-[0.6875rem] md:text-[0.75rem]" style={{ color: 'var(--on-surface-variant)' }}>
            {installedModule.manifest.description ?? 'Records, fields and views for your workspace.'}
          </p>
        </div>
        {/* On a phone the buttons take their own row, so the name is not cut short. */}
        <div className="flex w-full flex-shrink-0 items-center gap-2 empty:hidden sm:w-auto">
          {!hasAuthoritativeAppNavigation && <Link href={`/modules/${encodeURIComponent(slug)}?workspace=follow-ups`} aria-current={showFollowUps ? 'page' : undefined} className="flex min-h-10 items-center rounded-full px-4 text-xs font-medium" style={{ background: showFollowUps ? 'var(--bg-active)' : 'var(--surface-container-low)', color: 'var(--primary)' }}>Linked tasks</Link>}
          {canManage && (
            <Link
              href={MODULE_SETTINGS_HREF}
              className="hidden min-h-10 items-center justify-center gap-2 rounded-full px-3 text-[0.75rem] font-medium sm:flex"
              style={{ color: 'var(--on-surface-variant)', background: 'var(--surface-container-low)' }}
              aria-label="Manage this app in Settings"
            >
              <Settings2 size={14} /> <span className="hidden sm:inline">Manage</span>
            </Link>
          )}
          {canWrite && collection && !showFollowUps && (
            <button
              type="button"
              onClick={() => { setActionError(null); setNotice(null); setCreating(true); }}
              className="flex min-h-10 items-center justify-center gap-2 rounded-full px-4 text-[0.75rem] font-medium text-white transition hover:brightness-90"
              style={{ background: 'var(--accent-fill)' }}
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

      <main className="min-h-0 min-w-0 flex-1 overflow-y-auto px-4 pb-[max(1.5rem,env(safe-area-inset-bottom))] pt-4 md:px-6 md:pt-5">
          {(actionError || notice) && (
            <div
              role={actionError ? 'alert' : 'status'}
              className="mb-4 rounded-lg px-3 py-2 text-[0.8125rem]"
              style={{ color: actionError ? 'var(--error)' : 'var(--status-green)', background: actionError ? 'var(--danger-subtle)' : 'rgba(48,164,108,0.12)' }}
            >
              {actionError ?? notice}
            </div>
          )}

          {!installedModule.enabled ? (
            <EmptyState
              icon={<Settings2 size={20} style={{ color: 'var(--outline)' }} />}
              title="This app is off"
              description="Its records are kept. A workspace owner or admin can turn it back on in Settings → Apps."
              action={canManage ? { label: 'Open app settings', href: MODULE_SETTINGS_HREF } : undefined}
            />
          ) : showFollowUps ? <ModuleFollowUpQueue key={slug} slug={slug} /> : !collection || !view ? (
            <EmptyState
              icon={<TableProperties size={20} style={{ color: 'var(--outline)' }} />}
              title="No record types"
              description="This app’s file doesn’t declare a record type yet."
            />
          ) : (
            <div className="space-y-3">
              <details>
                <summary className="inline-flex min-h-9 cursor-pointer items-center rounded-full border border-[var(--ghost-border)] px-3 text-xs font-medium transition-colors hover:bg-[var(--surface-container-high)]" style={{ color: 'var(--on-surface-variant)', background: 'var(--surface-container-low)' }}>
                  Tools & saved views{activeSavedView ? ` · ${activeSavedView.name}` : ''}
                </summary>
                <div className="mt-2 space-y-3 px-1 py-2">
                <div className="flex flex-wrap gap-2">
              {canWrite && <ModuleDuplicateReview key={`duplicates:${collection.key}`} installedModule={installedModule} collection={collection} />}
              {canWrite && <ModuleArchiveDialog key={`archive:${collection.key}`} installedModule={installedModule} collection={collection} />}
              {canWrite && <ModuleImportDialog key={`import:${collection.key}`} installedModule={installedModule} collection={collection} />}
              {canManage && statusRulesEnabled && <ModuleStatusRulesDialog key={`rules:${collection.key}`} installedModule={installedModule} collection={collection} />}
              {canWrite && <ModuleSelectionCreate key={collection.key} installedModule={installedModule} collection={collection} records={recordsState.records}
                hasMore={Boolean(recordsState.nextCursor)} loading={recordsState.isLoading || recordsState.isLoadingMore}
                error={recordsState.error instanceof Error ? recordsState.error.message : undefined} loadMore={() => void recordsState.loadMore()} />}
              </div>
              <ModuleSavedViews
                slug={installedModule.slug}
                collection={collection}
                currentView={view}
                calendarField={isCalendar ? calendarField?.key : null}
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
                  className="min-h-10 w-full rounded-full border border-[var(--ghost-border)] bg-[var(--surface-container-low)] px-4 text-xs outline-none"
                  >
                    {!quickFilterOptions.some((preset) => JSON.stringify(filters) === JSON.stringify(preset.filters)) && <option value="custom">Custom filter</option>}
                    {quickFilterOptions.map((preset) => <option key={preset.key} value={preset.key}>{preset.name}</option>)}
                  </select>
                </label>
                <div className="hidden gap-2 overflow-x-auto pb-1 sm:flex" role="group" aria-label="Quick filters">
                {quickFilterOptions.map((preset) => <button
                  key={preset.key} type="button" aria-pressed={JSON.stringify(filters) === JSON.stringify(preset.filters)}
                  onClick={() => replaceListContext({ filters: preset.filters })}
                  className="min-h-9 shrink-0 rounded-full border px-3 text-xs transition-colors hover:bg-[var(--surface-container-high)] aria-pressed:bg-[var(--bg-active)] aria-pressed:text-[var(--primary)]"
                  style={{ borderColor: 'var(--ghost-border)' }}
                >{preset.name}</button>)}
                </div>
              </div> : null}
              {filters.some((filter) => filter.operator === 'date_relative') && <p className="text-xs" style={{ color: 'var(--on-surface-variant)' }}>Calendar day: {today} · Your local date. Next 7 days includes today.</p>}
              {!recordsState.isLoading && !recordsState.error && recordsState.records.length === 0 && !hasActiveQuery && !isCalendar ? (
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
                    calendar={isCalendar && calendarField ? {
                      month: calendarMonth,
                      field: calendarField,
                      options: calendarOptions.options,
                      filters,
                      search: deferredSearch,
                      today,
                      capped: calendarCapped,
                      onMonthChange: (month) => changeCalendar({ month }),
                      onFieldChange: (fieldKey) => changeCalendar({ fieldKey }),
                      onReschedule: canWrite ? handleCalendarReschedule : undefined,
                    } : undefined}
                    search={search}
                    sort={recordSort}
                    filter={fieldFilter}
                    hasMore={Boolean(recordsState.nextCursor) && !calendarCapped}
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
                  {recordsState.nextCursor && !isCalendar && (
                    <div className="flex justify-center py-5">
                      <button
                        type="button"
                        onClick={() => void recordsState.loadMore()}
                        disabled={recordsState.isLoadingMore}
                        className="flex min-h-10 items-center gap-2 rounded-full px-4 text-[0.8125rem] font-medium transition-colors hover:bg-[var(--surface-container-high)] disabled:opacity-60"
                        style={{ background: 'var(--surface-container-high)', color: 'var(--on-surface)' }}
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
  );
}
