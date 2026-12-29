'use client';

import { useEffect, useRef, type ReactNode } from 'react';
import { Download, FileCheck2, Loader2, RefreshCw, X } from 'lucide-react';
import { describeVersionNotHigher } from '@deft/shared/modules';
import type { ModuleManifestPreview, ModuleManifestUploadDecision } from '@/lib/modules';
import { MODULE_ACCESS_SENTENCE } from '@/lib/module-describe';
import { compareVersions } from '@/lib/module-version-bump';

function plural(count: number, one: string, many = `${one}s`) {
  return `${count} ${count === 1 ? one : many}`;
}

/** The confirm step for an uploaded app file, before anything is installed. */
export function ModuleUploadReview({
  preview,
  decision,
  refusal = null,
  stopped = '',
  busy,
  locked = false,
  onCancel,
  onConfirm,
  summary,
}: {
  preview: ModuleManifestPreview;
  decision: ModuleManifestUploadDecision;
  /** Why the server would refuse this update now, or null. */
  refusal?: string | null;
  /** The reminders that this update would stop, as a sentence with a space before it, or nothing. */
  stopped?: string;
  busy: boolean;
  /** True while any other action on the page runs: confirming waits. */
  locked?: boolean;
  onCancel: () => void;
  onConfirm: () => void;
  /** A plain-words description of the file, when one is available. */
  summary?: ReactNode;
}) {
  const upgrade = decision.mode === 'upgrade';
  const headingRef = useRef<HTMLHeadingElement>(null);
  // Also when a refusal takes the Update button away.
  useEffect(() => { headingRef.current?.focus(); }, [refusal]);
  const fromVersion = upgrade ? decision.target.manifest.version : null;
  // The server refuses an update that is not a higher version, so say so here and offer no Update.
  const notHigher = fromVersion !== null && (compareVersions(preview.version, fromVersion) ?? 1) <= 0;
  return (
    <section
      aria-labelledby="app-upload-review-title"
      className="deft-soft-card border-[var(--primary-container)]! p-4 md:p-5"
    >
      <div className="flex items-start gap-3">
        <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg" style={{ color: 'var(--primary)', background: 'var(--bg-active)' }}>
          <FileCheck2 size={18} aria-hidden />
        </span>
        <div className="min-w-0 flex-1">
          <p className="deft-label text-[var(--primary)]">
            {upgrade ? 'Check the update' : 'Check before installing'}
          </p>
          <h2 id="app-upload-review-title" ref={headingRef} tabIndex={-1} className="deft-section-title mt-0.5 [overflow-wrap:anywhere]" style={{ color: 'var(--on-surface)', outline: 'none' }}>
            {preview.name}{' '}
            <span className="font-normal" style={{ color: 'var(--on-surface-variant)' }}>
              {upgrade && fromVersion ? `v${fromVersion} → v${preview.version}` : `v${preview.version}`}
            </span>
          </h2>
        </div>
        <button
          type="button"
          onClick={onCancel}
          disabled={busy}
          aria-label="Cancel this upload"
          className="deft-icon-button shrink-0"
        >
          <X size={15} aria-hidden />
        </button>
      </div>

      <div className="mt-4 space-y-3 md:pl-[52px]">
        {summary ? <fieldset disabled={busy || locked} className="m-0 min-w-0 border-0 p-0">{summary}</fieldset> : (
          <ul className="space-y-1.5" aria-label="Record types in this app">
            {preview.manifest.collections.map((collection) => (
              <li key={collection.key} className="flex items-center justify-between gap-3 rounded-lg px-3 py-2 text-[0.8125rem]" style={{ background: 'var(--surface-container-high)' }}>
                <span className="min-w-0 font-medium [overflow-wrap:anywhere]" style={{ color: 'var(--on-surface)' }}>{collection.name}</span>
                <span className="shrink-0 text-[0.75rem]" style={{ color: 'var(--on-surface-variant)' }}>
                  {plural(collection.fields.length, 'field')} · {plural(collection.views?.length ?? 0, 'view')}
                </span>
              </li>
            ))}
          </ul>
        )}
        {notHigher && fromVersion ? (
          <p role="alert" className="text-[0.8125rem] leading-relaxed" style={{ color: 'var(--error)' }}>
            This file’s version is not higher than the installed one, so it can’t update {decision.target?.manifest.name || preview.name}.{' '}
            {describeVersionNotHigher(fromVersion, preview.version)}
          </p>
        ) : refusal ? (
          <p role="alert" className="whitespace-pre-line text-[0.8125rem] leading-relaxed" style={{ color: 'var(--error)' }}>{refusal}</p>
        ) : (
          <p className="text-[0.75rem] leading-relaxed" style={{ color: 'var(--on-surface-variant)' }}>
            {upgrade
              ? `Every record is kept. Deft tried this update, and everything in the app fits it.${stopped}`
              : `${summary ? '' : `${MODULE_ACCESS_SENTENCE} `}Deft stores only this file: it runs no code and fetches nothing. An owner or admin can turn an app off or delete it later.`}
          </p>
        )}
        <details className="text-[0.75rem]" style={{ color: 'var(--on-surface-variant)' }}>
          <summary className="min-h-11 cursor-pointer py-3 md:min-h-0 md:py-1">File details</summary>
          <dl className="mt-1 grid grid-cols-1 gap-2 sm:grid-cols-2">
            <Detail label="Id" value={preview.moduleId} />
            <Detail label="Slug" value={preview.slug} />
            <Detail label="Digest" value={preview.digest} wide />
          </dl>
        </details>
        <div className="flex flex-col-reverse gap-2 pt-1 sm:flex-row sm:justify-end">
          <button
            type="button"
            onClick={onCancel}
            disabled={busy}
            className="deft-btn deft-btn-secondary"
          >
            Cancel
          </button>
          {notHigher || refusal ? null : (
            <button
              type="button"
              onClick={onConfirm}
              disabled={busy || locked}
              className="deft-btn deft-btn-primary whitespace-normal"
            >
              {busy ? <Loader2 size={14} className="animate-spin" aria-hidden /> : upgrade ? <RefreshCw size={14} aria-hidden /> : <Download size={14} aria-hidden />}
              {upgrade ? `Update to v${preview.version}` : `Install ${preview.name}`}
            </button>
          )}
        </div>
      </div>
    </section>
  );
}

function Detail({ label, value, wide = false }: { label: string; value: string; wide?: boolean }) {
  return (
    <div className={wide ? 'min-w-0 sm:col-span-2' : 'min-w-0'}>
      <dt>{label}</dt>
      <dd className="mt-0.5 break-all" style={{ color: 'var(--on-surface)', fontFamily: 'var(--font-mono)' }}>{value}</dd>
    </div>
  );
}
