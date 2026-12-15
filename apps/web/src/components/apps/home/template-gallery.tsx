'use client';

import { useId, useState } from 'react';
import { ArrowRight, LayoutTemplate, Loader2, X } from 'lucide-react';
import { ModuleIcon } from '@/components/modules/module-primitives';

export type GalleryTemplate = { key: string; name: string; description: string; icon: string };

/**
 * Starters that install in the browser, with no file anywhere: pick one, name
 * it, choose whether to add sample records, install.
 */
export function TemplateGallery<T extends GalleryTemplate>({
  templates,
  busy,
  locked = false,
  onInstall,
}: {
  templates: readonly T[];
  busy: boolean;
  /** True while another action on the page runs, or the app list is loading. */
  locked?: boolean;
  /** Resolves true when the app is installed, which closes the form. */
  onInstall: (template: T, name: string, withSamples: boolean) => Promise<boolean> | void;
}) {
  const [chosen, setChosen] = useState<T | null>(null);
  const [name, setName] = useState('');
  const [withSamples, setWithSamples] = useState(true);
  const nameId = useId();
  if (templates.length === 0) return null;
  const choose = (template: T) => { setChosen(template); setName(template.name); setWithSamples(true); };
  // Closing the form returns focus to the template it was opened from.
  const close = () => {
    const key = chosen?.key;
    setChosen(null);
    if (key) requestAnimationFrame(() => document.getElementById(`template-${key}`)?.focus());
  };
  const trimmed = name.trim();
  return (
    <section aria-labelledby="template-gallery-title">
      <div className="mb-3 flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <h2 id="template-gallery-title" className="deft-section-title flex items-center gap-2" style={{ color: 'var(--on-surface)' }}>
          <LayoutTemplate size={14} aria-hidden style={{ color: 'var(--primary)' }} /> Start from a template
        </h2>
        <p className="text-[0.6875rem]" style={{ color: 'var(--on-surface-variant)' }}>Installs as your own app, so you can change it later.</p>
      </div>
      {chosen ? (
        <form
          className="deft-soft-card border-[var(--primary-container)]! p-4 md:p-5"
          onSubmit={(event) => { event.preventDefault(); if (!trimmed) return; void Promise.resolve(onInstall(chosen, trimmed, withSamples)).then((ok) => { if (ok) setChosen(null); }); }}
          aria-label={`Install the ${chosen.name} template`}
        >
          <div className="flex items-start gap-3">
            <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg" style={{ color: 'var(--primary)', background: 'var(--bg-active)' }}>
              <ModuleIcon token={chosen.icon} size={20} />
            </span>
            <div className="min-w-0 flex-1">
              <p className="deft-label text-[var(--primary)]">Template</p>
              <h3 className="deft-section-title [overflow-wrap:anywhere]" style={{ color: 'var(--on-surface)' }}>{chosen.name}</h3>
              <p className="mt-0.5 text-[0.75rem]" style={{ color: 'var(--on-surface-variant)' }}>{chosen.description}</p>
            </div>
            <button type="button" onClick={close} disabled={busy} aria-label="Choose a different template" className="deft-icon-button shrink-0">
              <X size={15} aria-hidden />
            </button>
          </div>
          <div className="mt-4 grid gap-3 md:pl-[52px]">
            <label htmlFor={nameId} className="text-[0.75rem] font-medium" style={{ color: 'var(--on-surface)' }}>
              Name
              <input
                id={nameId}
                value={name}
                onChange={(event) => setName(event.target.value)}
                maxLength={80}
                required
                autoFocus
                className="deft-input mt-1.5 block font-normal"
              />
            </label>
            <label className="flex min-h-11 items-center gap-2.5 text-[0.8125rem]" style={{ color: 'var(--on-surface)' }}>
              <input type="checkbox" checked={withSamples} onChange={(event) => setWithSamples(event.target.checked)} className="h-4 w-4" />
              Add a few sample records so you can see how it works
            </label>
            <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
              <button type="button" onClick={close} disabled={busy} className="deft-btn deft-btn-secondary">Cancel</button>
              <button type="submit" disabled={busy || locked || !trimmed} className="deft-btn deft-btn-primary whitespace-normal">
                {busy && <Loader2 size={14} className="animate-spin" aria-hidden />} Install {trimmed || chosen.name}
              </button>
            </div>
          </div>
        </form>
      ) : (
        <ul className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
          {templates.map((template) => (
            <li key={template.key}>
              <button
                id={`template-${template.key}`}
                type="button"
                onClick={() => choose(template)}
                disabled={busy || locked}
                className="deft-soft-card group flex h-full w-full flex-col p-4 text-left"
                aria-label={`Use the ${template.name} template`}
              >
                <span className="flex items-center gap-2.5">
                  <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg" style={{ color: 'var(--primary)', background: 'var(--bg-active)' }}>
                    <ModuleIcon token={template.icon} size={16} />
                  </span>
                  <span className="min-w-0 flex-1 text-[0.8125rem] font-semibold [overflow-wrap:anywhere]" style={{ color: 'var(--on-surface)' }}>{template.name}</span>
                  <ArrowRight size={14} aria-hidden className="shrink-0 opacity-50 transition-transform group-hover:translate-x-0.5" />
                </span>
                <span className="mt-2 line-clamp-2 text-[0.75rem] leading-relaxed" style={{ color: 'var(--on-surface-variant)' }}>{template.description}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
