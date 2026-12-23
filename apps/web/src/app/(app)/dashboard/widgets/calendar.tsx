'use client';
import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import type { WidgetDefinition, WidgetProps } from '../lib/widget-types';
import { useDashboardData } from '../lib/data-provider';
import { HOME_NOTE, HOME_ROW, HOME_ROW_LINK, PriorityTag } from '../lib/shared';
import { StatusMark } from '@/components/status-mark';
import { formatCalendarDayAriaLabel, formatCalendarDayHeading } from '../lib/dashboard-helpers';
import {
  CalTask, CalEvent, CalNote, DayBucket, toDateKey, buildMonthGrid,
  bucketByDay, CAL_DAYS_SHORT, isAllDayEvent, ITEM_COLORS,
} from '@/lib/calendar';
import { dateKeyInUserTimezone } from '@/lib/time';
import { eventKey } from '@/lib/event-repeat';

function CalendarWidget(_props: WidgetProps) {
  const { widgetContext } = useDashboardData();
  const today = dateKeyInUserTimezone(new Date());
  const [month, setMonth] = useState(() => new Date(new Date().getFullYear(), new Date().getMonth(), 1));
  const [calData, setCalData] = useState<{ tasks: CalTask[]; events: CalEvent[]; documents?: CalNote[]; notes?: CalNote[] } | null>(null);
  const [calLoading, setCalLoading] = useState(true);
  const [calError, setCalError] = useState<string | null>(null);
  const [selectedDay, setSelectedDay] = useState<string | null>(null);

  // The month fills the card, so what a pressed day holds is brought into view.
  const dayList = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (selectedDay) dayList.current?.scrollIntoView({ block: 'nearest' });
    // Also when the month arrives after the day was pressed.
  }, [selectedDay, calData]);

  const grid = buildMonthGrid(month);
  const gridFrom = grid[0];
  const gridTo = grid[grid.length - 1];

  useEffect(() => {
    let alive = true;
    const from = new Date(gridFrom); from.setHours(0, 0, 0, 0);
    const to = new Date(gridTo); to.setHours(23, 59, 59, 999);
    setCalLoading(true);
    setCalError(null);
    setCalData(null);
    widgetContext.api.getCalendarResult(from.toISOString(), to.toISOString()).then((res) => {
      if (!alive) return;
      if (res.ok) {
        setCalData(res.data as any);
        setCalError(null);
      } else {
        setCalData(null);
        setCalError(res.error);
      }
      setCalLoading(false);
    });
    return () => { alive = false; };
  }, [gridFrom.getTime(), gridTo.getTime(), widgetContext.api]);

  const dayBuckets = !calLoading && calData ? bucketByDay(calData, { from: gridFrom, to: gridTo }) : new Map<string, DayBucket>();
  const goMonth = (o: number) => { const d = new Date(month); d.setMonth(d.getMonth() + o); setMonth(d); setSelectedDay(null); };
  const selectedBucket = selectedDay ? dayBuckets.get(selectedDay) : null;

  return (
    <div aria-busy={calLoading || undefined}>
      <div className="mb-2.5 flex items-center justify-between">
        <span className="text-[13px] font-semibold text-[var(--on-surface)]">
          {month.toLocaleDateString('en-US', { month: 'long', year: 'numeric' })}
        </span>
        <div className="flex gap-0.5">
          <button type="button" onClick={() => goMonth(-1)} aria-label="Previous month" className="deft-icon-button dash-touch-target">
            <ChevronLeft size={14} />
          </button>
          <button type="button" onClick={() => goMonth(1)} aria-label="Next month" className="deft-icon-button dash-touch-target">
            <ChevronRight size={14} />
          </button>
        </div>
      </div>

      {calLoading && (
        <p role="status" className={HOME_NOTE}>
          Loading calendar…
        </p>
      )}
      {!calLoading && calError && (
        <p role="alert" className={HOME_NOTE}>
          Couldn’t load calendar items.
        </p>
      )}

      <div className="mb-1 grid grid-cols-7">
        {CAL_DAYS_SHORT.map((d, i) => (
          <div key={i} className="py-0.5 text-center text-[11px] font-semibold text-[var(--outline)]">{d}</div>
        ))}
      </div>

      <div className="grid grid-cols-7 gap-[3px]">
        {grid.map((date, i) => {
          const key = toDateKey(date);
          const inMonth = date.getMonth() === month.getMonth();
          const isToday = key === today;
          const isSelected = key === selectedDay;
          const bucket = dayBuckets.get(key);
          const total = bucket ? (bucket.tasks.length + bucket.events.length + bucket.notes.length) : 0;
          return (
            <button
              key={i}
              type="button"
              onClick={() => setSelectedDay(isSelected ? null : key)}
              aria-label={formatCalendarDayAriaLabel(date, total)}
              aria-pressed={isSelected}
              aria-current={isToday ? 'date' : undefined}
              className={`relative flex h-10 flex-col items-center justify-center max-md:h-11 pointer-coarse:h-11 rounded-[var(--radius-md)] border ${isToday ? 'border-[var(--primary-container)]' : 'border-transparent'} ${isSelected ? 'bg-[var(--bg-active)]' : 'hover:bg-[var(--bg-hover)]'}`}
            >
              <span className={`deft-num text-[12px] ${isSelected ? 'underline decoration-2 underline-offset-4 ' : ''}${isToday ? 'font-bold text-[var(--primary)]' : inMonth ? 'font-medium text-[var(--on-surface)]' : 'font-medium text-[var(--outline)]'}`}>
                {date.getDate()}
              </span>
              {total > 0 && (
                <div className="mt-0.5 flex gap-0.5">
                  {bucket!.events.length > 0 && <span className="h-1 w-1 rounded-full" style={{ background: ITEM_COLORS.event }} />}
                  {bucket!.tasks.length > 0 && <span className="h-1 w-1 rounded-full" style={{ background: ITEM_COLORS.task }} />}
                  {bucket!.notes.length > 0 && <span className="h-1 w-1 rounded-full" style={{ background: ITEM_COLORS.note }} />}
                </div>
              )}
            </button>
          );
        })}
      </div>

      {selectedDay && selectedBucket && (selectedBucket.tasks.length + selectedBucket.events.length + selectedBucket.notes.length) > 0 && (
        <div ref={dayList} className="mt-2.5 border-t border-[var(--ghost-border)] pt-2.5">
          <div className="deft-label mb-0.5">
            {formatCalendarDayHeading(selectedDay)}
          </div>
          <div className="flex flex-col">
            {selectedBucket.events.map(e => (
              <div key={eventKey(e)} className={HOME_ROW}>
                <span className="h-1.5 w-1.5 shrink-0 rounded-full" style={{ background: ITEM_COLORS.event }} />
                <span className="deft-label deft-num shrink-0">
                  {isAllDayEvent(e) ? 'All day' : new Date(e.timestamp).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })}
                </span>
                <span className="min-w-0 flex-1 truncate">{e.title}</span>
              </div>
            ))}
            {selectedBucket.tasks.map(t => (
              <Link key={t.id} href={`/tasks?task=${t.project_prefix}-${t.number}`} className={`${HOME_ROW} ${HOME_ROW_LINK}`}>
                <StatusMark status={t.status} size={15} />
                <span className="min-w-0 flex-1 truncate">{t.title}</span>
                <PriorityTag priority={t.priority} />
              </Link>
            ))}
            {selectedBucket.notes.map(n => (
              <Link key={n.id} href={`/notes?id=${encodeURIComponent(n.id)}`} className={`${HOME_ROW} ${HOME_ROW_LINK}`}>
                <span className="h-1.5 w-1.5 shrink-0 rounded-full" style={{ background: ITEM_COLORS.note }} />
                <span className="min-w-0 flex-1 truncate">
                  {n.title || 'Untitled note'}
                </span>
              </Link>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

export const calendarDefinition: WidgetDefinition = {
  apiVersion: 1,
  id: 'deft.calendar',
  title: 'Calendar',
  description: 'Monthly overview of events, tasks, and notes.',
  category: 'calendar',
  defaultSize: { w: 4, h: 6 },
  minSize: { w: 3, h: 5 },
  Component: CalendarWidget,
};
