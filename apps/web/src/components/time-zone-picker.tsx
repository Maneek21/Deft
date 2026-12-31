'use client';

import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { Check, ChevronDown } from 'lucide-react';
import { findZones, timeZones, zoneLabel, zoneTime } from '@/lib/time-zones';

const FLOATING = 'absolute inset-x-0 top-full z-20 mt-1.5 rounded-[10px] border border-[var(--outline-variant)] bg-[var(--surface-container)] shadow-[var(--shadow-card)]';

/**
 * One time zone out of all of them, found by typing. A combobox over a
 * listbox: the arrow keys move, Enter picks, Escape closes and leaves the
 * choice as it was.
 */
export function TimeZonePicker({ id, value, onChange, disabled = false, describedBy }: {
  id: string;
  value: string;
  onChange: (zone: string) => void;
  disabled?: boolean;
  describedBy?: string;
}) {
  /** What is typed; null while the list is closed and the field shows the choice. */
  const [query, setQuery] = useState<string | null>(null);
  const [active, setActive] = useState(0);
  const listId = useId();
  const listRef = useRef<HTMLUListElement>(null);
  const fieldRef = useRef<HTMLInputElement>(null);
  /** The scroll bar was just pressed, which takes the keyboard from the field. */
  const scrolling = useRef(false);
  const open = query !== null && !disabled;
  // Disabled while the list is open: it closes, and stays closed afterwards.
  if (disabled && query !== null) setQuery(null);
  const zones = useMemo(() => timeZones(value), [value]);
  const found = useMemo(() => (query === null ? [] : findZones(zones, query)), [zones, query]);
  const current = Math.min(active, found.length - 1);
  const listed = open && found.length > 0;

  const show = () => {
    if (open || disabled) return;
    setQuery('');
    setActive(Math.max(0, zones.indexOf(value)));
  };
  const close = () => setQuery(null);
  const search = (text: string) => {
    setQuery(text);
    setActive(0);
  };
  const pick = (zone: string) => {
    onChange(zone);
    close();
  };

  useEffect(() => {
    if (open) listRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [open, current]);

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (!open) show();
      else if (found.length > 0) setActive((current + (event.key === 'ArrowDown' ? 1 : -1) + found.length) % found.length);
    } else if (event.key === 'Enter' && open) {
      event.preventDefault();
      if (found[current]) pick(found[current]);
    } else if (event.key === 'Escape' && open) {
      event.preventDefault();
      event.stopPropagation();
      close();
    }
  };

  return (
    <div className="relative min-w-0">
      <input
        ref={fieldRef}
        id={id}
        role="combobox"
        aria-autocomplete="list"
        aria-expanded={listed}
        aria-controls={listed ? listId : undefined}
        aria-activedescendant={listed ? `${listId}-${current}` : undefined}
        aria-describedby={describedBy}
        autoComplete="off"
        spellCheck={false}
        disabled={disabled}
        value={query ?? zoneLabel(value)}
        placeholder={open ? 'Search for a city or region' : undefined}
        onClick={show}
        onChange={(event) => {
          // The first letter typed over the closed field starts a search of its own.
          // Non-InputEvent dispatches (e.g. programmatic/autofill input events) fall back to event.target.value.
          const native = event.nativeEvent;
          const closedValue = typeof InputEvent !== 'undefined' && native instanceof InputEvent
            ? (native.data ?? '')
            : event.target.value;
          search(open ? event.target.value : closedValue);
        }}
        onPaste={(event) => {
          // So does pasting over it.
          if (open) return;
          event.preventDefault();
          search(event.clipboardData.getData('text/plain').trim());
        }}
        onBlur={() => {
          if (scrolling.current) requestAnimationFrame(() => fieldRef.current?.focus());
          else close();
        }}
        onKeyDown={onKeyDown}
        className="deft-input w-full pr-9"
      />
      <ChevronDown size={14} aria-hidden="true" className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-[var(--on-surface-variant)]" />
      {/* It floats over what follows: closing it must not move the button that is being pressed. */}
      {open && (found.length === 0 ? (
        <p role="status" onClick={(event) => { event.preventDefault(); event.stopPropagation(); }} className={`${FLOATING} px-3 py-2 text-[13px] text-[var(--on-surface-variant)]`}>No time zone matches “{query}”.</p>
      ) : (
        <ul ref={listRef} id={listId} role="listbox" aria-label="Time zones"
          onClick={(event) => { event.preventDefault(); event.stopPropagation(); }}
          // The field keeps the keyboard, so pressing in the list does not close it. The scroll bar is the list itself: stopping that press would stop the drag.
          onMouseDown={(event) => {
            if (event.target !== event.currentTarget) {
              event.preventDefault();
              return;
            }
            scrolling.current = true;
            setTimeout(() => { scrolling.current = false; });
          }}
          className={`${FLOATING} flex max-h-60 flex-col overflow-y-auto p-1 text-[13px] text-[var(--on-surface)]`}>
          {found.map((zone, index) => (
            <li key={zone} id={`${listId}-${index}`} role="option" aria-selected={index === current}
              onClick={(event) => { event.preventDefault(); event.stopPropagation(); pick(zone); }}
              className={`flex min-h-9 flex-shrink-0 cursor-pointer items-center gap-2 rounded-[7px] px-2 pointer-coarse:min-h-11 ${index === current ? 'bg-[var(--surface-container-high)]' : 'hover:bg-[var(--surface-container-low)]'}`}>
              <span className="min-w-0 flex-1 truncate">{zoneLabel(zone)}</span>
              {zone === value && <><Check size={14} aria-hidden="true" className="flex-shrink-0 text-[var(--primary)]" /><span className="sr-only">Current choice</span></>}
            </li>
          ))}
        </ul>
      ))}
    </div>
  );
}

/** The time in a zone, kept up to date. */
export function ZoneTime({ zone }: { zone: string }) {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const timer = setInterval(() => setNow(new Date()), 10_000);
    return () => clearInterval(timer);
  }, []);
  return <>{zoneTime(zone, now)}</>;
}
