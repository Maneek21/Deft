'use client';

import { useState, useEffect, useCallback, useRef } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { api } from '@/lib/api';
import { onConnectionReturn } from '@/lib/connection-return';
import { getSocket } from '@/lib/socket';
import { createCoalescedRefetch, taskEventTouches, type TaskEventPayload } from '@/lib/task-event-refetch';
import { dateKeyInUserTimezone, getUserTimezone } from '@/lib/time';
import { changeShownTask } from '@/lib/change-task';
import { formatDueDate } from '@/lib/due-date';
import { changedMeanwhileText } from '@/lib/task-change';
import { onTaskSaved, taskChangeSent, tasksRead } from '@/lib/task-saves';
import {
  CalendarView, CalendarData, CalBrief, CalEvent, DayBucket,
  briefFor, bucketByDay, dayAfter, eventDayKey, getDateRangeForView, parseCalendarDateParam, toDateKey,
} from '@/lib/calendar';
import { CalendarHeader } from '@/components/calendar/calendar-header';
import { MonthView } from '@/components/calendar/month-view';
import { WeekView } from '@/components/calendar/week-view';
import { DayView } from '@/components/calendar/day-view';
import { DayDetailPanel } from '@/components/calendar/day-detail-panel';
import { CreateEventModal } from '@/components/calendar/create-event-modal';
import { EventDetailModal } from '@/components/calendar/event-detail-modal';
import { Loader2 } from 'lucide-react';
import { BottomNotice } from '@/components/bottom-notices';
import { Callout } from '@/components/controls/callout';
import { segmentedTabId } from '@/components/segmented-tabs';

const VALID_VIEWS: CalendarView[] = ['month', 'week', 'day'];
/** What decides which tasks the calendar shows, and what it shows of them (GET /api/calendar). */
const SHOWN_TASK_FIELDS = ['title', 'status', 'priority', 'due_date', 'assignee_id'];
/** The element that holds the open view, for the view tabs. */
const VIEW_PANEL = 'calendar-view';

function todayInUserTimezone(): Date {
  return parseCalendarDateParam(dateKeyInUserTimezone(new Date())) ?? new Date();
}

function anchorFromParams(viewParam: CalendarView, dateParam: Date | null): Date {
  const base = dateParam ?? todayInUserTimezone();
  if (viewParam === 'month') {
    return new Date(base.getFullYear(), base.getMonth(), 1);
  }
  return base;
}

/** The first of `days` that is in the month, else its first day. */
function dayInMonth(month: Date, days: Array<Date | null>): Date {
  return days.find((day) => day?.getFullYear() === month.getFullYear() && day.getMonth() === month.getMonth()) ?? month;
}

