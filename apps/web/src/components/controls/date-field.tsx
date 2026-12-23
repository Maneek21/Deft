'use client';

import { useRef, useState, type InputHTMLAttributes, type JSX } from 'react';
import { LAST_DATE, typedDate } from '@/lib/typed-date';

type Props = Omit<InputHTMLAttributes<HTMLInputElement>, 'type' | 'value' | 'onChange' | 'onBlur' | 'onKeyDown' | 'onPointerDown' | 'max'> & {
  value: string;
  onCommit: (value: string | null) => void;
  /** Also gives every whole date on the way, for a list that follows the typing. */
  live?: boolean;
};

/**
 * A date that is saved where it stands. One chosen in the calendar is given at once; one that is typed is given when the
 * typing ends (Enter, or leaving the field), and Escape brings back what was there.
 */
export function DateField({ value, onCommit, live = false, ...rest }: Props): JSX.Element {
  const [draft, setDraft] = useState<string | null>(null);
  const typing = useRef(false);
  const end = (field: HTMLInputElement, date: string | null) => {
    typing.current = false;
    setDraft(null);
    if (date === null) field.value = value;
    else if (date !== value) onCommit(date || null);
  };
  return (
    <input
      {...rest}
      type="date"
      max={LAST_DATE}
      value={draft ?? value}
      onPointerDown={() => { typing.current = false; }}
      onKeyDown={(event) => {
        const field = event.currentTarget;
        if (event.key === 'Enter') end(field, typedDate(field));
        else if (event.key === 'Escape' && !live && (draft !== null || field.validity.badInput)) {
          event.stopPropagation();
          end(field, null);
        } else if (/^(\d|Backspace|Delete|ArrowUp|ArrowDown)$/.test(event.key)) typing.current = !event.altKey;
      }}
      onChange={(event) => {
        const field = event.currentTarget;
        if (!typing.current) { end(field, typedDate(field)); return; }
        setDraft(field.value);
        if (live && field.value >= '1000') onCommit(field.value);
      }}
      onBlur={(event) => end(event.currentTarget, typedDate(event.currentTarget))}
    />
  );
}
