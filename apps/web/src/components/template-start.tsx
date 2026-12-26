'use client';

import { useId } from 'react';
import { applySummary, type TaskTemplate } from '@/lib/task-templates';

/** The start date of a template about to be applied, and what will come of it. */
export function TemplateStart({ template, start, onChange, disabled }: {
  template: TaskTemplate; start: string; onChange: (start: string) => void; disabled?: boolean;
}) {
  const id = useId();
  return (
    <div className="flex flex-wrap items-end gap-x-3 gap-y-2">
      <label className="block">
        <span className="deft-label mb-1 block">Start date</span>
        <input type="date" required min="1900-01-01" max="2200-12-31" value={start} disabled={disabled} onChange={(event) => onChange(event.target.value)} aria-describedby={id} className="deft-input deft-num w-[160px]" />
      </label>
      <p id={id} aria-live="polite" className="min-w-0 flex-1 basis-[180px] pb-2 text-[13px] leading-5 text-[var(--on-surface-variant)]">
        {start ? applySummary(template.tasks, start) : 'Choose a start date.'}
      </p>
    </div>
  );
}
