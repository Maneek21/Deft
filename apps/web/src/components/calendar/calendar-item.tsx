'use client';

import type { MouseEvent } from 'react';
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
  onClick?: (event: MouseEvent) => void;
}) {
  const tint = overrideTint ?? ITEM_TINTS[type];

  return (
    <button
      type="button"
      onClick={onClick}
      title={time ? `${title}, ${time}` : title}
      className="block w-full min-w-0 rounded-[var(--radius-sm)] px-1.5 py-0.5 text-left text-[11px] leading-4 transition hover:brightness-95"
      style={{ background: tint.bg }}
    >
      {/* A narrow day: the title takes the width. The time and the prep mark are still read out. */}
      <span className="@container block w-full">
        <span className="flex min-w-0 items-center gap-1.5">
          <span aria-hidden="true" className="h-1.5 w-1.5 flex-shrink-0 rounded-full @max-[112px]:hidden" style={{ background: tint.fg }} />
          <span data-item-title="" className="min-w-0 flex-1 truncate" style={{ color: 'var(--on-surface)' }}>
            {title}
          </span>
          {hasBrief && (
            <span role="img" aria-label="Has meeting prep" className="flex-shrink-0 @max-[112px]:sr-only" style={{ color: 'var(--on-surface-variant)' }}>
              <FileText size={11} aria-hidden="true" />
            </span>
          )}
          {time && (
            <span data-item-time="" className="deft-num flex-shrink-0 @max-[112px]:sr-only" style={{ color: 'var(--on-surface-variant)' }}>
              {time}
            </span>
          )}
        </span>
      </span>
    </button>
  );
}
