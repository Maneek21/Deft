'use client';

import { useState } from 'react';
import Link from 'next/link';
import { Check, ChevronRight, Link2, Loader2, Pencil, X } from 'lucide-react';
import { api } from '@/lib/api';
import { chosenLinks, toggleLink, type LinkChoice } from '@/lib/module-link-choice';
import {
  buildModuleRelationReplacePayload,
  getModuleRecordSubtitle,
  getModuleRecordTitle,
  humanizeIdentifier,
  moduleActionFailure,
  moduleRecordHref,
  moduleRequestError,
  type ModuleActionFailure,
  type ModuleCollection,
  type ModuleField,
  type ModuleRecord,
  type ModuleRecordRelation,
  type ModuleRelationGroup,
} from '@/lib/modules';
import { useModuleRecords, useModuleRelations } from '@/hooks/use-modules';
import { ModuleHeldNotice, useModulePageHold } from './module-page-hold';
import { ModuleActionError } from './module-primitives';

const linkId = (link: ModuleRecordRelation) => link.id;

export function ModuleRecordRelations({
  slug,
  collection,
  collections,
  record,
  manifestDigest,
  canWrite,
  onRecordChanged,
}: {
  slug: string;
  collection: ModuleCollection;
  collections: ModuleCollection[];
  record: ModuleRecord;
  manifestDigest: string;
  canWrite: boolean;
  onRecordChanged: () => Promise<unknown>;
}) {
  const relationFields = collection.fields.filter((field) => field.type === 'relation' && field.targetCollection);
  const relationState = useModuleRelations(slug, record.id, relationFields.length > 0);

  if (relationFields.length === 0) return null;
  return (
    <section
      className="deft-soft-card overflow-hidden"
      aria-labelledby="module-relations-heading"
    >
      <header className="flex items-center gap-2 px-4 py-3" style={{ borderBottom: '1px solid var(--ghost-border)' }}>
        <Link2 size={14} style={{ color: 'var(--primary)' }} />
        <h2 id="module-relations-heading" className="text-[0.75rem] font-semibold" style={{ color: 'var(--on-surface)' }}>
          Related records
        </h2>
      </header>
      {relationState.isLoading ? (
        <div className="flex items-center gap-2 px-4 py-5 text-[0.75rem]" style={{ color: 'var(--on-surface-variant)' }}>
          <Loader2 size={14} className="animate-spin" /> Loading relationships…
        </div>
      ) : relationState.error && !relationState.data ? (
        <div className="px-4 py-4 text-[0.75rem]" style={{ color: 'var(--error)' }}>
          Relationships could not be loaded.
          <button type="button" onClick={() => void relationState.mutate()} className="ml-2 font-medium underline">Retry</button>
        </div>
      ) : (
        <div className="divide-y divide-[var(--ghost-border)]">
          {relationFields.map((field) => (
            <RelationField
              key={field.key}
              slug={slug}
              field={field}
              targetDefinition={collections.find((candidate) => candidate.key === field.targetCollection) ?? null}
              record={record}
              manifestDigest={manifestDigest}
              group={relationState.relations.find((candidate) => candidate.fieldKey === field.key)}
              canWrite={canWrite}
              onSaved={() => Promise.all([relationState.mutate(), onRecordChanged()])}
            />
          ))}
        </div>
      )}
    </section>
  );
}

