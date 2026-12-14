'use client';

import { ITEM_TINTS, type ItemTint } from '@/lib/calendar';
import { FileText } from 'lucide-react';

type ItemType = 'event' | 'task' | 'note' | 'reminder';

export function CalendarItem({
  type, title, time, hasBrief, tint: overrideTint, onClick,
}: {
  type: ItemType;
  title: string;
  time?: string;
  hasBrief?: boolean;
  /** An event's source colours; the other types have their own. */
  tint?: ItemTint;
  onClick?: () => void;
}) {
  const tint = overrideTint ?? ITEM_TINTS[type];

  return (
    <button
      type="button"
      onClick={onClick}
      className="flex w-full min-w-0 items-center gap-1.5 rounded-[var(--radius-sm)] px-1.5 py-0.5 text-left text-[11px] leading-4 transition hover:brightness-95"
      style={{ background: tint.bg }}
    >
      <span aria-hidden="true" className="h-1.5 w-1.5 flex-shrink-0 rounded-full" style={{ background: tint.fg }} />
      <span className="min-w-0 flex-1 truncate" style={{ color: 'var(--on-surface)' }}>
        {title}
      </span>
      {hasBrief && (
        <span role="img" aria-label="Has meeting prep" className="flex-shrink-0" style={{ color: 'var(--on-surface-variant)' }}>
          <FileText size={11} aria-hidden="true" />
        </span>
      )}
      {time && (
        <span className="deft-num flex-shrink-0" style={{ color: 'var(--on-surface-variant)' }}>
          {time}
        </span>
      )}
    </button>
  );
}
