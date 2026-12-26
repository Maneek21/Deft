import { priorityVisual } from '@/lib/task-visuals';

/** P0 to P3: the label always shows beside its colour. */
export function PriorityTag({ priority }: { priority: string }) {
  const visual = priorityVisual(priority);
  return (
    <span className="inline-flex h-[18px] flex-shrink-0 items-center rounded-[var(--radius-sm)] px-1.5 text-[11px] font-semibold leading-none" style={{ background: visual.bg, color: visual.fg }}>
      {visual.label}
    </span>
  );
}
