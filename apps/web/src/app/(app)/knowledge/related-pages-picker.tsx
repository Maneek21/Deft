'use client';

/**
 * "Related pages" in the create and edit forms of a Knowledge page (170): find a page by its name and add it, see the
 * pages already related, and remove one. The form sends the slugs as `related_slugs`; the server joins the pages with a
 * solid line on the map. On an edit the list replaces the related pages the editor can see.
 */
import { useEffect, useId, useRef, useState } from 'react';
import { Loader2, Plus, X } from 'lucide-react';
import { api } from '@/lib/api';

export type RelatedPage = { slug: string; title: string };

export function RelatedPagesPicker({ value, onChange, excludeSlug }: {
  value: RelatedPage[];
  onChange: (next: RelatedPage[]) => void;
  /** The page being edited: it is not offered as related to itself. */
  excludeSlug?: string;
}) {
  const [query, setQuery] = useState('');
  const [found, setFound] = useState<RelatedPage[]>([]);
  const [state, setState] = useState<'idle' | 'loading' | 'error'>('idle');
  const request = useRef(0);
  const listId = useId();

  useEffect(() => {
    const words = query.trim();
    const mine = ++request.current;
    if (!words) {
      setFound([]);
      setState('idle');
      return;
    }
    setState('loading');
    const timer = window.setTimeout(async () => {
      try {
        const res = await api.get(`/api/wiki?${new URLSearchParams({ q: words, limit: '8' }).toString()}`);
        if (mine !== request.current) return;
        if (!res.ok) { setState('error'); return; }
        const data = await res.json();
        if (mine !== request.current) return;
        setFound((data.pages ?? []).map((p: { slug: string; title: string }) => ({ slug: p.slug, title: p.title })));
        setState('idle');
      } catch {
        if (mine === request.current) setState('error');
      }
    }, 250);
    return () => window.clearTimeout(timer);
  }, [query]);

  const chosen = new Set(value.map((page) => page.slug));
  const offered = found.filter((page) => page.slug !== excludeSlug && !chosen.has(page.slug));

  return (
    <div data-related-pages>
      <span className="deft-label mb-1 block">Related pages (optional)</span>
      {value.length > 0 && (
        <ul className="mb-2 flex flex-wrap gap-1.5" aria-label="Related pages chosen">
          {value.map((page) => (
            <li key={page.slug} className="deft-chip !whitespace-normal [overflow-wrap:anywhere]">
              {page.title}
              <button type="button" onClick={() => onChange(value.filter((other) => other.slug !== page.slug))}
                aria-label={`Remove ${page.title}`} className="deft-icon-button -my-1 -mr-1.5 !h-6 !w-6 pointer-coarse:!h-11 pointer-coarse:!w-11">
                <X size={12} aria-hidden="true" />
              </button>
            </li>
          ))}
        </ul>
      )}
      <input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Find a page to relate..."
        aria-label="Find a related page" aria-controls={listId} className="deft-input" />
      <div id={listId} aria-live="polite">
        {state === 'loading' && (
          <p className="mt-1 flex items-center gap-1.5 text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>
            <Loader2 size={12} className="animate-spin" aria-hidden="true" /> Finding pages
          </p>
        )}
        {state === 'error' && <p role="alert" className="mt-1 text-[12px]" style={{ color: 'var(--error)' }}>Pages could not be found. Try again.</p>}
        {state === 'idle' && query.trim() !== '' && offered.length === 0 && (
          <p className="mt-1 text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>No other page matches.</p>
        )}
        {state === 'idle' && offered.length > 0 && (
          <ul className="deft-soft-card mt-1 divide-y divide-[var(--ghost-border)] overflow-hidden">
            {offered.map((page) => (
              <li key={page.slug}>
                <button type="button" onClick={() => { onChange([...value, page]); setQuery(''); }}
                  className="flex w-full min-h-10 items-center gap-2 px-3 py-2 text-left text-[13px] hover:bg-[var(--bg-hover)] pointer-coarse:min-h-11 focus-visible:[outline-offset:-2px]">
                  <Plus size={12} aria-hidden="true" className="shrink-0" />
                  <span className="min-w-0 [overflow-wrap:anywhere]">Add {page.title}</span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
