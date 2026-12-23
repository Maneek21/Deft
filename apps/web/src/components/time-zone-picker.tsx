'use client';

import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { Check } from 'lucide-react';
import { findZones, timeZones, zoneLabel, zoneTime } from '@/lib/time-zones';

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
  const open = query !== null;
  const zones = useMemo(() => timeZones(value), [value]);
  const found = useMemo(() => (query === null ? [] : findZones(zones, query)), [zones, query]);
  const current = Math.min(active, found.length - 1);

  const show = () => {
    if (open || disabled) return;
    setQuery('');
    setActive(Math.max(0, zones.indexOf(value)));
  };
  const close = () => setQuery(null);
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
    <div className="flex min-w-0 flex-col gap-1.5">
      <input
        id={id}
        role="combobox"
        aria-autocomplete="list"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-activedescendant={open && found.length > 0 ? `${listId}-${current}` : undefined}
        aria-describedby={describedBy}
        autoComplete="off"
        spellCheck={false}
        disabled={disabled}
        value={query ?? zoneLabel(value)}
        placeholder={open ? 'Search for a city or region' : undefined}
        onClick={show}
        onChange={(event) => {
          // The first letter typed over the closed field starts a search of its own.
          const typed = open ? event.target.value : (event.nativeEvent as InputEvent).data ?? '';
          setQuery(typed);
          setActive(0);
        }}
        onBlur={close}
        onKeyDown={onKeyDown}
        className="deft-input w-full"
      />
      {open && (found.length === 0 ? (
        <p role="status" className="px-1 text-[13px] text-[var(--on-surface-variant)]">No time zone matches “{query}”.</p>
      ) : (
        <ul ref={listRef} id={listId} role="listbox" aria-label="Time zones"
          // The field keeps the keyboard, so pressing in the list does not close it.
          onMouseDown={(event) => event.preventDefault()}
          className="flex max-h-60 min-w-0 flex-col overflow-y-auto rounded-[10px] border border-[var(--outline-variant)] bg-[var(--surface-container)] p-1 text-[13px] text-[var(--on-surface)]">
          {found.map((zone, index) => (
            <li key={zone} id={`${listId}-${index}`} role="option" aria-selected={index === current} onClick={() => pick(zone)}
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
