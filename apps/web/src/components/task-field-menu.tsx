'use client';

import { Fragment, useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { Check, ChevronDown } from 'lucide-react';
import { AnchoredOverlay, AppBottomSheet } from './overlay-primitives';

export type TaskFieldOption = {
  label: string;
  icon?: ReactNode;
  /** After the label, such as the Agent tag. */
  after?: ReactNode;
  checked: boolean;
  onSelect: () => void;
  /** Why it cannot be chosen, such as an agent this person may not use. It is greyed out and says so. */
  unavailable?: string;
  /** Starts a named group of options, with a line above it. */
  heading?: string;
};

/**
 * One field of a task (status, priority, who does it): a button that shows the value, named by the group around it, and
 * the choices it opens. On a phone they open as a sheet. The choices are plain buttons, named by their label alone.
 */
export function TaskFieldMenu({ label, value, items, width = 200, className = 'deft-btn deft-btn-secondary deft-btn-sm', groupClassName = '' }: {
  /** Names the field: "Status". */
  label: string;
  /** The chosen value. `show` draws it when words alone are not enough. */
  value: { text: string; show?: ReactNode };
  items: TaskFieldOption[];
  width?: number;
  className?: string;
  /** Places the field. A negative margin belongs here: on the button it would take that much from the value. */
  groupClassName?: string;
}) {
  const [open, setOpen] = useState(false);
  const [isPhone, setIsPhone] = useState(false);
  const anchor = useRef<HTMLButtonElement>(null);
  const close = () => setOpen(false);
  const toggle = () => {
    setIsPhone(window.innerWidth < 768);
    setOpen((current) => !current);
  };
  const options = <Options items={items} onDone={close} />;
  return (
    <div role="group" aria-label={label} className={`inline-flex max-w-full ${groupClassName}`}>
      <button ref={anchor} type="button" aria-haspopup="dialog" aria-expanded={open} onClick={toggle} className={`min-w-0 max-w-full ${className}`}>
        {value.show ?? <span className="min-w-0 truncate">{value.text}</span>}
        <ChevronDown size={12} aria-hidden="true" className="flex-shrink-0 text-[var(--outline)]" />
      </button>
      {isPhone
        ? <AppBottomSheet open={open} onClose={close} title={label} raised>{options}</AppBottomSheet>
        : <AnchoredOverlay open={open} onClose={close} anchorRef={anchor} width={width} align="start" ariaLabel={label}>{options}</AnchoredOverlay>}
    </div>
  );
}

function Options({ items, onDone }: { items: TaskFieldOption[]; onDone: () => void }) {
  const list = useRef<HTMLDivElement>(null);
  // The menu is drawn at the end of the page, so the keyboard is taken there when it opens.
  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      const choices = list.current?.querySelectorAll<HTMLElement>('button:not(:disabled)');
      (list.current?.querySelector<HTMLElement>('[aria-pressed="true"]:not(:disabled)') ?? choices?.[0])?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, []);
  const move = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const choices = [...event.currentTarget.querySelectorAll<HTMLElement>('button:not(:disabled)')];
    const at = choices.indexOf(document.activeElement as HTMLElement);
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? choices.length - 1
      : (at + (event.key === 'ArrowUp' ? -1 : 1) + choices.length) % choices.length;
    choices[next]?.focus();
  };
  return (
    <div ref={list} onKeyDown={move}>
      {items.map((item, index) => (
        <Fragment key={index}>
          {item.heading && <p className="deft-label mt-1 border-t border-[var(--ghost-border)] px-3 pb-1 pt-2">{item.heading}</p>}
          <button
            type="button"
            aria-pressed={item.checked}
            disabled={Boolean(item.unavailable)}
            onClick={() => { onDone(); item.onSelect(); }}
            className={`deft-menu-item mx-1 flex w-[calc(100%-0.5rem)] items-center gap-2.5 px-2.5 py-1.5 text-left text-[13px] ${item.checked ? 'font-semibold text-[var(--on-surface)]' : ''}`}
          >
            {item.icon}
            <span className="min-w-0">
              <span className="block truncate">{item.label}</span>
              {item.unavailable && <span className="block truncate text-[12px] font-normal leading-4">{item.unavailable}</span>}
            </span>
            {item.after}
            {item.checked && <Check size={14} aria-hidden="true" className="ml-auto flex-shrink-0 text-[var(--primary)]" />}
          </button>
        </Fragment>
      ))}
    </div>
  );
}
