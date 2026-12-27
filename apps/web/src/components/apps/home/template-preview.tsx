'use client';

import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { Check, Copy, Loader2, X } from 'lucide-react';
import { ModuleIcon } from '@/components/modules/module-primitives';
import { ViewIcon } from '@/components/modules/module-record-explorer';
import { SegmentedTabs, segmentedTabId } from '@/components/segmented-tabs';
import { sampleModuleRecords } from '@/lib/app-template-preview';
import type { AppTemplate } from '@/lib/app-templates';
import { appTemplateQuestions, type AppTemplateQuestion } from '@/lib/app-templates/questions';
import { copyOrShow } from '@/lib/copy-text';
import { MODULE_ACCESS_SENTENCE } from '@/lib/module-describe';
import { normalizeModuleManifest, type ModuleView } from '@/lib/modules';
import { TemplatePreviewRecords } from './template-preview-records';

const muted = { color: 'var(--on-surface-variant)' } as const;
const strong = { color: 'var(--on-surface)' } as const;
const plainTable: ModuleView = { key: 'table', name: 'Table', type: 'table', fields: [], groupBy: null, startField: null, endField: null };

/** One starter, to look at before it is added. It asks the server for nothing; only its Install button does. */
export function TemplatePreview<T extends AppTemplate>({ template, busy, locked, nameFor = (name) => name, onClose, onInstall }: {
  template: T;
  busy: boolean;
  locked: boolean;
  /** The name the app will really get when the person asks for this one. */
  nameFor?: (name: string) => string;
  onClose: () => void;
  onInstall: (name: string, withSamples: boolean) => void;
}) {
  const manifest = useMemo(() => normalizeModuleManifest(template.manifest), [template]);
  const records = useMemo(() => sampleModuleRecords(template, manifest), [template, manifest]);
  const [name, setName] = useState(() => nameFor(template.name));
  const [withSamples, setWithSamples] = useState(true);
  const [collectionKey, setCollectionKey] = useState(manifest.navigation?.defaultCollection ?? manifest.collections[0]!.key);
  const [viewKey, setViewKey] = useState<string | null>(null);
  const id = useId();
  const headingRef = useRef<HTMLHeadingElement>(null);
  useEffect(() => { headingRef.current?.focus(); }, []);

  const collection = manifest.collections.find((item) => item.key === collectionKey) ?? manifest.collections[0]!;
  const found = collection.views.filter((item) => item.type === 'board' || item.type === 'table');
  const views = found.length > 0 ? found : [plainTable];
  const view = views.find((item) => item.key === viewKey) ?? views.find((item) => item.type === 'board') ?? views[0]!;
  // The newest record stands first, as in the installed app.
  const shown = records.filter((record) => record.collectionKey === collection.key).reverse();
  const trimmed = name.trim();
  const givenName = nameFor(trimmed || template.name);
  const questions = appTemplateQuestions(template.key, givenName);

  return (
    <article className="deft-soft-card border-[var(--primary-container)]! p-4 md:p-5" aria-labelledby={`${id}-title`}>
      <div className="flex items-start gap-3">
        <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg" style={{ color: 'var(--primary)', background: 'var(--bg-active)' }}>
          <ModuleIcon token={template.icon} size={20} />
        </span>
        <div className="min-w-0 flex-1">
          <p className="deft-label text-[var(--primary)]">Template preview</p>
          <h3 id={`${id}-title`} ref={headingRef} tabIndex={-1} className="deft-section-title [overflow-wrap:anywhere]" style={{ ...strong, outline: 'none' }}>{template.name}</h3>
          <p className="mt-0.5 text-[0.8125rem] leading-relaxed" style={muted}>{template.description}</p>
        </div>
        <button type="button" onClick={onClose} disabled={busy} aria-label="Back to all starters" className="deft-icon-button shrink-0">
          <X size={15} aria-hidden />
        </button>
      </div>

      <section className="mt-5" aria-labelledby={`${id}-types`}>
        <h4 id={`${id}-types`} className="text-[0.8125rem] font-semibold" style={strong}>Record types</h4>
        <dl className="mt-1.5 space-y-1.5 text-[0.75rem] leading-relaxed">
          {manifest.collections.map((item) => (
            <div key={item.key}>
              <dt className="font-medium" style={strong}>{item.name}</dt>
              <dd style={muted}>{item.fields.map((field) => field.label).join(', ')}</dd>
            </div>
          ))}
        </dl>
      </section>

      <section className="mt-5" aria-labelledby={`${id}-samples`}>
        <h4 id={`${id}-samples`} className="text-[0.8125rem] font-semibold" style={strong}>How it looks with sample records</h4>
        <div className="my-3 flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0 max-w-full">
            <SegmentedTabs label="Record types" panelId={`${id}-panel`} value={collection.key} onChange={(key) => { setCollectionKey(key); setViewKey(null); }}
              items={manifest.collections.map((item) => ({ id: item.key, label: item.name }))} />
          </div>
          {views.length > 1 && (
            <div className="min-w-0 max-w-full">
              <SegmentedTabs label={`${collection.name} views`} value={view.key} onChange={setViewKey}
                items={views.map((item) => ({ id: item.key, label: item.name, icon: <ViewIcon type={item.type} /> }))} />
            </div>
          )}
        </div>
        <div id={`${id}-panel`} role="tabpanel" aria-labelledby={segmentedTabId(`${id}-panel`, collection.key)}>
          {shown.length > 0
            ? <TemplatePreviewRecords key={`${collection.key}:${view.key}`} collection={collection} view={view} records={shown} />
            : <p className="text-[0.75rem]" style={muted}>This starter has no sample records of this type.</p>}
        </div>
      </section>

      <form
        className="mt-5 grid gap-3 border-t border-[var(--ghost-border)] pt-4"
        aria-label={`Install the ${template.name} template`}
        onSubmit={(event) => { event.preventDefault(); if (trimmed && !busy && !locked) onInstall(trimmed, withSamples); }}
      >
        <label htmlFor={`${id}-name`} className="text-[0.75rem] font-medium" style={strong}>
          Name
          <input id={`${id}-name`} value={name} onChange={(event) => setName(event.target.value)} maxLength={80} required className="deft-input mt-1.5 block font-normal" />
        </label>
        {records.length > 0 && (
          <label className="flex min-h-11 items-center gap-2.5 text-[0.8125rem]" style={strong}>
            <input type="checkbox" checked={withSamples} onChange={(event) => setWithSamples(event.target.checked)} className="h-4 w-4 shrink-0" />
            Add the {records.length} sample records. Clear this to start empty.
          </label>
        )}
        <p className="text-[0.75rem] leading-relaxed" style={muted}>{MODULE_ACCESS_SENTENCE} Nothing is installed until you press Install.</p>
        <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
          <button type="button" onClick={onClose} disabled={busy} className="deft-btn deft-btn-secondary">Cancel</button>
          <button type="submit" disabled={busy || locked || !trimmed} className="deft-btn deft-btn-primary whitespace-normal">
            {busy && <Loader2 size={14} className="animate-spin" aria-hidden />} Install {givenName}
          </button>
        </div>
      </form>

      {questions.length > 0 && (
        <section className="mt-5 border-t border-[var(--ghost-border)] pt-4" aria-labelledby={`${id}-ask`}>
          <h4 id={`${id}-ask`} className="text-[0.8125rem] font-semibold" style={strong}>Ask Defty</h4>
          <p className="mt-1 text-[0.75rem] leading-relaxed" style={muted}>
            First install the app and let Defty read it: open Settings, then Apps, and on the app’s card set “Defty and agents” to Read. Defty lists and drafts. It sends nothing.
          </p>
          <ul className="mt-3 space-y-2">
            {questions.map((question) => <Question key={question.label} question={question} />)}
          </ul>
        </section>
      )}
    </article>
  );
}

function Question({ question }: { question: AppTemplateQuestion }) {
  // The text that was copied: once the app is renamed, the button says Copy again.
  const [copied, setCopied] = useState<string | null>(null);
  const done = copied === question.text;
  return (
    <li className="flex flex-col items-start gap-2 rounded-lg p-3 sm:flex-row sm:justify-between sm:gap-4" style={{ background: 'var(--surface-container-low)' }}>
      <div className="min-w-0">
        <p className="text-[0.8125rem] font-medium" style={strong}>{question.label}</p>
        <p className="mt-0.5 text-[0.75rem] leading-relaxed [overflow-wrap:anywhere]" style={muted}>{question.text}</p>
      </div>
      <button type="button" className="deft-btn deft-btn-secondary shrink-0" aria-label={`${done ? 'Copied' : 'Copy the question'}: ${question.label}`}
        onClick={() => { const { text } = question; void copyOrShow(text).then((ok) => setCopied(ok ? text : null)); }}>
        {done ? <Check size={13} aria-hidden /> : <Copy size={13} aria-hidden />} {done ? 'Copied' : 'Copy'}
      </button>
      <span role="status" className="sr-only">{done ? 'Question copied' : ''}</span>
    </li>
  );
}