function RelationField({
  slug,
  field,
  targetDefinition,
  record,
  manifestDigest,
  group,
  canWrite,
  onSaved,
}: {
  slug: string;
  field: ModuleField;
  targetDefinition: ModuleCollection | null;
  record: ModuleRecord;
  manifestDigest: string;
  group?: ModuleRelationGroup;
  canWrite: boolean;
  onSaved: () => Promise<unknown>;
}) {
  const [editing, setEditing] = useState(false);
  const [choice, setChoice] = useState<LinkChoice<ModuleRecordRelation>>(new Map());
  // The links saved when this person last chose, to say when somebody else replaced the one link of a field since.
  const [seen, setSeen] = useState('');
  const heldReason = useModulePageHold(editing);
  const [busy, setBusy] = useState(false);
  const [intentKey, setIntentKey] = useState<string | null>(null);
  const [error, setError] = useState<ModuleActionFailure | null>(null);
  const targetCollection = field.targetCollection ?? '';
  const displayCollection = targetDefinition ?? {
    key: targetCollection,
    name: humanizeIdentifier(targetCollection),
    singularName: humanizeIdentifier(targetCollection),
    description: null,
    fields: [],
    titleField: null,
    subtitleFields: [],
    views: [],
  };
  const candidates = useModuleRecords(slug, editing ? targetCollection : '');

  // From the record itself, whose revision is sent: the two always come from one answer.
  const saved = record.relations.find((candidate) => candidate.fieldKey === field.key)?.records ?? [];
  const savedKey = saved.map(linkId).join();
  const selected = chosenLinks(saved, choice, linkId, field.multiple).map(linkId);
  const replaced = editing && !busy && !field.multiple && choice.size > 0 && seen !== savedKey;

  const toggle = (link: ModuleRecordRelation) => {
    setSeen(savedKey);
    setChoice(toggleLink(saved, choice, link, linkId, field.multiple));
  };

  const save = async () => {
    setBusy(true);
    setError(null);
    const activeIntentKey = intentKey ?? createRelationIntentKey();
    if (!intentKey) setIntentKey(activeIntentKey);
    try {
      const response = await api.put(
        `/api/modules/${encodeURIComponent(slug)}/records/${encodeURIComponent(record.id)}/relations/${encodeURIComponent(field.key)}`,
        buildModuleRelationReplacePayload({
          recordIds: selected,
          expectedRevision: record.revision,
          expectedManifestDigest: manifestDigest,
          idempotencyKey: activeIntentKey,
        }),
      );
      if (!response.ok) throw await moduleRequestError(response, `Unable to update ${field.label.toLowerCase()}.`);
      await onSaved();
      setIntentKey(null);
      setEditing(false);
    } catch (caught) {
      setError(moduleActionFailure(caught, 'Unable to update this relationship.'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="p-4">
      <div className="flex items-center justify-between gap-3">
        <div>
          <h3 className="deft-label">{field.label}</h3>
          <p className="mt-0.5 text-[0.6875rem]" style={{ color: 'var(--on-surface-variant)' }}>
            {field.multiple ? 'Multiple' : 'One'} · {humanizeIdentifier(targetCollection)}
          </p>
        </div>
        {canWrite && !editing && (
          <button
            type="button"
            onClick={() => {
              setError(null);
              setIntentKey(createRelationIntentKey());
              setChoice(new Map());
              setEditing(true);
            }}
            className="deft-btn deft-btn-secondary"
          >
            <Pencil size={12} /> Edit
          </button>
        )}
      </div>

      {!editing ? (
        group && group.records.length > 0 ? (
          <div className="mt-3 space-y-1.5">
            {group.records.map((related) => (
              <Link
                key={related.id}
                href={moduleRecordHref(slug, related.collectionKey, related.id)}
                className="flex min-h-10 max-[720px]:min-h-11! pointer-coarse:min-h-11! items-center gap-2 rounded-xl px-3 hover:bg-[var(--bg-hover)]!"
                style={{ background: 'var(--surface-container-low)' }}
              >
                <span className="min-w-0 flex-1 break-words py-2 text-[0.75rem] font-medium" style={{ color: 'var(--on-surface)' }}><span className="block">{related.label}</span>{related.subtitle && <span className="mt-1 block text-xs font-normal text-[var(--on-surface-variant)]">{related.subtitle}</span>}</span>
                <ChevronRight size={13} className="flex-shrink-0" style={{ color: 'var(--outline)' }} />
              </Link>
            ))}
          </div>
        ) : (
          <p className="mt-3 text-[0.75rem]" style={{ color: 'var(--on-surface-variant)' }}>No related records.</p>
        )
      ) : (
        <div className="mt-3">
          {candidates.isLoading ? (
            <div className="flex min-h-20 items-center justify-center gap-2 text-[0.75rem]" style={{ color: 'var(--on-surface-variant)' }}>
              <Loader2 size={14} className="animate-spin" /> Loading options…
            </div>
          ) : candidates.error ? (
            <p className="py-3 text-[0.75rem]" style={{ color: 'var(--error)' }}>Options could not be loaded.</p>
          ) : (
            <div className="max-h-56 space-y-1 overflow-y-auto rounded-lg p-1" style={{ background: 'var(--surface-container-low)' }}>
              {candidates.records.filter((candidate) => candidate.id !== record.id).length === 0 ? (
                <p className="px-3 py-4 text-center text-[0.75rem]" style={{ color: 'var(--on-surface-variant)' }}>No records available.</p>
              ) : candidates.records.filter((candidate) => candidate.id !== record.id).map((candidate) => {
                const checked = selected.includes(candidate.id);
                return (
                  <button
                    key={candidate.id}
                    type="button"
                    onClick={() => toggle({ id: candidate.id, collectionKey: candidate.collectionKey, label: getModuleRecordTitle(candidate, displayCollection) })}
                    className="flex min-h-11 w-full items-center gap-2 rounded-xl px-3 text-left"
                    style={{ background: checked ? 'var(--bg-active)' : 'transparent' }}
                  >
                    <span
                      className="flex h-4 w-4 flex-shrink-0 items-center justify-center rounded"
                      style={{ border: `1px solid ${checked ? 'var(--primary-container)' : 'var(--input-border)'}`, background: checked ? 'var(--accent-fill)' : 'transparent', color: 'var(--on-primary-container)' }}
                    >
                      {checked && <Check size={11} />}
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-[0.75rem] font-medium" style={{ color: 'var(--on-surface)' }}>{getModuleRecordTitle(candidate, displayCollection)}</span>
                      <span className="block truncate text-[0.6875rem]" style={{ color: 'var(--on-surface-variant)' }}>{getModuleRecordSubtitle(candidate, displayCollection) || candidate.id.slice(0, 8)}</span>
                    </span>
                  </button>
                );
              })}
            </div>
          )}
          {heldReason && <ModuleHeldNotice className="mt-2">{`${heldReason} Your choice is still here.`}</ModuleHeldNotice>}
          {replaced && <ModuleHeldNotice className="mt-2">{`${saved.length > 0 ? `Someone else chose ${saved.map((link) => link.label).join(', ')} meanwhile.` : 'Someone else removed this link meanwhile.'} Saving puts your choice in its place.`}</ModuleHeldNotice>}
          {error && <ModuleActionError failure={error} className="mt-2" onRefresh={() => { setError(null); setIntentKey(null); void onSaved(); }} />}
          <div className="mt-3 grid grid-cols-2 gap-2">
            <button
              type="button"
              onClick={() => {
                setIntentKey(null);
                setEditing(false);
              }}
              disabled={busy}
              className="deft-btn deft-btn-secondary"
            >
              <X size={13} /> Cancel
            </button>
            <button
              type="button"
              onClick={() => void save()}
              disabled={busy || candidates.isLoading}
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

function createRelationIntentKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `module-relation-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}
