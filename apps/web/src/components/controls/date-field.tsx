'use client';

import { useEffect, useRef, useState, type InputHTMLAttributes, type JSX } from 'react';
import { beginsWithYear, LAST_DATE, typedDate, typedWith, yearFirstDate } from '@/lib/typed-date';

type Props = Omit<InputHTMLAttributes<HTMLInputElement>, 'type' | 'value' | 'onChange' | 'onFocus' | 'onBlur' | 'onKeyDown' | 'onPointerDown' | 'max'> & {
  value: string;
  onCommit: (value: string | null) => void;
  /** Also gives a whole date once no key was pressed for a moment, for a list that follows the typing. */
  live?: boolean;
  /** The typing ended without a date: half of one, or a day that does not exist. The field shows what was there. */
  onUnfinished?: () => void;
};

/** How long after the last key a date counts as typed: the number of a day or a year can still go on before that. */
const TYPED_MS = 700;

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
  /** With `live`: the whole date that waits for the next key, and what gives it. */
  const waiting = useRef<{ timer: number; give: () => void } | null>(null);
  const stopWaiting = () => {
    if (waiting.current) window.clearTimeout(waiting.current.timer);
    waiting.current = null;
  };
  const giveSoon = (date: string | null) => {
    stopWaiting();
    if (!date || date === value) return;
    const give = () => { waiting.current = null; onCommit(date); };
    waiting.current = { timer: window.setTimeout(give, TYPED_MS), give };
  };
  // The menu around the field can close before the field is left.
  useEffect(() => () => {
    const last = waiting.current;
    stopWaiting();
    last?.give();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const end = (field: HTMLInputElement, date: string | null) => {
    stopWaiting();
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
      onPointerDown={() => {
        typing.current = false;
        typed.current = '';
      }}
      onKeyDown={(event) => {
        const field = event.currentTarget;
        if (event.key === 'Enter') finish(field);
        else if (event.key === 'Escape' && !live && (draft !== null || field.validity.badInput)) {
          event.stopPropagation();
          end(field, null);
        } else if (!asText && !event.altKey && !event.ctrlKey && !event.metaKey && beginsWithYear(typed.current, event.key)) {
          event.preventDefault();
          setAsText(true);
          setDraft(typed.current + event.key);
        } else if (/^(\d|Backspace|Delete|ArrowUp|ArrowDown)$/.test(event.key)) typing.current = !event.altKey;
        typed.current = typedWith(typed.current, event.key);
      }}
      onChange={(event) => {
        const field = event.currentTarget;
        if (asText) {
          setDraft(field.value);
          if (live) giveSoon(field.value.trim().length === 10 ? yearFirstDate(field.value) : null);
          return;
        }
        if (!typing.current) { end(field, typedDate(field)); return; }
        setDraft(field.value);
        if (live) giveSoon(field.value >= '1000' ? field.value : null);
      }}
      onBlur={(event) => finish(event.currentTarget)}
    />
  );
}
