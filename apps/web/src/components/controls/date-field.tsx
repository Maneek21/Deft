'use client';

import { useEffect, useRef, useState, type InputHTMLAttributes, type JSX } from 'react';
import { beginsWithYear, LAST_DATE, typedDate, typedWith, yearFirstDate } from '@/lib/typed-date';

type Props = Omit<InputHTMLAttributes<HTMLInputElement>, 'type' | 'value' | 'onChange' | 'onFocus' | 'onBlur' | 'onKeyDown' | 'onPointerDown' | 'max'> & {
  value: string;
  onCommit: (value: string | null) => void;
  /** Also gives a whole date, or null for an emptied field, once no key was pressed for a moment: for a list that follows the typing. */
  live?: boolean;
  /** The typing ended without a date: half of one, or a day that does not exist. The field shows what was there. */
  onUnfinished?: () => void;
};

/** How long after the last key a date counts as typed: the number of a day or a year can still go on before that. */
const TYPED_MS = 700;

/** Whether the field's calendar is open; false in a browser that cannot say. */
const calendarIsOpen = (field: HTMLInputElement): boolean => {
  try { return field.matches(':open'); } catch { return false; }
};

/** What the field holds now: '' for an emptied one, null while it is no whole date. */
const holds = (field: HTMLInputElement): string | null => {
  const text = field.value.trim();
  if (!text) return field.validity.badInput ? null : '';
  const date = yearFirstDate(text);
  return date && date >= '1000' ? date : null;
};

/** The keys that open the calendar: a day chosen in it is not typed. */
const opensCalendar = (event: { key: string; altKey: boolean }): boolean => event.key === ' ' || event.key === 'F4' || (event.altKey && /^Arrow(Up|Down)$/.test(event.key));

/**
 * A date that is saved where it stands. One chosen in the calendar is given at once; one that is typed is given when the
 * typing ends (Enter, or leaving the field), and Escape brings back what was there.
 */
export function DateField({ value, onCommit, live = false, onUnfinished, ...rest }: Props): JSX.Element {
  const [draft, setDraft] = useState<string | null>(null);
  const typing = useRef(false);
  const typed = useRef<string | null>(null);
  // Typed year first: the field is a text field until the typing ends.
  const [asText, setAsText] = useState(false);
  const read = (field: HTMLInputElement) => asText && field.value.trim() ? yearFirstDate(field.value) : typedDate(field);
  /** A date that is given late goes to the field's owner as it is then. */
  const latest = useRef({ value, onCommit });
  useEffect(() => { latest.current = { value, onCommit }; });
  /** With `live`: ends the one waiting time. Every key, press and change in the field starts it anew. */
  const stopWaiting = useRef<((give: boolean) => void) | null>(null);
  const giveSoon = (field: HTMLInputElement) => {
    if (!live) return;
    stopWaiting.current?.(false);
    const stop = (give: boolean) => {
      window.clearTimeout(timer);
      stopWaiting.current = null;
      const date = give ? holds(field) : null;
      if (date !== null && date !== latest.current.value) latest.current.onCommit(date || null);
    };
    // The browser does not say that its calendar closed, nor that Clear in it left the field as empty as it was.
    const timer = window.setTimeout(() => { if (calendarIsOpen(field)) giveSoon(field); else stop(true); }, TYPED_MS);
    stopWaiting.current = stop;
  };
  // The menu around the field can close before the field is left.
  useEffect(() => () => stopWaiting.current?.(true), []);
  const end = (field: HTMLInputElement, date: string | null) => {
    stopWaiting.current?.(false);
    typing.current = false;
    typed.current = null;
    setDraft(null);
    setAsText(false);
    if (date === null) field.value = value;
    else if (date !== value) onCommit(date || null);
  };
  const finish = (field: HTMLInputElement) => {
    const date = read(field);
    end(field, date);
    if (date === null) onUnfinished?.();
  };
  return (
    <input
      {...rest}
      type={asText ? 'text' : 'date'}
      max={LAST_DATE}
      value={draft ?? value}
      onFocus={() => { typed.current = ''; }}
      onPointerDown={(event) => {
        typing.current = false;
        typed.current = '';
        giveSoon(event.currentTarget);
      }}
      onKeyDown={(event) => {
        const field = event.currentTarget;
        giveSoon(field);
        if (event.key === 'Enter') finish(field);
        else if (event.key === 'Escape' && (draft !== null || field.validity.badInput)) {
          // The menu around a live field closes with the same key.
          if (!live) event.stopPropagation();
          end(field, null);
        } else if (!asText && !event.altKey && !event.ctrlKey && !event.metaKey && beginsWithYear(typed.current, event.key)) {
          event.preventDefault();
          setAsText(true);
          setDraft(typed.current + event.key);
        } else if (opensCalendar(event)) typing.current = false;
        else if (/^(\d|Backspace|Delete|ArrowUp|ArrowDown)$/.test(event.key)) typing.current = true;
        typed.current = typedWith(typed.current, event.key);
      }}
      onChange={(event) => {
        const field = event.currentTarget;
        if (!asText && !typing.current) { end(field, typedDate(field)); return; }
        setDraft(field.value);
        giveSoon(field);
      }}
      onBlur={(event) => finish(event.currentTarget)}
    />
  );
}
