'use client';

import type { JSX, ReactNode } from 'react';

export type Choice<T extends string> = { value: T; label: string; description: string; badge?: string };
/**
 * Radio cards. `status` ("Saving…", "Saved") shows on the chosen card, but
 * outside its `<label>`, so it never becomes part of the radio's name (final
 * review M6): each card carries a persistent polite live region, empty unless
 * that card is chosen, so a change of status is announced.
 */
export function ChoiceList<T extends string>({ name, ariaLabel, value, options, onChange, disabled, status }: {
  name: string; ariaLabel: string; value: T | undefined; options: ReadonlyArray<Choice<T>>;
  onChange: (value: T) => void; disabled?: boolean; status?: ReactNode;
}): JSX.Element {
  return <div role="radiogroup" aria-label={ariaLabel} className="flex flex-col gap-2">
    {options.map(option => {
      const chosen = value === option.value;
      return <div key={option.value} className="relative min-w-0">
        <label className={`flex min-h-[64px] items-center gap-3 rounded-xl border px-[14px] py-[13px] ${disabled ? 'cursor-not-allowed opacity-50' : 'cursor-pointer'}`}
          style={{ borderColor: chosen ? 'var(--primary-container)' : 'var(--outline-variant)', background: chosen ? 'color-mix(in srgb, var(--primary-container) 9%, var(--surface-container-low))' : 'var(--surface-container-low)', paddingRight: chosen && status ? 96 : undefined }}>
          <input type="radio" className="peer sr-only" name={name} value={option.value} checked={chosen} disabled={disabled} onChange={() => onChange(option.value)}/>
          <span aria-hidden="true" className="deft-check-box flex h-5 w-5 shrink-0 items-center justify-center rounded-full border peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-[var(--primary-container)]" style={{ borderColor: chosen ? 'var(--primary-container)' : 'var(--outline)' }}>
            {/* The dot is always there and grows in when chosen (motion 170), as a checkbox's tick does. */}
            <span className="deft-check-mark h-[10px] w-[10px] rounded-full bg-[var(--primary-container)]" data-on={chosen ? 'true' : 'false'}/>
          </span>
          <span className="min-w-0 flex-1">
            <span className="flex flex-wrap items-center gap-2 text-[13.5px] font-semibold text-[var(--on-surface)]">{option.label}
              {option.badge && <span className="rounded-full bg-[color-mix(in_srgb,var(--primary)_10%,var(--surface))] px-2 py-0.5 text-[11px] font-medium text-[var(--primary)]">{option.badge}</span>}
            </span>
            <span className="block text-[12.5px] text-[var(--on-surface-variant)]">{option.description}</span>
          </span>
        </label>
        <span role="status" aria-live="polite" data-choice-status={option.value}
          className="pointer-events-none absolute right-[14px] top-1/2 flex -translate-y-1/2 items-center">
          {chosen ? status : null}
        </span>
      </div>;
    })}
  </div>;
}
