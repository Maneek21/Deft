'use client';

import { useEffect, useState } from 'react';
import { CalendarView } from '@/lib/calendar';
import { ChevronLeft, ChevronRight, Link as LinkIcon, Plus } from 'lucide-react';
import Link from 'next/link';
import { SegmentedTabs } from '@/components/segmented-tabs';
import { PageHeader } from '@/components/page-header';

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
  const narrow = useNarrow();
  return (
    // On the narrowest phones the title may take less room and the tabs less padding, so the header stays two rows.
    <div className="max-[420px]:[&_.basis-60]:basis-40">
    <PageHeader
      title={getTitle(view, anchor, narrow)}
      actions={
        <>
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
        </>
      }
      // The views, and moving through time.
      tabs={
        <div className="flex flex-wrap items-center justify-between gap-1">
          <SegmentedTabs label="Calendar view" items={VIEWS} value={view} onChange={onViewChange} panelId={panelId} className="max-[420px]:[&_.deft-tab]:px-2" />
          <div className="ml-auto flex items-center">
            <button type="button" onClick={onPrev} aria-label="Previous calendar period" title="Previous calendar period" className="deft-icon-button deft-control flex-shrink-0">
              <ChevronLeft size={16} aria-hidden="true" />
            </button>
            <button type="button" onClick={onToday} className="deft-btn deft-btn-secondary deft-control flex-shrink-0 max-[420px]:px-2">
              Today
            </button>
            <button type="button" onClick={onNext} aria-label="Next calendar period" title="Next calendar period" className="deft-icon-button deft-control flex-shrink-0">
              <ChevronRight size={16} aria-hidden="true" />
            </button>
          </div>
        </div>
      }
    />
    </div>
  );
}

/** A phone's width: the day's title is written short there. */
function useNarrow(): boolean {
  const [narrow, setNarrow] = useState(false);
  useEffect(() => {
    const query = window.matchMedia?.('(max-width: 767px)');
    if (!query) return;
    const update = () => setNarrow(query.matches);
    update();
    query.addEventListener?.('change', update);
    return () => query.removeEventListener?.('change', update);
  }, []);
  return narrow;
}

export function getTitle(view: CalendarView, anchor: Date, narrow: boolean): string {
  if (view === 'month') {
    return anchor.toLocaleDateString('en-US', { month: 'long', year: 'numeric' });
  }
  if (view === 'week') {
    const sun = new Date(anchor);
    sun.setDate(sun.getDate() - sun.getDay());
    const sat = new Date(sun);
    sat.setDate(sat.getDate() + 6);
    const opts: Intl.DateTimeFormatOptions = { month: 'short', day: 'numeric' };
    // A week across two years names each year beside its own day.
    const startYear = sun.getFullYear() !== sat.getFullYear() ? `, ${sun.getFullYear()}` : '';
    return `${sun.toLocaleDateString('en-US', opts)}${startYear} – ${sat.toLocaleDateString('en-US', opts)}, ${sat.getFullYear()}`;
  }
  // day
  return anchor.toLocaleDateString('en-US', narrow
    ? { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' }
    : { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });
}
