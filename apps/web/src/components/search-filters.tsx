'use client';

// The parts of the command palette for its message filters (lib/search-filters.ts).

import { CalendarDays, Hash, Lock, User, X } from 'lucide-react';
import type { FilterChoices } from '@/hooks/use-filter-choices';
import { FILTER_KEYS, FILTER_LABEL, type FilterKey, type FilterSuggestion, type SearchFilter } from '@/lib/search-filters';
import { AIBadge } from './ai-badge';

export const FILTER_CHOICES_ID = 'command-palette-filter-choices';
export const filterChoiceId = (index: number) => `${FILTER_CHOICES_ID}-${index}`;

/** 44 px each way on a phone, as every other button of the palette. */
const TOUCH = 'max-[720px]:h-11 max-[720px]:px-4! pointer-coarse:h-11 pointer-coarse:px-4!';

/** One pill for each filter: a set one removes itself, the others start one. */
export function FilterBar({ filters, onStart, onRemove }: {
  filters: SearchFilter[]; onStart: (key: FilterKey) => void; onRemove: (key: FilterKey) => void;
}) {
  return (
    <div role="group" aria-label="Message filters" className="flex flex-shrink-0 flex-wrap gap-2 px-4 pb-2">
      {FILTER_KEYS.map((key) => {
        const filter = filters.find((one) => one.key === key);
        return filter ? (
          <button
            key={key}
            type="button"
            className={`deft-pill max-w-full ${TOUCH}`}
            style={{ flexShrink: 1 }}
            data-active="true"
            aria-label={`Remove filter ${FILTER_LABEL[key]}: ${filter.label}`}
            onClick={() => onRemove(key)}
            onKeyDown={(event) => {
              if (event.key !== 'Backspace' && event.key !== 'Delete') return;
              event.preventDefault();
              onRemove(key);
            }}
          >
            <span className="truncate">{FILTER_LABEL[key]}: {filter.label}</span>
            <X size={12} strokeWidth={2} aria-hidden="true" />
          </button>
        ) : (
          <button key={key} type="button" className={`deft-pill ${TOUCH}`} aria-label={`Filter messages: ${FILTER_LABEL[key]}`} onClick={() => onStart(key)}>
            {FILTER_LABEL[key]}
          </button>
        );
      })}
    </div>
  );
}

function ChoiceIcon({ kind }: { kind: string }) {
  const Icon = kind === 'day' ? CalendarDays : kind === 'private' ? Lock : kind === 'public' ? Hash : User;
  return <Icon size={14} strokeWidth={1.5} className="flex-shrink-0" style={{ color: 'var(--outline)' }} aria-hidden="true" />;
}

/** What can be chosen for the filter being typed. The search box keeps the focus and names the selected one. */
export function FilterChoiceList({ filterKey, choices, selectedIndex, onSelect, onChoose }: {
  filterKey: FilterKey; choices: FilterChoices; selectedIndex: number; onSelect: (index: number) => void; onChoose: (item: FilterSuggestion) => void;
}) {
  const title = filterKey === 'from' ? 'People' : filterKey === 'in' ? 'Spaces' : FILTER_LABEL[filterKey];
  const { items, message, loading } = choices;
  return (
    <>
      {message && <p role="status" className="px-4 py-2 text-[13px]" style={{ color: 'var(--on-surface-variant)' }}>{message}</p>}
      {loading && items.length === 0 && <p role="status" className="px-4 py-2 text-[13px]" style={{ color: 'var(--outline)' }}>Looking…</p>}
      <div role="listbox" id={FILTER_CHOICES_ID} aria-label={title}>
        {items.map((item, index) => (
          <div
            key={item.id}
            id={filterChoiceId(index)}
            role="option"
            aria-selected={index === selectedIndex}
            data-index={index}
            className="deft-control min-h-9 w-full flex cursor-pointer items-center gap-3 px-4 text-left"
            style={{
              background: index === selectedIndex ? 'var(--bg-hover)' : 'transparent',
              color: 'var(--on-surface)',
              transition: '150ms cubic-bezier(0.16, 1, 0.3, 1)',
            }}
            onMouseEnter={() => onSelect(index)}
            // The focus stays in the search box.
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => onChoose(item)}
          >
            <ChoiceIcon kind={item.kind} />
            <span className="min-w-0 flex-1 truncate text-[13px]">{item.name}</span>
            {item.kind === 'agent' && <AIBadge />}
            {item.detail && <span className="max-w-[55%] truncate text-[11px]" style={{ color: 'var(--outline)' }}>{item.detail}</span>}
          </div>
        ))}
      </div>
    </>
  );
}
