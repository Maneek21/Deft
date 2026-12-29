'use client';

import { useRef, useState } from 'react';
import Link from 'next/link';
import { useParams, useRouter, useSearchParams } from 'next/navigation';
import { ArrowLeft, ExternalLink, Pencil, Trash2 } from 'lucide-react';
import ConfirmDialog from '@/components/confirm-dialog';
import { AnchoredOverlay } from '@/components/overlay-primitives';
import { ModuleRecordActivity } from '@/components/modules/module-record-activity';
import { ModuleAppRunHistory } from '@/components/modules/module-app-run-history';
import { ModuleRecordAppActions } from '@/components/modules/module-record-app-actions';
import { ModuleAppRunOutcomeSummary } from '@/components/modules/module-app-run-outcome';
import { ModuleRecordFormDialog } from '@/components/modules/module-record-form';
import { ModuleRecordRelations } from '@/components/modules/module-record-relations';
import { ModuleRelatedLatest } from '@/components/modules/module-related-latest';
import { ModuleIncomingRecords } from '@/components/modules/module-incoming-records';
import { ModuleResourceRelations } from '@/components/modules/module-resource-relations';
import { ModuleMergeHistory } from '@/components/modules/module-merge-history';
import { ModulePageHold, useHeldModulePage } from '@/components/modules/module-page-hold';
import { ModuleRecordTaskLinks } from '@/components/modules/module-record-task-links';
import { ModuleActionError, ModuleErrorState, ModuleGoneState, ModuleLoadingState, ModuleOffState } from '@/components/modules/module-primitives';
import { api } from '@/lib/api';
import { useAuth } from '@/lib/auth-context';
import { moduleListBackHref, moduleRecordHrefFromReturnContext } from '@/lib/module-list-context';
import {
  findModuleCollection,
  formatModuleFieldValue,
  getModuleCollectionFields,
  getModuleRecordTitle,
  getModuleRecordSubtitle,
  isModuleGoneError,
  isModuleOffError,
  moduleActionFailure,
  modulePageTrouble,
  moduleRequestError,
  normalizeModuleRecordResponse,
  type ModuleActionFailure,
  type ModuleField,
  type ModuleMember,
  type ModuleRecord,
} from '@/lib/modules';
import { getUserTimezone } from '@/lib/time';
import {
  refreshModuleCaches,
  useModule,
  useModuleMembers,
  useModuleRealtime,
  useModuleRecord,
} from '@/hooks/use-modules';

