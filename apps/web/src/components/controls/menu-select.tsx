'use client';

import { useRef, useState, type JSX, type ReactNode } from 'react';
import { ChevronDown } from 'lucide-react';
import { AppMenu, type AppMenuItem } from '../overlay-primitives';

export type MenuSelectOption<T extends string> = {
  value: T; label: string; description?: string; disabled?: boolean;
  /** Options with the same group, next to each other, show under one heading, groups apart by a line. Options without one show as before. */
  group?: string;
};

export function MenuSelect<T extends string>({ value, options, onChange, ariaLabel, disabled, size = 'md', variant = 'field', active, menuWidth, trailing, renderValue, fullWidth }: {
  value: T; options: ReadonlyArray<MenuSelectOption<T>>; onChange: (value: T) => void; ariaLabel: string;
  disabled?: boolean; size?: 'sm' | 'md';
  /** `field` in a form, `flat` in a row or a toolbar, `filter` above a list: the pill, which has one size. */
  variant?: 'field' | 'flat' | 'filter';
  /** For `filter`: it narrows the list now, so it takes the highlight. */
  active?: boolean;
  menuWidth?: number;
  trailing?: { label: string; onSelect: () => void; danger?: boolean };
  renderValue?: (option: MenuSelectOption<T> | undefined) => ReactNode;
  /** As wide as its container (a field in a narrow form), rather than its value. */
  fullWidth?: boolean;
}): JSX.Element {
  const [open, setOpen] = useState(false);
  const anchorRef = useRef<HTMLButtonElement>(null);
  const chosen = options.find(option => option.value === value);
  const items: AppMenuItem[] = options.map((option, index) => {
    const startsGroup = option.group !== undefined && option.group !== options[index - 1]?.group;
    return {
      label: option.label, description: option.description, disabled: option.disabled, checked: option.value === value,
      onSelect: () => { if (!option.disabled && option.value !== value) onChange(option.value); },
      ...(startsGroup ? { groupLabel: option.group, separatorBefore: index > 0 } : {}),
    };
  });
  if (trailing) items.push({ ...trailing, separatorBefore: true });
  // The name carries the chosen value too (WCAG 2.5.3): "Role for Sam Lee: Can edit", not just "Role for Sam Lee".
  const name = chosen?.label ? `${ariaLabel}: ${chosen.label}` : ariaLabel;
  return <>
    <button ref={anchorRef} type="button" aria-haspopup="menu" aria-expanded={open && !disabled} aria-label={name}
      disabled={disabled} onClick={() => setOpen(!open)} data-active={variant === 'filter' && active ? 'true' : undefined}
      title={chosen && chosen.label.length > 24 ? chosen.label : undefined}
      className={variant === 'filter' ? 'deft-pill' : `deft-control ${size === 'sm' ? 'deft-control-sm text-[12.5px]' : 'deft-control-md text-[13px]'}${fullWidth ? ' w-full' : ''} inline-flex max-w-full items-center justify-between gap-2 rounded-[var(--radius-md)] border py-0 pl-[10px] pr-2 text-[var(--on-surface)] ${variant === 'field' ? 'border-[var(--input-border)] bg-[var(--input-bg)] enabled:hover:border-[var(--on-surface-variant)] enabled:active:border-[var(--primary-container)]' : 'border-transparent enabled:hover:bg-[var(--bg-hover)] enabled:active:bg-[var(--surface-container-high)]'} disabled:cursor-not-allowed disabled:border-[var(--outline-variant)] disabled:bg-[var(--surface-container-low)] disabled:text-[var(--outline)]`}>
      {/* 240 px of the value at most; the menu shows all of it. */}
      <span className={`min-w-0 truncate${fullWidth ? '' : ' max-w-60'}`}>{renderValue ? renderValue(chosen) : chosen?.label}</span><ChevronDown size={12} aria-hidden="true" className="shrink-0"/>
    </button>
    <AppMenu open={open && !disabled} onClose={() => setOpen(false)} anchorRef={anchorRef} items={items} width={menuWidth} ariaLabel={ariaLabel}/>
  </>;
}
