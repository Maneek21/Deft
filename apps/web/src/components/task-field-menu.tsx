'use client';

import { useRef, useState, type ReactNode } from 'react';
import { ChevronDown } from 'lucide-react';
import { AppMenu, type AppMenuItem } from './overlay-primitives';

/** One field of a task (status, priority, who does it) as a button that shows the value and opens the shared menu. */
export function TaskFieldMenu({ label, value, items, width = 200, className = 'deft-btn deft-btn-secondary deft-btn-sm', chevron = true, disabled }: {
  /** Names the field: "Status: To do". */
  label: string;
  /** The chosen value in words, for the button's name. */
  value: { text: string; show?: ReactNode };
  items: AppMenuItem[];
  width?: number;
  className?: string;
  chevron?: boolean;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLButtonElement>(null);
  return (
    <>
      <button
        ref={anchor}
        type="button"
        disabled={disabled}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={value.text === label ? label : `${label}: ${value.text}`}
        onClick={() => setOpen((current) => !current)}
        className={`max-w-full ${className}`}
      >
        {value.show ?? <span className="min-w-0 truncate">{value.text}</span>}
        {chevron && <ChevronDown size={12} aria-hidden="true" className="flex-shrink-0" />}
      </button>
      <AppMenu open={open && !disabled} onClose={() => setOpen(false)} anchorRef={anchor} items={items} width={width} ariaLabel={label} />
    </>
  );
}