export default function ModuleRecordDetailPage() {
  const params = useParams<{ slug: string; collectionKey: string; recordId: string }>();
  const router = useRouter();
  const searchParams = useSearchParams();
  const { user } = useAuth();
  const slug = params?.slug ?? '';
  const collectionKey = params?.collectionKey ?? '';
  const recordId = params?.recordId ?? '';
  const moduleState = useModule(slug);
  const recordState = useModuleRecord(slug, collectionKey, recordId);
  const loadError = moduleState.error ?? recordState.error;
  const loadedCollection = moduleState.module ? findModuleCollection(moduleState.module.manifest, collectionKey) : null;
  const { kept, value: pageHold } = useHeldModulePage(
    !loadError && moduleState.module?.enabled && recordState.record && loadedCollection && recordState.record.collectionKey === loadedCollection.key
      ? { installedModule: moduleState.module, record: recordState.record, collection: loadedCollection } : null,
    modulePageTrouble(loadError, moduleState.module?.enabled === false),
  );
  const installedModule = kept?.installedModule ?? moduleState.module;
  const record = kept?.record ?? recordState.record;
  const collection = kept?.collection ?? loadedCollection;
  const memberState = useModuleMembers(Boolean(collection?.fields.some((field) => field.type === 'member')));
  const [editingRecord, setEditingRecord] = useState<ModuleRecord | null>(null);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [archiveIntentKey, setArchiveIntentKey] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [archivedRecord, setArchivedRecord] = useState<string | null>(null);
  const [actionError, setActionError] = useState<ModuleActionFailure | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [actionsOpen, setActionsOpen] = useState(false);
  const actionsRef = useRef<HTMLButtonElement>(null);
  const title = record && collection ? getModuleRecordTitle(record, collection) : 'Record';
  useModuleRealtime(slug);

  const canWrite = Boolean(
    installedModule?.enabled
    && installedModule.manifestDigest
    && user
    && user.role !== 'guest',
  );
  const backHref = moduleListBackHref(slug, collectionKey, searchParams);
  const recordReturnHref = moduleRecordHrefFromReturnContext(slug, collectionKey, recordId, searchParams);

  const handleUpdate = async (patch: Record<string, unknown>, idempotencyKey: string, unsetFields: string[], relations: Record<string, string[]>, base = editingRecord) => {
    if (!installedModule?.manifestDigest || !record || !collection || !base) throw new Error('This app’s current version is unavailable. Reload the page and try again.');
    const response = await api.patch(`/api/modules/${encodeURIComponent(installedModule.slug)}/records/${encodeURIComponent(record.id)}`, {
      patch,
      unset_fields: unsetFields,
      relations,
      expected_revision: base.revision,
      expected_manifest_digest: installedModule.manifestDigest,
      idempotency_key: idempotencyKey,
    });
    if (!response.ok) throw await moduleRequestError(response, `Unable to update ${collection.singularName.toLowerCase()}.`, { collection, data: { ...base.data, ...patch } });
    await recordState.mutate();
    await refreshModuleCaches(installedModule.slug);
    setNotice('Changes saved.');
  };

  const loadNewest = async () => {
    const response = await api.get(`/api/modules/${encodeURIComponent(slug)}/records/${encodeURIComponent(recordId)}?collection_key=${encodeURIComponent(collectionKey)}`);
    if (!response.ok) throw await moduleRequestError(response, 'Try again in a moment.');
    const body = await response.json() as unknown;
    const latest = normalizeModuleRecordResponse(body);
    if (!latest) throw new Error('Try again in a moment.');
    // The page behind the form shows it too.
    void recordState.mutate(body, { revalidate: false });
    return latest;
  };

  const refreshRecord = async () => {
    await recordState.mutate();
    await refreshModuleCaches(slug);
  };

  const handleDelete = async () => {
    if (!installedModule?.manifestDigest || !record || !collection) return;
    setDeleting(true);
    setActionError(null);
    try {
      const response = await api.delete(`/api/modules/${encodeURIComponent(installedModule.slug)}/records/${encodeURIComponent(record.id)}`, {
        expected_revision: record.revision,
        expected_manifest_digest: installedModule.manifestDigest,
        idempotency_key: archiveIntentKey ?? createIntentKey(),
      });
      if (!response.ok) throw await moduleRequestError(response, `Unable to archive ${collection.singularName.toLowerCase()}.`);
      setArchivedRecord(`${slug}/${recordId}`);
      try {
        await refreshModuleCaches(installedModule.slug);
      } finally {
        router.replace(backHref);
      }
    } catch (error) {
      const failure = moduleActionFailure(error, 'Unable to archive this record.');
      setActionError(failure);
      // The question goes, so that the reason and its Refresh button can be reached.
      if (failure.refresh) {
        setConfirmingDelete(false);
        setArchiveIntentKey(null);
      }
    } finally {
      setDeleting(false);
    }
  };

  // Archiving invalidates this record before navigation commits. Its expected
  // not-found response must not replace the successful action with an error.
  if (deleting || archivedRecord === `${slug}/${recordId}`) return <ModuleLoadingState label="Archiving record…" />;
  // An owner or admin still reads the app itself; its records say it is off.
  if (!kept && user?.role !== 'guest' && (isModuleOffError(moduleState.error) || isModuleOffError(recordState.error))) {
    return <ModuleOffState canManage={user?.role === 'owner' || user?.role === 'admin'} />;
  }
  if (!kept && user?.role !== 'guest' && (isModuleGoneError(moduleState.error) || isModuleGoneError(recordState.error))) return <ModuleGoneState />;
  if (!kept && (moduleState.isLoading || recordState.isLoading)) return <ModuleLoadingState label="Loading record…" />;
  if ((loadError && !kept) || !installedModule || !record || !collection || record.collectionKey !== collection.key) {
    return (
      <ModuleErrorState
        isGuest={user?.role === 'guest'}
        message={loadError instanceof Error ? loadError.message : 'This record was not found or is no longer available.'}
        onRetry={() => void Promise.all([moduleState.mutate(), recordState.mutate()])}
      />
    );
  }

  const configuredFields = getModuleCollectionFields(collection, 'detail');
  const fields = (configuredFields.length > 0 ? configuredFields : collection.fields)
    .filter((field) => field.type !== 'relation' && field.type !== 'resource_ref' && !(field.key === collection.titleField && field.type === 'text'));
  const emptyFields = fields.filter((field) => {
    const value = record.data[field.key];
    return value === undefined || value === null || value === '' || (Array.isArray(value) && value.length === 0);
  });
  const populatedFields = fields.filter((field) => !emptyFields.includes(field));
  const resourceRef = {
    schemaVersion: 'deft.resource_ref.v1' as const,
    providerKind: 'module' as const,
    providerInstanceId: installedModule.id,
    resourceType: collection.key,
    resourceId: record.id,
  };

  return (
    <ModulePageHold.Provider value={pageHold}>
    <div className="h-full overflow-y-auto pb-[max(1.5rem,env(safe-area-inset-bottom))]">
      <div className="mx-auto max-w-6xl px-4 py-3 md:px-6 md:py-6">
        <Link href={backHref} className="inline-flex min-h-9 max-[720px]:min-h-11! pointer-coarse:min-h-11! items-center gap-1.5 text-[0.75rem] font-medium [overflow-wrap:anywhere]" style={{ color: 'var(--on-surface-variant)' }}>
          <ArrowLeft size={14} /> {collection.name}
        </Link>

        <div className="mt-2 flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
          <div className="min-w-0">
            <p className="deft-label" style={{ color: 'var(--primary)' }}>
              {collection.singularName}
            </p>
            <h1 className="deft-page-title mt-1 [overflow-wrap:anywhere]" style={{ color: 'var(--on-surface)' }}>{title}</h1>
            {getModuleRecordSubtitle(record, collection) && <p className="mt-2 break-words text-sm text-[var(--on-surface-variant)]">{getModuleRecordSubtitle(record, collection)}</p>}
            <p className="mt-1 text-[0.6875rem]" style={{ color: 'var(--on-surface-variant)' }}>
              {record.updatedAt ? `Updated ${new Date(record.updatedAt).toLocaleString(undefined, { timeZone: getUserTimezone() })}` : ''}
            </p>
            <ModuleAppRunOutcomeSummary resourceRef={resourceRef} />
          </div>
          {canWrite && (
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => { setNotice(null); setActionError(null); setEditingRecord(record); }}
                className="deft-btn deft-btn-secondary"
              >
                <Pencil size={14} /> Edit
              </button>
              <button ref={actionsRef} type="button" aria-label="More record actions" aria-haspopup="menu" aria-expanded={actionsOpen} onClick={() => setActionsOpen((current) => !current)} className="deft-btn deft-btn-ghost">More</button>
              <AnchoredOverlay open={actionsOpen} onClose={() => setActionsOpen(false)} anchorRef={actionsRef} role="menu" ariaLabel="Record actions" width={180}>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setActionsOpen(false);
                  setArchiveIntentKey(createIntentKey());
                  setConfirmingDelete(true);
                }}
                className="deft-menu-item flex w-full items-center gap-2 px-3 text-[13px] text-[var(--danger)]!"
              >
                <Trash2 size={14} /> Archive
              </button>
              </AnchoredOverlay>
            </div>
          )}
        </div>

        {actionError ? (
          <ModuleActionError failure={actionError} className="mt-4" onRefresh={() => { setActionError(null); void refreshRecord(); }} />
        ) : notice && (
          <div role="status" className="mt-4 rounded-lg px-3 py-2 text-[0.8125rem]" style={{ color: 'var(--status-green)', background: 'var(--status-done-bg)' }}>
            {notice}
          </div>
        )}

        <div className="mt-5 grid grid-cols-1 items-start gap-4 lg:grid-cols-[minmax(0,1.65fr)_minmax(280px,0.75fr)]">
          <div className="min-w-0 space-y-4">
            <ModuleRecordAppActions
              enabled={canWrite}
              resourceRef={resourceRef}
            />
            <ModuleRecordTaskLinks key={`tasks:${record.id}`} slug={installedModule.slug} recordId={record.id} resourceId={record.resourceId} title={title} returnHref={recordReturnHref} canWrite={canWrite} />
          {collection.hasRelatedLatest && <ModuleRelatedLatest key={`latest:${record.id}`} slug={installedModule.slug} recordId={record.id} />}
          <ModuleIncomingRecords key={`incoming:${record.id}`} installedModule={installedModule} collection={collection} record={record} canWrite={canWrite} />
          <details className="deft-soft-card">
            <summary className="min-h-11 cursor-pointer px-4 py-3 text-sm font-medium text-[var(--on-surface-variant)]">Record history and receipts</summary>
            <div className="space-y-3 px-3 pb-3">
              <ModuleAppRunHistory key={`history:${record.id}`} resourceRef={resourceRef} />
              <ModuleRecordActivity resourceId={record.resourceId} fields={collection.fields} />
              {canWrite && <ModuleMergeHistory key={`merges:${record.id}`} slug={installedModule.slug} recordId={record.id} collection={collection} />}
            </div>
          </details>
          </div>

          <aside className="min-w-0 space-y-4">
          <section
            className="deft-soft-card overflow-hidden"
            aria-label={`${collection.singularName} fields`}
          >
            <h2 className="border-b border-[var(--ghost-border)] px-4 py-3 text-sm font-semibold">{collection.singularName} details</h2>
            {populatedFields.length === 0 ? (
              <p className="px-4 py-5 text-[0.8125rem]" style={{ color: 'var(--on-surface-variant)' }}>No additional details yet.</p>
            ) : <RecordFieldRows fields={populatedFields} record={record} members={memberState.members} />}
            {emptyFields.length > 0 && <details className="border-t border-[var(--ghost-border)]">
              <summary className="min-h-11 cursor-pointer px-4 py-3 text-xs" style={{ color: 'var(--on-surface-variant)' }}>Show {emptyFields.length} empty {emptyFields.length === 1 ? 'field' : 'fields'}</summary>
              <RecordFieldRows fields={emptyFields} record={record} members={memberState.members} />
            </details>}
            <footer className="flex flex-wrap gap-x-5 gap-y-1 border-t border-[var(--ghost-border)] px-4 py-3 text-[0.6875rem]" style={{ color: 'var(--on-surface-variant)' }}>
              {record.createdAt && <span>Created {new Date(record.createdAt).toLocaleString(undefined, { timeZone: getUserTimezone() })}</span>}
              <span>Revision {record.revision}</span>
            </footer>
          </section>

            <ModuleRecordRelations
              slug={installedModule.slug}
              collection={collection}
              collections={installedModule.manifest.collections}
              record={record}
              manifestDigest={installedModule.manifestDigest ?? ''}
              canWrite={canWrite}
              onRecordChanged={refreshRecord}
            />
            <ModuleResourceRelations
              slug={installedModule.slug}
              collection={collection}
              recordId={record.id}
              canWrite={canWrite}
              onRefresh={refreshRecord}
            />
          </aside>
        </div>
      </div>

      <ModuleRecordFormDialog
        open={Boolean(editingRecord)}
        collection={collection}
        slug={slug}
        collections={installedModule.manifest.collections}
        record={editingRecord}
        onClose={() => setEditingRecord(null)}
        onSubmit={handleUpdate}
        onReload={loadNewest}
      />
      {confirmingDelete && (
        <ConfirmDialog
          title={`Archive ${collection.singularName.toLowerCase()}?`}
          message="The record will leave normal views but remain available for audit and recovery."
          confirmLabel={deleting ? 'Archiving…' : 'Archive'}
          returnFocusRef={actionsRef}
          danger
          onConfirm={() => { if (!deleting) void handleDelete(); }}
          onCancel={() => {
            if (!deleting) {
              setConfirmingDelete(false);
              setArchiveIntentKey(null);
            }
          }}
        />
      )}
    </div>
    </ModulePageHold.Provider>
  );
}

