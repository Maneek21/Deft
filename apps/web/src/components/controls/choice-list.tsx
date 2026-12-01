'use client';

import type { JSX, ReactNode } from 'react';

export type Choice<T extends string> = { value: T; label: string; description: string; badge?: string };
export function ChoiceList<T extends string>({ name, ariaLabel, value, options, onChange, disabled, status }: {
  name: string; ariaLabel: string; value: T | undefined; options: ReadonlyArray<Choice<T>>;
  onChange: (value: T) => void; disabled?: boolean; status?: ReactNode;
}): JSX.Element {
  return <div role="radiogroup" aria-label={ariaLabel} className="flex flex-col gap-2">
    {options.map(option => <label key={option.value} className={`flex min-h-[64px] items-center gap-3 rounded-xl border px-[14px] py-[13px] ${disabled ? 'cursor-not-allowed opacity-50' : 'cursor-pointer'}`}
      style={{ borderColor: value === option.value ? 'var(--primary-container)' : 'var(--outline-variant)', background: value === option.value ? 'color-mix(in srgb, var(--primary-container) 9%, var(--surface-container-low))' : 'var(--surface-container-low)' }}>
      <input type="radio" className="peer sr-only" name={name} value={option.value} checked={value === option.value} disabled={disabled} onChange={() => onChange(option.value)}/>
      <span aria-hidden="true" className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full border peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-[var(--primary-container)]" style={{ borderColor: value === option.value ? 'var(--primary-container)' : 'var(--outline)' }}>
        {value === option.value && <span className="h-[10px] w-[10px] rounded-full bg-[var(--primary-container)]"/>}
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex flex-wrap items-center gap-2 text-[13.5px] font-semibold text-[var(--on-surface)]">{option.label}
          {option.badge && <span className="rounded-full bg-[color-mix(in_srgb,var(--primary)_12%,transparent)] px-2 py-0.5 text-[11px] font-medium text-[var(--primary)]">{option.badge}</span>}
        </span>
        <span className="block text-[12.5px] text-[var(--on-surface-variant)]">{option.description}</span>
      </span>
      {value === option.value && status}
    </label>)}
  </div>;
}
