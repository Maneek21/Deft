'use client';

import { CalendarView } from '@/lib/calendar';
import { ChevronLeft, ChevronRight, Link as LinkIcon, Plus } from 'lucide-react';
import Link from 'next/link';
import { SegmentedTabs } from '@/components/segmented-tabs';

const VIEWS: { id: CalendarView; label: string }[] = [
  { id: 'month', label: 'Month' },
  { id: 'week', label: 'Week' },
  { id: 'day', label: 'Day' },
];

export function CalendarHeader({
  view, anchor, onPrev, onNext, onToday, onViewChange, onNewEvent, panelId,
}: {
  view: CalendarView;
  anchor: Date;
  onPrev: () => void;
  onNext: () => void;
  onToday: () => void;
  onViewChange: (v: CalendarView) => void;
  onNewEvent?: () => void;
  /** The id of the element that holds the open view. */
  panelId?: string;
}) {
  const title = getTitle(view, anchor);

  return (
    <div className="flex flex-col gap-2 px-1 pb-3">
      {/* The period and what can be done */}
      <div className="flex items-center justify-between gap-3">
        <h1 className="deft-page-title min-w-0 flex-1 break-words" style={{ color: 'var(--on-surface)' }}>
          {title}
        </h1>
        <div className="flex flex-shrink-0 items-center gap-2">
          <Link href="/settings/calendar" className="deft-btn deft-btn-secondary hidden md:inline-flex">
            <LinkIcon size={13} aria-hidden="true" />
            Calendar feeds
          </Link>
          {onNewEvent && (
            <button type="button" onClick={onNewEvent} className="deft-btn deft-btn-primary deft-control">
              <Plus size={14} aria-hidden="true" />
              <span className="hidden sm:inline">New event</span>
              <span className="sm:hidden">New</span>
            </button>
          )}
        </div>
      </div>

      {/* The views, and moving through time */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <SegmentedTabs label="Calendar view" items={VIEWS} value={view} onChange={onViewChange} panelId={panelId} />
        <div className="ml-auto flex items-center gap-1">
          <button type="button" onClick={onPrev} aria-label="Previous calendar period" title="Previous calendar period" className="deft-icon-button deft-control flex-shrink-0">
            <ChevronLeft size={16} aria-hidden="true" />
          </button>
          <button type="button" onClick={onToday} className="deft-btn deft-btn-secondary deft-control flex-shrink-0">
            Today
          </button>
          <button type="button" onClick={onNext} aria-label="Next calendar period" title="Next calendar period" className="deft-icon-button deft-control flex-shrink-0">
            <ChevronRight size={16} aria-hidden="true" />
          </button>
        </div>
      </div>
    </div>
  );
}

function getTitle(view: CalendarView, anchor: Date): string {
  if (view === 'month') {
    return anchor.toLocaleDateString('en-US', { month: 'long', year: 'numeric' });
  }
  if (view === 'week') {
    const sun = new Date(anchor);
    sun.setDate(sun.getDate() - sun.getDay());
    const sat = new Date(sun);
    sat.setDate(sat.getDate() + 6);
    const opts: Intl.DateTimeFormatOptions = { month: 'short', day: 'numeric' };
    const yearSuffix = sun.getFullYear() !== sat.getFullYear()
      ? `, ${sat.getFullYear()}`
      : '';
    return `${sun.toLocaleDateString('en-US', opts)} – ${sat.toLocaleDateString('en-US', opts)}${yearSuffix}, ${sat.getFullYear()}`;
  }
  // day
  return anchor.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });
}