function RecordFieldValue({ field, value, members }: { field: ModuleField; value: unknown; members: ModuleMember[] }) {
  if (field.type === 'url' && typeof value === 'string' && /^https?:\/\//i.test(value)) {
    return (
      <a href={value} target="_blank" rel="noreferrer" className="inline-flex max-w-full items-center gap-1 underline" style={{ color: 'var(--primary)' }}>
        <span className="truncate">{value}</span><ExternalLink size={12} className="flex-shrink-0" />
      </a>
    );
  }
  if (field.type === 'email' && typeof value === 'string') {
    return <a href={`mailto:${encodeURIComponent(value)}`} className="underline" style={{ color: 'var(--primary)' }}>{value}</a>;
  }
  if (field.type === 'member') {
    const ids = Array.isArray(value) ? value.map(String) : value ? [String(value)] : [];
    if (ids.length === 0) return '—';
    return (
      <span className="flex flex-wrap gap-1.5">
        {ids.map((id) => {
          const member = members.find((candidate) => candidate.id === id);
          return <ValuePill key={id}>{member?.name ?? 'Unknown member'}</ValuePill>;
        })}
      </span>
    );
  }
  if (field.type === 'tags' || field.type === 'multi_select') {
    const values = Array.isArray(value) ? value : [];
    if (values.length === 0) return '—';
    return (
      <span className="flex flex-wrap gap-1.5">
        {values.map((entry) => <ValuePill key={String(entry)}>{formatModuleFieldValue(entry, field)}</ValuePill>)}
      </span>
    );
  }
  if (field.type === 'single_select' && value !== null && value !== undefined && value !== '') {
    return <ValuePill>{formatModuleFieldValue(value, field)}</ValuePill>;
  }
  return formatModuleFieldValue(value, field);
}

function RecordFieldRows({ fields, record, members }: { fields: ModuleField[]; record: ModuleRecord; members: ModuleMember[] }) {
  return <dl className="divide-y divide-[var(--ghost-border)]">
    {fields.map((field) => <div key={field.key} className="grid gap-1.5 px-4 py-3.5">
      <dt className="deft-label">{field.label}</dt>
      <dd className="min-w-0 break-words text-[0.8125rem] leading-relaxed" style={{ color: 'var(--on-surface)' }}><RecordFieldValue field={field} value={record.data[field.key]} members={members} /></dd>
    </div>)}
  </dl>;
}

function ValuePill({ children }: { children: React.ReactNode }) {
  return (
    <span className="rounded-full px-2 py-0.5 text-[0.6875rem]" style={{ background: 'var(--surface-container-high)', color: 'var(--on-surface-variant)' }}>
      {children}
    </span>
  );
}

function createIntentKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  return `module-archive-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}
