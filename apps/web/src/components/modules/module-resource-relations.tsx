'use client';

import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { Check, ChevronRight, Link2, Loader2, Pencil, Search, X } from 'lucide-react';
import { api } from '@/lib/api';
import { chosenLinks, toggleLink, type LinkChoice } from '@/lib/module-link-choice';
import {
  humanizeIdentifier,
  moduleActionFailure,
  moduleRequestError,
  resourceRefKey,
  resourceRefPayload,
  type ModuleActionFailure,
  type ModuleCollection,
  type ModuleField,
  type ResourceRef,
} from '@/lib/modules';
import { useResourceRelation, useResourceRelationOptions } from '@/hooks/use-modules';
import { ModuleHeldNotice, useModulePageHold } from './module-page-hold';
import { ModuleActionError } from './module-primitives';

export function ModuleResourceRelations({
  slug,
  collection,
  recordId,
  canWrite,
  onRefresh,
}: {
  slug: string;
  collection: ModuleCollection;
  recordId: string;
  canWrite: boolean;
  onRefresh: () => Promise<unknown>;
}) {
  const fields = collection.fields.filter((field) => field.type === 'resource_ref');
  if (fields.length === 0) return null;
  return (
    <section
      className="deft-soft-card overflow-hidden"
      aria-labelledby="module-resource-relations-heading"
    >
      <header className="flex items-center gap-2 px-4 py-3" style={{ borderBottom: '1px solid var(--ghost-border)' }}>
        <Link2 size={14} style={{ color: 'var(--primary)' }} />
        <h2 id="module-resource-relations-heading" className="text-[0.75rem] font-semibold" style={{ color: 'var(--on-surface)' }}>
          Connected resources
        </h2>
      </header>
      <div className="divide-y divide-[var(--ghost-border)]">
        {fields.map((field) => (
          <ResourceReferenceField
            key={field.key}
            slug={slug}
            recordId={recordId}
            field={field}
            canWrite={canWrite}
            onRefresh={onRefresh}
          />
        ))}
      </div>
    </section>
  );
}

