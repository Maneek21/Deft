'use client';

import { useEffect, useRef, type JSX, type ReactNode } from 'react';
import { Check } from 'lucide-react';

export function Checkbox({ checked, onChange, label, ariaLabel, disabled, indeterminate, className = '' }: {
  checked: boolean; onChange: (checked: boolean) => void; label?: ReactNode;
  ariaLabel?: string; disabled?: boolean; indeterminate?: boolean; className?: string;
}): JSX.Element {
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => { if (inputRef.current) inputRef.current.indeterminate = !!indeterminate; }, [indeterminate]);
  return <label className={`relative deft-control deft-control-sm inline-flex items-center justify-center gap-2 cursor-pointer ${disabled ? 'pointer-events-none opacity-50' : ''} ${className}`}>
    <input ref={inputRef} type="checkbox" className="peer sr-only" checked={checked} disabled={disabled}
      aria-label={label == null ? ariaLabel : undefined} onChange={event => onChange(event.target.checked)}/>
    <span aria-hidden="true" className="deft-check-box flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded-[5px] border-[1.5px] peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-[var(--primary-container)]"
      style={{ borderColor: checked || indeterminate ? 'var(--primary-container)' : 'var(--input-border)', background: checked || indeterminate ? 'var(--accent-fill)' : 'transparent', color: 'var(--on-primary-container)' }}>
      {/* The tick is always there and grows in when checked (motion 170): a fill that appears needs no new node. */}
      {indeterminate ? <span className="h-[2px] w-[10px] bg-current"/> : <Check size={12} strokeWidth={3} className="deft-check-mark" data-on={checked ? 'true' : 'false'}/>}
    </span>
    {label}
  </label>;
}
