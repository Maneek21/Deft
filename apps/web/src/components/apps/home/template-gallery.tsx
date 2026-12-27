'use client';

import { useId, useState } from 'react';
import { ArrowRight, ChevronDown, LayoutTemplate } from 'lucide-react';
import { ModuleIcon } from '@/components/modules/module-primitives';
import type { AppTemplate } from '@/lib/app-templates';
import { TemplatePreview } from './template-preview';

/**
 * Starters that install in the browser, with no file anywhere: open one to
 * look at it, name it, choose whether to add its sample records, install.
 */
export function TemplateGallery<T extends AppTemplate>({
  templates,
  busy,
  locked = false,
  nameFor,
  onInstall,
}: {
  templates: readonly T[];
  busy: boolean;
  /** True while another action on the page runs, or the app list is loading. */
  locked?: boolean;
  /** The name an app gets when the person asks for this one: another when an app has it already. */
  nameFor?: (name: string) => string;
  /** Resolves true when the app is installed, which closes the preview. */
  onInstall: (template: T, name: string, withSamples: boolean) => Promise<boolean> | void;
}) {
  const [chosen, setChosen] = useState<T | null>(null);
  const [moreOpen, setMoreOpen] = useState(false);
  const moreId = useId();
  if (templates.length === 0) return null;
  const first = templates.filter((template) => template.shelf === 'first');
  const more = templates.filter((template) => template.shelf === 'more');
  // Closing the preview returns focus to the starter it was opened from.
  const close = () => {
    const key = chosen?.key;
    setChosen(null);
    if (key) requestAnimationFrame(() => document.getElementById(`template-${key}`)?.focus());
  };
  const shelf = (items: T[]) => (
    <ul className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3">
      {items.map((template) => <li key={template.key}><StarterCard template={template} disabled={busy || locked} onOpen={() => setChosen(template)} /></li>)}
    </ul>
  );
  return (
    <section aria-labelledby="template-gallery-title">
      <div className="mb-3 flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <h2 id="template-gallery-title" className="deft-section-title flex items-center gap-2" style={{ color: 'var(--on-surface)' }}>
          <LayoutTemplate size={14} aria-hidden style={{ color: 'var(--primary)' }} /> Start from a template
        </h2>
        <p className="text-[0.6875rem]" style={{ color: 'var(--on-surface-variant)' }}>Look first. It installs as your own app, so you can change it later.</p>
      </div>
      {chosen ? (
        <TemplatePreview
          key={chosen.key}
          template={chosen}
          busy={busy}
          locked={locked}
          nameFor={nameFor}
          onClose={close}
          onInstall={(name, withSamples) => { void Promise.resolve(onInstall(chosen, name, withSamples)).then((ok) => { if (ok) setChosen(null); }); }}
        />
      ) : (
        <>
          {shelf(first)}
          {more.length > 0 && (
            <div className="mt-3">
              <h3>
                <button type="button" aria-expanded={moreOpen} aria-controls={moreOpen ? moreId : undefined} onClick={() => setMoreOpen((open) => !open)} className="deft-btn deft-btn-ghost">
                  <ChevronDown size={14} aria-hidden className={`transition-transform motion-reduce:transition-none ${moreOpen ? 'rotate-180' : ''}`} />
                  More starters <span className="deft-count">{more.length}</span>
                </button>
              </h3>
              {moreOpen && <div id={moreId} className="mt-3">{shelf(more)}</div>}
            </div>
          )}
        </>
      )}
    </section>
  );
}

function StarterCard({ template, disabled, onOpen }: { template: AppTemplate; disabled: boolean; onOpen: () => void }) {
  return (
    <button
      id={`template-${template.key}`}
      type="button"
      onClick={onOpen}
      disabled={disabled}
      className="deft-soft-card group flex h-full w-full flex-col p-4 text-left"
      aria-label={`Preview the ${template.name} template`}
    >
      <span className="flex items-center gap-2.5">
        <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg" style={{ color: 'var(--primary)', background: 'var(--bg-active)' }}>
          <ModuleIcon token={template.icon} size={16} />
        </span>
        <span className="min-w-0 flex-1 text-[0.8125rem] font-semibold [overflow-wrap:anywhere]" style={{ color: 'var(--on-surface)' }}>{template.name}</span>
        <ArrowRight size={14} aria-hidden className="shrink-0 opacity-50 transition-transform group-hover:translate-x-0.5" />
      </span>
      <span className="mt-2 text-[0.75rem] leading-relaxed" style={{ color: 'var(--on-surface-variant)' }}>{template.description}</span>
    </button>
  );
}
