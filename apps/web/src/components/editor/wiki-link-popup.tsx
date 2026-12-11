'use client';

import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react';
import { FilePlus2, FileText } from 'lucide-react';
import type { WikiLinkItem } from '@/lib/editor/wiki-link';

export type WikiLinkPopupRef = {
  onKeyDown: (event: KeyboardEvent) => boolean;
};

export type WikiLinkPopupProps = {
  items: WikiLinkItem[];
  query: string;
  loading?: boolean;
  creating?: boolean;
  canCreateSubpage?: boolean;
  error?: string;
  command: (item: WikiLinkItem) => void;
};

const MAX_SUBPAGE_TITLE_LENGTH = 500;

export const WikiLinkPopup = forwardRef<WikiLinkPopupRef, WikiLinkPopupProps>(
  function WikiLinkPopup({ items, query, loading = false, creating = false, canCreateSubpage = true, error, command }, ref) {
    const trimmedQuery = query.trim().slice(0, MAX_SUBPAGE_TITLE_LENGTH);
    const docItems = items.filter((item): item is Extract<WikiLinkItem, { kind: 'doc' }> => item.kind === 'doc');
    const existingCreate = items.find((item): item is Extract<WikiLinkItem, { kind: 'create' }> => item.kind === 'create') ?? null;
    // Always show the "Create sub-page" row once at least one character is typed,
    // without waiting for the search response.
    const createItem = existingCreate
      ?? (canCreateSubpage && trimmedQuery.length > 0 ? { kind: 'create' as const, title: trimmedQuery } : null);
    const effectiveItems: WikiLinkItem[] = createItem ? [...docItems, createItem] : docItems;

    const [index, setIndex] = useState(0);
    const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);
    const selected = Math.min(index, Math.max(0, effectiveItems.length - 1));

    useEffect(() => {
      setIndex(0);
    }, [items, query]);

    useEffect(() => {
      itemRefs.current[selected]?.scrollIntoView({ block: 'nearest' });
    }, [selected]);

    useImperativeHandle(ref, () => ({
      onKeyDown(event: KeyboardEvent) {
        if (event.isComposing) return false;
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          if (effectiveItems.length === 0) return false;
          event.preventDefault();
          setIndex((selected + (event.key === 'ArrowDown' ? 1 : -1) + effectiveItems.length) % effectiveItems.length);
          return true;
        }
        if (event.key === 'Enter' || event.key === 'Tab') {
          if (effectiveItems.length === 0) return false;
          event.preventDefault();
          if (!creating && effectiveItems[selected]) command(effectiveItems[selected]!);
          return true;
        }
        return false;
      },
    }), [effectiveItems, selected, creating, command]);

    return (
      <div
        role="listbox"
        aria-label="Link a document or create a sub-page"
        className="w-[320px] max-w-[calc(100vw-24px)] max-h-[340px] overflow-y-auto rounded-xl border p-1.5 shadow-xl"
        style={{
          background: 'var(--surface-container-low)',
          borderColor: 'var(--outline-variant)',
        }}
      >
        {creating && (
          <div className="px-2.5 py-2 text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>
            Creating sub-page…
          </div>
        )}
        {!creating && loading && (
          <div className="px-2.5 py-2 text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>
            Searching…
          </div>
        )}
        {!creating && error && (
          <div role="alert" className="px-2.5 py-2 text-[12px]" style={{ color: 'var(--danger-text, var(--on-surface-variant))' }}>
            {error}
          </div>
        )}
        {!creating && !loading && !error && docItems.length === 0 && (
          <div className="px-2.5 py-2 text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>
            {trimmedQuery ? 'No matching documents' : 'No recent documents yet — type a title to create a sub-page'}
          </div>
        )}
        {!creating && docItems.length > 0 && (
          <div>
            <div
              className="px-2.5 pb-1 pt-1.5 text-[10px] font-semibold uppercase tracking-wider"
              style={{ color: 'var(--outline)' }}
            >
              {trimmedQuery ? 'Documents' : 'Recent documents'}
            </div>
            {docItems.map((item, i) => {
              const isSelected = selected === i;
              return (
                <button
                  key={item.id}
                  ref={(el) => { itemRefs.current[i] = el; }}
                  type="button"
                  role="option"
                  aria-selected={isSelected}
                  onMouseDown={(e) => e.preventDefault()}
                  onMouseEnter={() => setIndex(i)}
                  onClick={() => command(item)}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[13px] transition-colors"
                  style={{
                    background: isSelected ? 'var(--bg-hover, var(--surface-container-high))' : 'transparent',
                    color: 'var(--on-surface)',
                  }}
                >
                  {item.icon ? (
                    <span aria-hidden className="flex-shrink-0 text-[14px] leading-none">{item.icon}</span>
                  ) : (
                    <FileText size={14} strokeWidth={1.75} aria-hidden className="flex-shrink-0" style={{ color: 'var(--outline)' }} />
                  )}
                  <span className="min-w-0 flex-1 truncate">{item.title}</span>
                </button>
              );
            })}
          </div>
        )}
        {!creating && createItem && (
          <div
            className={docItems.length > 0 || loading ? 'mt-1 border-t pt-1' : ''}
            style={docItems.length > 0 || loading ? { borderColor: 'var(--outline-variant)' } : undefined}
          >
            {(() => {
              const createIdx = docItems.length;
              const isSelected = selected === createIdx;
              return (
                <button
                  key="__create_subpage__"
                  ref={(el) => { itemRefs.current[createIdx] = el; }}
                  type="button"
                  role="option"
                  aria-selected={isSelected}
                  onMouseDown={(e) => e.preventDefault()}
                  onMouseEnter={() => setIndex(createIdx)}
                  onClick={() => command(createItem)}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-[13px] font-medium transition-colors"
                  style={{
                    background: isSelected ? 'var(--bg-hover, var(--surface-container-high))' : 'transparent',
                    color: 'var(--on-surface)',
                  }}
                >
                  <FilePlus2 size={14} strokeWidth={1.75} aria-hidden className="flex-shrink-0" style={{ color: 'var(--accent, var(--on-surface-variant))' }} />
                  <span className="min-w-0 flex-1 truncate">
                    {`Create sub-page “${createItem.title}”`}
                  </span>
                </button>
              );
            })()}
          </div>
        )}
      </div>
    );
  },
);