function ResourceReferenceField({
  slug,
  recordId,
  field,
  canWrite,
  onRefresh,
}: {
  slug: string;
  recordId: string;
  field: ModuleField;
  canWrite: boolean;
  onRefresh: () => Promise<unknown>;
}) {
  const relationState = useResourceRelation(slug, recordId, field.key);
  const [editing, setEditing] = useState(false);
  const [query, setQuery] = useState('');
  const [searched, setSearched] = useState('');
  // The search "Load more" was pressed for.
  const [moreFor, setMoreFor] = useState<string | null>(null);
  const showsMore = moreFor === searched;
  const optionsState = useResourceRelationOptions(slug, recordId, field.key, searched, showsMore ? 100 : 25, editing);
  // Names of what was picked here: a later search no longer lists them.
  const [picked, setPicked] = useState<Record<string, string>>({});
  const searchRef = useRef<HTMLInputElement>(null);
  const optionsRef = useRef<HTMLDivElement>(null);
  const [choice, setChoice] = useState<LinkChoice<ResourceRef>>(new Map());
  // The links saved when this person last chose, to say when somebody else replaced the one link of a field since.
  const [seen, setSeen] = useState('');
  const heldReason = useModulePageHold(editing);
  const [busy, setBusy] = useState(false);
  const [intentKey, setIntentKey] = useState<string | null>(null);
  const [error, setError] = useState<ModuleActionFailure | null>(null);

  // The links and the revision that is sent come from one answer.
  const { items, revision } = relationState.relation;
  const saved = items.map((item) => item.ref);
  const savedKey = saved.map(resourceRefKey).join();
  const selected = chosenLinks(saved, choice, resourceRefKey, field.multiple);
  const replaced = editing && !busy && !field.multiple && choice.size > 0 && seen !== savedKey && selected.map(resourceRefKey).join() !== savedKey;

  useEffect(() => {
    const timer = window.setTimeout(() => setSearched(query), query ? 250 : 0);
    return () => window.clearTimeout(timer);
  }, [query]);

  const toggle = (ref: ResourceRef) => {
    setSeen(savedKey);
    setChoice(toggleLink(saved, choice, ref, resourceRefKey, field.multiple));
  };
  const labels = new Map(Object.entries(picked));
  for (const item of items) if (item.resource) labels.set(resourceRefKey(item.ref), item.resource.label);
  const isNamed = (ref: ResourceRef) => labels.has(resourceRefKey(ref));
  const removeUnnamed = () => {
    setSeen(savedKey);
    setChoice(selected.filter((ref) => !isNamed(ref)).reduce((current, ref) => toggleLink(saved, current, ref, resourceRefKey, field.multiple), choice));
  };
  // What cannot be opened is one line, whatever there is of it: no name and no number.
  const chosen = [
    ...selected.filter(isNamed).map((ref) => ({ key: resourceRefKey(ref), label: labels.get(resourceRefKey(ref))!, remove: () => toggle(ref) })),
    ...(selected.every(isNamed) ? [] : [{ key: 'not-available', label: 'Not available', remove: removeUnnamed }]),
  ];

  const stopEditing = () => {
    setIntentKey(null);
    setQuery('');
    setMoreFor(null);
    setPicked({});
    setEditing(false);
  };

  const save = async () => {
    setBusy(true);
    setError(null);
    const activeIntentKey = intentKey ?? createResourceRelationIntentKey();
    if (!intentKey) setIntentKey(activeIntentKey);
    try {
      const response = await api.put(
        `/api/modules/${encodeURIComponent(slug)}/records/${encodeURIComponent(recordId)}/resource-relations/${encodeURIComponent(field.key)}`,
        {
          refs: selected.map(resourceRefPayload),
          expected_revision: revision,
          idempotency_key: activeIntentKey,
        },
      );
      if (!response.ok) throw await moduleRequestError(response, `Unable to update ${field.label.toLowerCase()}.`);
      await relationState.mutate();
      stopEditing();
    } catch (caught) {
      setError(moduleActionFailure(caught, 'Unable to update connected resources.'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="p-4">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 className="deft-label">{field.label}</h3>
          <p className="mt-0.5 truncate text-[0.6875rem]" style={{ color: 'var(--on-surface-variant)' }}>
            {field.multiple ? 'Multiple' : 'One'} · {humanizeIdentifier(field.targetResourceType ?? '')}
          </p>
        </div>
        {canWrite && !editing && (
          <button
            type="button"
            onClick={() => {
              setError(null);
              setIntentKey(createResourceRelationIntentKey());
              setChoice(new Map());
              setEditing(true);
            }}
            disabled={!relationState.data}
            className="deft-btn deft-btn-secondary"
          >
            <Pencil size={12} /> Edit
          </button>
        )}
      </div>

      {relationState.isLoading ? (
        <div className="mt-3 flex items-center gap-2 text-[0.75rem]" style={{ color: 'var(--on-surface-variant)' }}>
          <Loader2 size={14} className="animate-spin" /> Loading resources…
        </div>
      ) : relationState.error && !(editing && relationState.data) ? (
        <p className="mt-3 text-[0.75rem]" style={{ color: 'var(--error)' }}>Connected resources could not be loaded.</p>
      ) : !editing ? (
        relationState.relation.items.length > 0 ? (
          <div className="mt-3 space-y-1.5">
            {relationState.relation.items.map((item) => item.resource && (
              <Link
                key={resourceRefKey(item.ref)}
                href={item.resource.href ?? '#'}
                className="flex min-h-10 max-[720px]:min-h-11! pointer-coarse:min-h-11! items-center gap-2 rounded-lg px-2.5 hover:bg-[var(--bg-hover)]!"
                style={{ background: 'var(--surface-container-low)' }}
              >
                <span className="min-w-0 flex-1 truncate text-[0.75rem] font-medium" style={{ color: 'var(--on-surface)' }}>{item.resource.label}</span>
                <ChevronRight size={13} className="flex-shrink-0" style={{ color: 'var(--outline)' }} />
              </Link>
            ))}
            {relationState.relation.items.some((item) => !item.resource) && (
              <div
                className="flex min-h-10 items-center rounded-lg px-2.5 text-[0.75rem]"
                style={{ background: 'var(--surface-container-low)', color: 'var(--on-surface-variant)' }}
              >
                Not available
              </div>
            )}
          </div>
        ) : <p className="mt-3 text-[0.75rem]" style={{ color: 'var(--on-surface-variant)' }}>No connected resources.</p>
      ) : (
        <div className="mt-3">
          {chosen.length > 0 && (
            <ul aria-label={`${field.label}: chosen`} className="mb-2 max-h-56 space-y-1 overflow-y-auto rounded-lg p-2" style={{ background: 'var(--surface-container-low)' }}>
              {chosen.map((item) => (
                <li key={item.key} className="flex min-h-9 items-center gap-2 px-1">
                  <span className="min-w-0 flex-1 truncate text-[0.75rem]" style={{ color: 'var(--on-surface)' }}>{item.label}</span>
                  <button
                    type="button"
                    aria-label={`Remove ${item.label}`}
                    onClick={() => { item.remove(); searchRef.current?.focus(); }}
                    className="flex min-h-8 max-[720px]:min-h-11! pointer-coarse:min-h-11! items-center gap-1 rounded-md px-2 text-[0.75rem] font-medium"
                    style={{ color: 'var(--error)' }}
                  >
                    <X size={11} /> Remove
                  </button>
                </li>
              ))}
            </ul>
          )}
          <label className="relative block">
            <Search size={13} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2" style={{ color: 'var(--outline)' }} />
            <span className="sr-only">Search {field.label}</span>
            <input
              ref={searchRef}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={`Search ${humanizeIdentifier(field.targetResourceType ?? 'resources').toLowerCase()}`}
              className="deft-input pl-9! pr-3!"
            />
          </label>
          <div ref={optionsRef} tabIndex={-1} role="group" aria-label={`${field.label}: options`} className="mt-2 max-h-56 space-y-1 overflow-y-auto rounded-lg p-1" style={{ background: 'var(--surface-container-low)' }}>
            {optionsState.isLoading && optionsState.options.length === 0 ? (
              <div className="flex min-h-20 items-center justify-center gap-2 text-[0.75rem]" style={{ color: 'var(--on-surface-variant)' }}>
                <Loader2 size={14} className="animate-spin" /> Loading options…
              </div>
            ) : optionsState.error ? (
              <p className="px-3 py-4 text-center text-[0.75rem]" style={{ color: 'var(--error)' }}>Options could not be loaded.</p>
            ) : optionsState.options.length === 0 ? (
              <p className="px-3 py-4 text-center text-[0.75rem]" style={{ color: 'var(--on-surface-variant)' }}>No resources available.</p>
            ) : optionsState.options.map((option) => {
              const checked = selected.some((candidate) => resourceRefKey(candidate) === resourceRefKey(option.ref));
              return (
                <button
                  key={resourceRefKey(option.ref)}
                  type="button"
                  aria-pressed={checked}
                  onClick={() => { setPicked((current) => ({ ...current, [resourceRefKey(option.ref)]: option.label })); toggle(option.ref); }}
                  className="flex min-h-11 w-full items-center gap-2 rounded-md px-2.5 text-left"
                  style={{ background: checked ? 'var(--bg-active)' : 'transparent' }}
                >
                  <span
                    className="flex h-4 w-4 flex-shrink-0 items-center justify-center rounded"
                    style={{ border: `1px solid ${checked ? 'var(--primary-container)' : 'var(--input-border)'}`, background: checked ? 'var(--accent-fill)' : 'transparent', color: 'var(--on-primary-container)' }}
                  >
                    {checked && <Check size={11} />}
                  </span>
                  <span className="min-w-0 flex-1 truncate text-[0.75rem] font-medium" style={{ color: 'var(--on-surface)' }}>{option.label}</span>
                </button>
              );
            })}
          </div>
          <p role="status" className="mt-2 text-[0.75rem] empty:hidden" style={{ color: 'var(--on-surface-variant)' }}>
            {optionsState.hasMore && `Showing the first ${optionsState.options.length}. ${showsMore && !optionsState.isLoading ? 'Type more of the name' : 'Search'} to find others.`}
          </p>
          {optionsState.hasMore && !showsMore && (
            <button type="button" onClick={() => { setMoreFor(searched); optionsRef.current?.focus(); }} className="min-h-11 text-[0.75rem] underline">Load more</button>
          )}
          {(heldReason || relationState.error) && <ModuleHeldNotice className="mt-2">{`${heldReason ?? 'The newest links could not be loaded.'} Your choice is still here.`}</ModuleHeldNotice>}
          {replaced && <ModuleHeldNotice className="mt-2">{`${items.length > 0 ? `Someone else chose ${items.map((item) => item.resource?.label ?? 'an unavailable resource').join(', ')} meanwhile.` : 'Someone else removed this link meanwhile.'} Saving puts your choice in its place.`}</ModuleHeldNotice>}
          {error && <ModuleActionError failure={error} className="mt-2" onRefresh={() => { setError(null); setIntentKey(null); void Promise.all([relationState.mutate(), onRefresh()]); }} />}
          <div className="mt-3 grid grid-cols-2 gap-2">
            <button
              type="button"
              onClick={stopEditing}
              disabled={busy}
              className="deft-btn deft-btn-secondary"
            >
              <X size={13} /> Cancel
            </button>
            <button
              type="button"
              onClick={() => void save()}
              disabled={busy || optionsState.isLoading}
              className="deft-btn deft-btn-primary"
            >
              {busy ? <Loader2 size={13} className="animate-spin" /> : <Check size={13} />} Save
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

function createResourceRelationIntentKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  return `resource-relation-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}
