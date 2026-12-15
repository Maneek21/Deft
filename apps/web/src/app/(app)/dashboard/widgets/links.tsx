'use client';
import { useState } from 'react';
import { Link as LinkIcon, Plus, X as XIcon, ExternalLink } from 'lucide-react';
import type { WidgetDefinition, WidgetProps } from '../lib/widget-types';
import { linkTileLetter } from '../lib/dashboard-helpers';
import { useKeptFocus } from '../lib/use-kept-focus';

type LinkItem = { label: string; url: string };
type LinksConfig = { items: LinkItem[] };

function hostname(url: string): string {
  try { return new URL(url).hostname.replace(/^www\./, ''); }
  catch { return url; }
}

function LinksWidget({ config, onConfigChange }: WidgetProps<LinksConfig>) {
  const items = config?.items ?? [];
  const [adding, setAdding] = useState(false);
  const [label, setLabel] = useState('');
  const [url, setUrl] = useState('');
  // Removing the last link takes its button with it: the keyboard goes to the card's title.
  const keptFocus = useKeptFocus();

  const add = () => {
    if (!label.trim() || !url.trim()) return;
    const u = url.startsWith('http') ? url : `https://${url}`;
    onConfigChange?.({ items: [...items, { label: label.trim(), url: u }] });
    setLabel(''); setUrl(''); setAdding(false);
  };

  const remove = (i: number) => {
    onConfigChange?.({ items: items.filter((_, idx) => idx !== i) });
  };

  return (
    <div {...keptFocus} className="flex flex-col gap-1">
      {items.length === 0 && !adding && (
        <div className="px-1 py-5 text-center text-[13px] leading-[18px] text-[var(--on-surface-variant)]">
          No links yet.<br/>Add URLs you open often.
        </div>
      )}
      {items.map((l, i) => {
        const letter = linkTileLetter(l.label, l.url);
        return (
          <div key={i} className="flex items-center gap-2.5 border-b border-[var(--ghost-border)] py-1.5 last:border-b-0 hover:bg-[var(--bg-hover)]">
            <a href={l.url} target="_blank" rel="noopener noreferrer" onMouseDown={e => e.stopPropagation()}
              className="flex min-w-0 flex-1 items-center gap-2.5 text-[var(--on-surface)] no-underline">
              <span
                aria-hidden="true"
                className={`grid h-[22px] w-[22px] shrink-0 place-items-center rounded-[var(--radius-sm)] text-[11px] font-semibold ${letter ? 'bg-[var(--surface-container-high)] text-[var(--on-surface-variant)]' : 'border border-[var(--ghost-border)] text-[var(--outline)]'}`}
              >
                {letter || <LinkIcon size={11} strokeWidth={2} />}
              </span>
              <div className="min-w-0 flex-1">
                <div className="truncate text-[13px] font-medium">{l.label}</div>
                <div className="truncate text-[11px] text-[var(--on-surface-variant)]">{hostname(l.url)}</div>
              </div>
              <ExternalLink size={12} strokeWidth={1.8} className="shrink-0 text-[var(--outline)]" />
            </a>
            <button
              type="button"
              aria-label={`Remove ${l.label}`}
              onClick={() => remove(i)}
              onMouseDown={e => e.stopPropagation()}
              className="deft-icon-button shrink-0"
            ><XIcon size={13} /></button>
          </div>
        );
      })}

      {adding ? (
        <div className="mt-1 flex flex-col gap-1.5 rounded-[var(--radius-md)] border border-[var(--ghost-border)] bg-[var(--surface-container-low)] p-2">
          <input value={label} onChange={e => setLabel(e.target.value)}
            onMouseDown={e => e.stopPropagation()}
            placeholder="Label (e.g. Docs)"
            className="deft-input" />
          <input value={url} onChange={e => setUrl(e.target.value)}
            onMouseDown={e => e.stopPropagation()}
            placeholder="https://…"
            className="deft-input" />
          <div className="flex justify-end gap-1.5">
            <button type="button" onClick={() => { setAdding(false); setLabel(''); setUrl(''); }}
              onMouseDown={e => e.stopPropagation()} className="deft-btn deft-btn-secondary deft-btn-sm">Cancel</button>
            <button type="button" onClick={add} onMouseDown={e => e.stopPropagation()} className="deft-btn deft-btn-primary deft-btn-sm">Add</button>
          </div>
        </div>
      ) : (
        <button type="button" onClick={() => setAdding(true)} onMouseDown={e => e.stopPropagation()} className="deft-btn deft-btn-ghost mt-1">
          <Plus size={14} strokeWidth={1.8} /> Add link
        </button>
      )}
    </div>
  );
}

export const linksDefinition: WidgetDefinition<LinksConfig> = {
  apiVersion: 1,
  id: 'deft.links',
  title: 'Links',
  description: 'Quick launcher for URLs you open often.',
  icon: LinkIcon,
  category: 'external',
  defaultSize: { w: 3, h: 4 },
  minSize: { w: 2, h: 3 },
  defaultConfig: { items: [] },
  Component: LinksWidget,
};
