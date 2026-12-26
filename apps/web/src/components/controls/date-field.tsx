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
  /** What the field holds now: '' for an emptied one, null while it is no whole date. */
  const holds = (field: HTMLInputElement): string | null => {
    const text = field.value.trim();
    if (!text) return field.validity.badInput ? null : '';
    if (asText) return text.length === 10 ? yearFirstDate(text) : null;
    return text >= '1000' ? text : null;
  };
  const read = (field: HTMLInputElement) => asText && field.value.trim() ? yearFirstDate(field.value) : typedDate(field);
  /** A date that is given late goes to the field's owner as it is then. */
  const commit = useRef(onCommit);
  useEffect(() => { commit.current = onCommit; });
  /** With `live`: the whole date that waits for the next key, and what gives it. */
  const waiting = useRef<{ timer: number; give: () => void } | null>(null);
  const stopWaiting = () => {
    if (waiting.current) window.clearTimeout(waiting.current.timer);
    waiting.current = null;
  };
  /** The person goes on in the field: what waits is given only if the field goes, or once it is counted anew. */
  const pauseWaiting = () => { if (waiting.current) window.clearTimeout(waiting.current.timer); };
  /** Counts anew from what the field holds. */
  const giveSoon = (field: HTMLInputElement) => {
    stopWaiting();
    const date = holds(field);
    if (date === null || date === value) return;
    const give = () => { waiting.current = null; commit.current(date || null); };
    waiting.current = { timer: window.setTimeout(give, TYPED_MS), give };
  };
  const calendar = useRef<number>(undefined);
  // The menu around the field can close before the field is left.
  useEffect(() => () => {
    window.clearInterval(calendar.current);
    const last = waiting.current;
    stopWaiting();
    last?.give();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const end = (field: HTMLInputElement, date: string | null) => {
    stopWaiting();
    window.clearInterval(calendar.current);
    typing.current = false;
    typed.current = null;
    setDraft(null);
    setAsText(false);
    if (date === null) field.value = value;
    else if (date !== value) commit.current(date || null);
  };
  /** The browser says nothing when Clear leaves the field as empty as it was, or takes half of a date away. */
  const followCalendar = (field: HTMLInputElement) => {
    typing.current = false;
    pauseWaiting();
    window.clearInterval(calendar.current);
    let open = false;
    calendar.current = window.setInterval(() => {
      const closed = open && !calendarIsOpen(field);
      open = calendarIsOpen(field);
      if (!closed) return;
      window.clearInterval(calendar.current);
      if (holds(field) === '') end(field, '');
    }, 50);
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
        followCalendar(event.currentTarget);
        typed.current = '';
      }}
      onKeyDown={(event) => {
        const field = event.currentTarget;
        if (event.key === 'Enter') finish(field);
        else if (event.key === 'Escape' && (draft !== null || field.validity.badInput)) {
          // The menu around a live field closes with the same key.
          if (!live) event.stopPropagation();
          end(field, null);
        } else if (!asText && !event.altKey && !event.ctrlKey && !event.metaKey && beginsWithYear(typed.current, event.key)) {
          event.preventDefault();
          stopWaiting();
          setAsText(true);
          setDraft(typed.current + event.key);
        } else if (event.altKey && /^Arrow(Up|Down)$/.test(event.key)) followCalendar(field);
        else {
          pauseWaiting();
          if (/^(\d|Backspace|Delete|ArrowUp|ArrowDown)$/.test(event.key)) typing.current = true;
        }
        typed.current = typedWith(typed.current, event.key);
      }}
      // Also when the last part of a half-emptied date goes: the browser says nothing then.
      onKeyUp={(event) => { if (live && typing.current) giveSoon(event.currentTarget); }}
      onChange={(event) => {
        const field = event.currentTarget;
        if (asText) {
          setDraft(field.value);
          if (live) giveSoon(field);
          return;
        }
        if (!typing.current) { end(field, typedDate(field)); return; }
        setDraft(field.value);
        if (live) giveSoon(field);
      }}
      onBlur={(event) => finish(event.currentTarget)}
    />
  );
}