export default function CalendarPage() {
  const router = useRouter();
  const searchParams = useSearchParams();

  const initialView: CalendarView = (() => {
    const v = searchParams.get('view');
    return VALID_VIEWS.includes(v as CalendarView) ? (v as CalendarView) : 'month';
  })();

  // ?date=YYYY-MM-DD is that local day (not UTC midnight, a day early west of UTC).
  const initialDate = parseCalendarDateParam(searchParams.get('date'));

  const [view, setView] = useState<CalendarView>(initialView);
  const [anchor, setAnchor] = useState<Date>(() => anchorFromParams(initialView, initialDate));
  const [calData, setCalData] = useState<CalendarData | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [selectedDay, setSelectedDay] = useState<string | null>(null);
  /** The day Week or Day was on before Month, which only knows its month. */
  const dayBefore = useRef<Date | null>(null);

  const [toast, setToast] = useState<string | null>(null);

  // Feature 3: Briefs
  const [briefs, setBriefs] = useState<Map<string, CalBrief>>(new Map());

  // Feature 4: Create event modal
  const [showCreateModal, setShowCreateModal] = useState(false);
  const [createDefaults, setCreateDefaults] = useState<{ date?: string; start?: string; endDate?: string; end?: string }>({});

  // Feature 7: Event detail modal
  const [selectedEvent, setSelectedEvent] = useState<CalEvent | null>(null);

  // ── URL sync helper ──

  const setQuery = useCallback((nextView: CalendarView, nextAnchor: Date) => {
    const dateStr = `${nextAnchor.getFullYear()}-${String(nextAnchor.getMonth() + 1).padStart(2, '0')}-${String(nextAnchor.getDate()).padStart(2, '0')}`;
    router.replace(`/calendar?view=${nextView}&date=${dateStr}`);
  }, [router]);

  // ── Mobile: auto-redirect week→day on small screens ──

  useEffect(() => {
    if (typeof window === 'undefined') return;
    if (window.innerWidth < 768 && view === 'week') {
      setView('day');
      setQuery('day', anchor);
    }
  // Run once on mount and whenever view changes (e.g. if user manually selects week on mobile)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view]);

  // ── Data fetching ──

  // An answer counts when it is newer than what is shown, and for the days on the screen. Only the newest read says that
  // it failed.
  /** The number of the last read begun. */
  const calRead = useRef(0);
  /** Reads up to this number no longer count. */
  const calShown = useRef(0);
  /** The first read that knows what was saved of the event that may be open still, until one has filled the calendar. */
  const savedRead = useRef<number | null>(null);
  const refetchCalData = useCallback(async () => {
    const read = ++calRead.current;
    const { from, to } = getDateRangeForView(view, anchor);
    const began = taskChangeSent();
    try {
      // As days, not moments: the browser's midnight may be another day in the person's time zone.
      const res = await api.get(`/api/calendar?from=${toDateKey(from)}&to=${toDateKey(to)}&tz=${encodeURIComponent(getUserTimezone())}`);
      if (!res.ok) throw new Error('Calendar failed to load');
      const data = await res.json() as CalendarData;
      if (read <= calShown.current) return;
      calShown.current = read;
      setCalData(data);
      tasksRead(data.tasks.map((task) => task.id), began);
      setLoadFailed(false);
      setLoading(false);
      if (savedRead.current === null || read < savedRead.current) return;
      savedRead.current = null;
      setSelectedEvent((open) => data.events.find((one) => one.id === open?.id && one.event_date === open?.event_date) ?? open);
    } catch {
      if (read === calRead.current) setLoadFailed(true);
    } finally {
      if (read === calRead.current) setLoading(false);
    }
  }, [view, anchor]);
  // For an answer that comes late: the days on the screen by then.
  const refetchRef = useRef(refetchCalData);
  refetchRef.current = refetchCalData;

  useEffect(() => {
    // Other days: no read of those before counts any more.
    calShown.current = calRead.current;
    setLoading(true);
    void refetchCalData();
  }, [refetchCalData]);


  // ── Feature 3: Fetch briefs for visible events ──

  /** The events on the screen. Each refresh asks again; an answer counts when it is newer than what is shown. */
  const briefIds = useRef('');
  /** The number of the last read of the briefs begun, and up to which number they no longer count. */
  const briefRead = useRef(0);
  const briefShown = useRef(0);
  useEffect(() => {
    const eventIds = [...new Set(calData?.events.map((e) => e.id))].join(',');
    // Other events: no read of those before counts any more.
    if (briefIds.current !== eventIds) briefShown.current = briefRead.current;
    briefIds.current = eventIds;
    if (!eventIds) { setBriefs(new Map()); return; }
    const read = ++briefRead.current;
    api.get(`/api/calendar/briefs?event_ids=${eventIds}`).then(async (res) => {
      if (res.ok) {
        const data = await res.json();
        if (read <= briefShown.current) return;
        briefShown.current = read;
        const map = new Map<string, CalBrief>();
        for (const b of data.briefs as CalBrief[]) map.set(b.event_id, b);
        setBriefs(map);
      }
    }).catch(() => {});
  }, [calData]);

  // Socket listener for real-time briefs
  useEffect(() => {
    const token = localStorage.getItem('deft-access-token');
    if (!token) return;
    const socket = getSocket(token);
    const handler = (data: { event_id: string; event_date?: string; brief_text: string; generator?: CalBrief['generator'] }) => {
      setBriefs((prev) => new Map(prev).set(data.event_id, {
        id: data.event_id,
        event_id: data.event_id,
        event_date: data.event_date,
        brief_text: data.brief_text,
        created_at: new Date().toISOString(),
        generator: data.generator,
      }));
    };
    socket.on('meeting-brief:new', handler);
    return () => { socket.off('meeting-brief:new', handler); };
  }, []);

  // Socket listener for task events — refetch calendar data so due-date changes,
  // new tasks, and deletions appear without a manual reload.
  useEffect(() => {
    const token = typeof window !== 'undefined' ? localStorage.getItem('deft-access-token') : null;
    if (!token) return;
    const socket = getSocket(token);
    // Task events carry ids only; reload once per burst of events.
    const refetch = createCoalescedRefetch(() => { refetchCalData(); });
    const onTaskChange = (payload: TaskEventPayload) => { if (taskEventTouches(payload, SHOWN_TASK_FIELDS)) refetch.schedule(); };
    socket.on('task:created', onTaskChange);
    socket.on('task:updated', onTaskChange);
    socket.on('task:deleted', onTaskChange);
    // Events are not told live: what changed on another device, or while the connection was lost, is read on return.
    const stopReturn = onConnectionReturn(socket, () => refetch.schedule());
    const onLookedAt = () => { if (document.visibilityState === 'visible') refetch.schedule(); };
    window.addEventListener('focus', onLookedAt);
    document.addEventListener('visibilitychange', onLookedAt);
    return () => {
      stopReturn();
      refetch.cancel();
      window.removeEventListener('focus', onLookedAt);
      document.removeEventListener('visibilitychange', onLookedAt);
      socket.off('task:created', onTaskChange);
      socket.off('task:updated', onTaskChange);
      socket.off('task:deleted', onTaskChange);
    };
  }, [refetchCalData]);

  // ── Toast auto-dismiss ──

  useEffect(() => {
    if (toast) {
      const timer = setTimeout(() => setToast(null), 3000);
      return () => clearTimeout(timer);
    }
  }, [toast]);

  const retry = useCallback(() => {
    setLoading(true);
    void refetchCalData();
  }, [refetchCalData]);

  // ── Computed ──

  const buckets = calData ? bucketByDay(calData, getDateRangeForView(view, anchor)) : new Map<string, DayBucket>();
  const selectedBucket = selectedDay ? buckets.get(selectedDay) || null : null;

  // ── Navigation ──

  const goPrev = useCallback(() => {
    setAnchor((prev) => {
      const d = new Date(prev);
      if (view === 'month') d.setMonth(d.getMonth() - 1);
      else if (view === 'week') d.setDate(d.getDate() - 7);
      else d.setDate(d.getDate() - 1);
      setQuery(view, d);
      return d;
    });
    setSelectedDay(null);
  }, [view, setQuery]);

  const goNext = useCallback(() => {
    setAnchor((prev) => {
      const d = new Date(prev);
      if (view === 'month') d.setMonth(d.getMonth() + 1);
      else if (view === 'week') d.setDate(d.getDate() + 7);
      else d.setDate(d.getDate() + 1);
      setQuery(view, d);
      return d;
    });
    setSelectedDay(null);
  }, [view, setQuery]);

  const goToday = useCallback(() => {
    const nextAnchor = anchorFromParams(view, null);
    setAnchor(nextAnchor);
    setQuery(view, nextAnchor);
    setSelectedDay(null);
    dayBefore.current = null;
  }, [view, setQuery]);

  const handleViewChange = useCallback((v: CalendarView) => {
    if (v === view) return;
    const chosen = parseCalendarDateParam(selectedDay);
    const day = chosen ?? (view === 'month' ? dayInMonth(anchor, [dayBefore.current, todayInUserTimezone()]) : anchor);
    if (v === 'month') dayBefore.current = day;
    const nextAnchor = v === 'month' ? new Date(day.getFullYear(), day.getMonth(), 1) : day;
    setView(v);
    setAnchor(nextAnchor);
    setQuery(v, nextAnchor);
    setSelectedDay(null);
  }, [anchor, selectedDay, setQuery, view]);

  const handleSelectDay = useCallback((dateKey: string) => {
    setSelectedDay((prev) => (prev === dateKey ? null : dateKey));
  }, []);

  const handleDrillDown = useCallback((dateKey: string) => {
    const [y, m, d] = dateKey.split('-').map(Number);
    const nextAnchor = new Date(y, m - 1, d);
    setAnchor(nextAnchor);
    setView('day');
    setQuery('day', nextAnchor);
    setSelectedDay(null);
  }, [setQuery]);


  // ── Feature 4: Create event ──

  const handleNewEvent = useCallback(() => {
    setCreateDefaults({});
    setShowCreateModal(true);
  }, []);

  const handleSlotClick = useCallback((dateKey: string, hour: number) => {
    setCreateDefaults({
      date: dateKey,
      start: `${String(hour).padStart(2, '0')}:00`,
      // The last hour ends at midnight, which is the next day.
      endDate: hour === 23 ? dayAfter(dateKey) : dateKey,
      end: `${String((hour + 1) % 24).padStart(2, '0')}:00`,
    });
    setShowCreateModal(true);
  }, []);

  const handleEventCreated = useCallback(async (left: boolean) => {
    if (!left) setShowCreateModal(false);
    setToast('Event created');
    await refetchRef.current();
  }, []);

  // ── Feature 6: Drag to reschedule tasks ──

  useEffect(() => onTaskSaved(({ id, fields, again }) => {
    const saved = fields?.due_date;
    if (typeof saved === 'string') setCalData((prev) => prev && { ...prev, tasks: prev.tasks.map((t) => t.id === id ? { ...t, due_date: saved } : t) });
    if (again) void refetchCalData();
  }), [refetchCalData]);

  const handleTaskReschedule = useCallback((taskId: string, newDateKey: string) => {
    const shown = calData?.tasks.find((task) => task.id === taskId);
    // A due date is a calendar date (lib/due-date.ts). Local midnight as an
    // instant is the day before in UTC anywhere east of it.
    void changeShownTask(taskId, { due_date: newDateKey }, shown && { due_date: shown.due_date }, ({ row, refusal }) => {
      if (row) return setToast('Task rescheduled');
      if (!refusal?.current) {
        if (refusal) setToast('Couldn\'t reschedule the task');
        else void refetchRef.current();
        return;
      }
      const date = (value: unknown) => (value ? formatDueDate(String(value)) : null);
      setToast(changedMeanwhileText('Due date', date(refusal.current.due_date), date(newDateKey)));
      void refetchRef.current();
    });
  }, [calData]);

  // ── Feature 7: Event click ──

  const handleEventClick = useCallback((event: CalEvent) => {
    setSelectedEvent(event);
  }, []);

  // ?event=<id> (a notice, an assistant's link) opens that event, also when the calendar is open already. The day in
  // the link is the one in the profile's time zone, and some links have none: an event that is not among the days
  // that were read is read by its id, and the calendar goes to the day it is on here.
  const linkedEvent = searchParams.get('event');
  const linkedDate = searchParams.get('date');
  const [openedLink, setOpenedLink] = useState<string | null>(null);
  useEffect(() => {
    const day = linkedEvent ? parseCalendarDateParam(linkedDate) : null;
    if (!day) return;
    setView('day');
    setAnchor((prev) => (toDateKey(prev) === toDateKey(day) ? prev : day));
  }, [linkedDate, linkedEvent]);
  useEffect(() => {
    // The address let go of it: the same notice opens it again.
    if (!linkedEvent) { setOpenedLink(null); return; }
    if (openedLink === linkedEvent || !calData) return;
    if (loading) return;
    // Of an event that repeats, the date the link names; else it is read by its id, which gives its next one.
    const event = calData.events.find((one) => one.id === linkedEvent && (!one.event_date || eventDayKey(one) === linkedDate));
    if (event) {
      setOpenedLink(linkedEvent);
      setSelectedEvent(event);
      return;
    }
    let current = true;
    api.get(`/api/calendar/events/${encodeURIComponent(linkedEvent)}`).then(async (res) => {
      const found = res.ok ? (await res.json() as { event: CalEvent }).event : null;
      if (!current) return;
      setOpenedLink(linkedEvent);
      const day = found && parseCalendarDateParam(eventDayKey(found));
      if (!day) return;
      setView('day');
      setAnchor(day);
      setSelectedEvent(found);
    }).catch(() => {});
    return () => { current = false; };
  }, [calData, linkedDate, linkedEvent, loading, openedLink]);
  const closeEvent = useCallback(() => {
    setSelectedEvent(null);
    if (linkedEvent) setQuery(view, anchor);
  }, [anchor, linkedEvent, setQuery, view]);

  const handleEventDeleted = useCallback(async (id: string) => {
    // Another event may be open by now: its window stays.
    setSelectedEvent((open) => (open?.id === id ? null : open));
    setToast('Event deleted');
    await refetchRef.current();
  }, []);

  const handleEventUpdated = useCallback(async (left: boolean) => {
    if (!left) setSelectedEvent(null);
    setToast('Event updated');
    // Its details may be open still: they show what was saved.
    if (left) savedRead.current = calRead.current + 1;
    await refetchRef.current();
  }, []);

  // ── Render ──

  return (
    <div className="flex flex-1 h-full min-h-0 overflow-hidden">
      {/* Main calendar area */}
      <div className="flex flex-col flex-1 min-w-0">
        <CalendarHeader
          view={view}
          anchor={anchor}
          onPrev={goPrev}
          onNext={goNext}
          onToday={goToday}
          onViewChange={handleViewChange}
          onNewEvent={handleNewEvent}
          panelId={VIEW_PANEL}
        />

        {loadFailed && !loading && (
          <div className="mx-4 mb-3">
            <Callout tone="error" urgent action={
              <button type="button" className="deft-btn deft-btn-secondary deft-btn-sm flex-shrink-0" onClick={retry}>
                Try again
              </button>
            }>
              Couldn't load the calendar. What you see may be out of date.
            </Callout>
          </div>
        )}

        {/* The open view, on one floating card. */}
        <div id={VIEW_PANEL} role="tabpanel" aria-labelledby={segmentedTabId(VIEW_PANEL, view)} data-testid="calendar-card"
          className="deft-soft-card mx-4 mb-4 flex flex-col flex-1 min-h-0 overflow-hidden">
          {loading ? (
            <div role="status" aria-label="Loading calendar" className="flex items-center justify-center flex-1">
              <Loader2 size={20} aria-hidden="true" className="animate-spin" style={{ color: 'var(--outline)' }} />
            </div>
          ) : (
            <>
              {view === 'month' && (
                <MonthView
                  anchor={anchor}
                  buckets={buckets}
                  selectedDay={selectedDay}
                  onSelectDay={handleSelectDay}
                  onDrillDown={handleDrillDown}
                  briefs={briefs}
                  onTaskReschedule={handleTaskReschedule}
                  onEventClick={handleEventClick}
                />
              )}
              {view === 'week' && (
                <WeekView
                  anchor={anchor}
                  buckets={buckets}
                  selectedDay={selectedDay}
                  onSelectDay={handleSelectDay}
                  onSlotClick={handleSlotClick}
                  onEventClick={handleEventClick}
                  onShowDayList={setSelectedDay}
                />
              )}
              {view === 'day' && (
                <DayView
                  anchor={anchor}
                  bucket={buckets.get(toDateKey(anchor))}
                  onSlotClick={handleSlotClick}
                  onEventClick={handleEventClick}
                  onShowDayList={setSelectedDay}
                />
              )}
            </>
          )}
        </div>
      </div>

      {/* Detail panel */}
      {selectedDay && (
        <DayDetailPanel
          dateKey={selectedDay}
          bucket={selectedBucket}
          onClose={() => setSelectedDay(null)}
          briefs={briefs}
          onEventClick={handleEventClick}
          failed={loadFailed}
          onRetry={retry}
        />
      )}

      {/* Create event modal */}
      {showCreateModal && (
        <CreateEventModal
          onClose={() => setShowCreateModal(false)}
          onCreated={handleEventCreated}
          defaultDate={createDefaults.date}
          defaultStart={createDefaults.start}
          defaultEndDate={createDefaults.endDate}
          defaultEnd={createDefaults.end}
        />
      )}

      {/* Event detail modal */}
      {selectedEvent && (
        <EventDetailModal
          key={selectedEvent.id}
          event={selectedEvent}
          briefText={briefFor(briefs, selectedEvent)?.brief_text}
          briefGenerator={briefFor(briefs, selectedEvent)?.generator}
          onClose={closeEvent}
          onDeleted={() => { void handleEventDeleted(selectedEvent.id); }}
          onUpdated={handleEventUpdated}
          onAnswered={() => { void refetchRef.current(); }}
        />
      )}

      {/* Toast */}
      {toast && (
        <BottomNotice>
          <div role="status" className="rounded-[var(--radius-md)] border px-4 py-2.5 text-[13px] font-medium"
            style={{ background: 'var(--surface-container)', borderColor: 'var(--ghost-border)', color: 'var(--on-surface)', boxShadow: 'var(--shadow-pop)' }}>
            {toast}
          </div>
        </BottomNotice>
      )}
    </div>
  );
}
