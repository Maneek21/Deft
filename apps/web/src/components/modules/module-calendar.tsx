'use client';

import { useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { ChevronLeft, ChevronRight, Loader2 } from 'lucide-react';
import {
  DndContext, DragOverlay, PointerSensor, useDraggable, useDroppable, useSensor, useSensors,
  type DragEndEvent, type DragStartEvent,
} from '@dnd-kit/core';
import {
  getModuleRecordTitle,
  type ModuleCollection,
  type ModuleField,
  type ModuleRecord,
} from '@/lib/modules';
import {
  bucketModuleCalendarRecords,
  formatModuleCalendarDay,
  formatModuleCalendarMonth,
  MODULE_CALENDAR_DAY_LIMIT,
  MODULE_CALENDAR_RECORD_CAP,
  MODULE_CALENDAR_WEEKDAYS,
  moduleCalendarGridDays,
  moduleCalendarCurrentMonth,
  moduleCalendarMonthOf,
  moduleCalendarUndatedQuery,
  shiftModuleCalendarMonth,
  userModuleCalendarZone,
  type ModuleCalendarReschedule,
} from '@/lib/module-calendar';
import { useModuleRecords } from '@/hooks/use-modules';
import type { ModuleQueryFilter } from '@/lib/module-saved-views';

export type ModuleCalendarControls = {
  month: string;
  field: ModuleField;
  options: ModuleField[];
  /** The list's own filters and search, without the month range: used to count records with no date. */
  filters: ModuleQueryFilter[];
  search: string;
  /** The list's calendar day, which its relative-date filters are read against. */
  today: string;
  /** True when the month has more records than the calendar loads. */
  capped: boolean;
  onMonthChange: (month: string) => void;
  onFieldChange: (fieldKey: string) => void;
  onReschedule?: ModuleCalendarReschedule;
};

export function ModuleCalendar({
  slug,
  collection,
  records,
  controls,
  recordHref,
  loading,
  manifestDigest,
}: {
  slug: string;
  collection: ModuleCollection;
  records: ModuleRecord[];
  controls: ModuleCalendarControls;
  recordHref: (recordId: string) => string;
  loading?: boolean;
  manifestDigest?: string;
}) {
  const { month, field, options } = controls;
  const zone = userModuleCalendarZone;
  const today = zone.dayOf(new Date().toISOString());
  const days = useMemo(() => moduleCalendarGridDays(month), [month]);
  const buckets = useMemo(() => bucketModuleCalendarRecords(records, field, days, zone), [days, field, records, zone]);
  const [expandedDay, setExpandedDay] = useState<string | null>(null);
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [moving, setMoving] = useState<{ recordId: string; day: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const suppressClick = useRef(false);
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 6 } }));
  const canReschedule = Boolean(controls.onReschedule && manifestDigest);
  const undated = useModuleRecords(slug, collection.key, moduleCalendarUndatedQuery(field, controls));

  // While a move is being saved the record already shows on its new day.
  const dayRecords = (day: string): ModuleRecord[] => {
    const own = (buckets.byDay.get(day) ?? []).filter((record) => record.id !== moving?.recordId);
    if (moving?.day !== day) return own;
    const moved = records.find((record) => record.id === moving.recordId);
    return moved ? [...own, moved] : own;
  };
  const draggingRecord = draggingId ? records.find((record) => record.id === draggingId) ?? null : null;

  const handleDragStart = (event: DragStartEvent) => {
    setDraggingId(String(event.active.id));
    setError(null);
  };
  const handleDragEnd = async (event: DragEndEvent) => {
    const recordId = String(event.active.id);
    const targetDay = event.over ? String(event.over.id) : null;
    setDraggingId(null);
    // The pointer is released over the day that was dropped on; never follow the card's link then.
    suppressClick.current = true;
    window.setTimeout(() => { suppressClick.current = false; }, 0);
    const record = records.find((candidate) => candidate.id === recordId);
    if (!record || !targetDay || !controls.onReschedule || !manifestDigest) return;
    if ((buckets.byDay.get(targetDay) ?? []).some((candidate) => candidate.id === recordId)) return;
    setMoving({ recordId, day: targetDay });
    try {
      await controls.onReschedule(record, field, targetDay, manifestDigest, crypto.randomUUID());
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Unable to move this record.');
    } finally {
      setMoving(null);
    }
  };

  const monthDays = days.filter((day) => moduleCalendarMonthOf(day) === month);
  const agendaDays = monthDays.filter((day) => dayRecords(day).length > 0);

  return (
    <div>
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1">
          <button type="button" aria-label="Previous month" onClick={() => controls.onMonthChange(shiftModuleCalendarMonth(month, -1))} className="flex h-10 w-10 items-center justify-center rounded-full hover:bg-[var(--surface-container-high)]" style={{ color: 'var(--on-surface-variant)' }}>
            <ChevronLeft size={16} />
          </button>
          <button type="button" onClick={() => controls.onMonthChange(moduleCalendarCurrentMonth(zone))} disabled={month === today.slice(0, 7)} className="min-h-10 rounded-full px-3 text-[0.75rem] font-medium disabled:opacity-50" style={{ background: 'var(--surface-container-low)', color: 'var(--on-surface)', border: '1px solid var(--ghost-border)' }}>
            Today
          </button>
          <button type="button" aria-label="Next month" onClick={() => controls.onMonthChange(shiftModuleCalendarMonth(month, 1))} className="flex h-10 w-10 items-center justify-center rounded-full hover:bg-[var(--surface-container-high)]" style={{ color: 'var(--on-surface-variant)' }}>
            <ChevronRight size={16} />
          </button>
          <h3 aria-live="polite" className="ml-2 text-[0.9375rem] font-semibold" style={{ color: 'var(--on-surface)' }}>{formatModuleCalendarMonth(month)}</h3>
          {loading && <Loader2 size={14} className="ml-1 animate-spin" style={{ color: 'var(--outline)' }} aria-label="Loading records" />}
        </div>
        {options.length > 1 ? (
          <label className="flex min-h-10 items-center gap-2 rounded-full px-3 text-[0.75rem]" style={{ background: 'var(--surface-container-low)', color: 'var(--on-surface-variant)', border: '1px solid var(--ghost-border)' }}>
            Show by
            <select aria-label="Calendar date" value={field.key} onChange={(event) => controls.onFieldChange(event.target.value)} className="min-w-0 bg-transparent font-medium outline-none" style={{ color: 'var(--on-surface)' }}>
              {options.map((option) => <option key={option.key} value={option.key}>{option.label}</option>)}
            </select>
          </label>
        ) : (
          <p className="text-[0.75rem]" style={{ color: 'var(--on-surface-variant)' }}>By {field.label.toLowerCase()}</p>
        )}
      </div>

      {error && <div role="alert" className="mb-3 rounded-lg p-3 text-[0.8125rem]" style={{ background: 'var(--danger-subtle)', color: 'var(--on-surface)' }}>{error}</div>}
      {controls.capped && (
        <p className="mb-3 text-[0.75rem]" style={{ color: 'var(--on-surface-variant)' }}>
          Showing the first {MODULE_CALENDAR_RECORD_CAP} records of this month. Add a filter to see the rest.
        </p>
      )}

      {/* Phones: the month as a list of days that have records. */}
      <div className="space-y-3 sm:hidden">
        {agendaDays.length === 0 && !loading && (
          <p className="rounded-xl p-5 text-center text-[0.8125rem]" style={{ background: 'var(--surface-container-low)', color: 'var(--on-surface-variant)' }}>
            Nothing in {formatModuleCalendarMonth(month)} by {field.label.toLowerCase()}.
          </p>
        )}
        {agendaDays.map((day) => (
          <section key={day} aria-label={formatModuleCalendarDay(day)} className="overflow-hidden rounded-xl" style={{ background: 'var(--surface-container-low)', border: '1px solid var(--ghost-border)' }}>
            <h4 className="px-4 py-2 text-[0.6875rem] font-semibold" style={{ color: day === today ? 'var(--primary)' : 'var(--on-surface-variant)', background: 'var(--surface-container)' }}>{formatModuleCalendarDay(day)}</h4>
            <ul className="divide-y divide-[var(--ghost-border)]">
              {dayRecords(day).map((record) => (
                <li key={record.id}>
                  <Link href={recordHref(record.id)} className="flex min-h-11 items-center px-4 py-2 text-[0.8125rem] font-medium" style={{ color: 'var(--on-surface)' }}>
                    <span className="min-w-0 break-words">{getModuleRecordTitle(record, collection)}</span>
                  </Link>
                </li>
              ))}
            </ul>
          </section>
        ))}
      </div>

      {/* Wider screens: the month grid. */}
      <DndContext sensors={sensors} onDragStart={handleDragStart} onDragEnd={(event) => void handleDragEnd(event)} onDragCancel={() => setDraggingId(null)}>
        <div className="hidden overflow-hidden rounded-xl sm:block" style={{ border: '1px solid var(--ghost-border)', background: 'var(--surface-container-low)' }}>
          <div className="grid grid-cols-7 text-[0.6875rem] font-medium" style={{ background: 'var(--surface-container)', color: 'var(--on-surface-variant)' }} aria-hidden="true">
            {MODULE_CALENDAR_WEEKDAYS.map((weekday) => <div key={weekday} className="px-2 py-2">{weekday}</div>)}
          </div>
          <div className="grid grid-cols-7" role="grid" aria-label={`${collection.name} by ${field.label.toLowerCase()}, ${formatModuleCalendarMonth(month)}`}>
            {days.map((day) => {
              const items = dayRecords(day);
              const expanded = expandedDay === day;
              const shown = expanded ? items : items.slice(0, MODULE_CALENDAR_DAY_LIMIT);
              return (
                <CalendarDay key={day} day={day} inMonth={moduleCalendarMonthOf(day) === month} isToday={day === today} count={items.length} droppable={canReschedule}>
                  {shown.map((record) => (
                    <CalendarChip
                      key={record.id}
                      record={record}
                      title={getModuleRecordTitle(record, collection)}
                      href={recordHref(record.id)}
                      draggable={canReschedule && moving === null}
                      saving={moving?.recordId === record.id}
                      suppressClick={suppressClick}
                    />
                  ))}
                  {items.length > MODULE_CALENDAR_DAY_LIMIT && (
                    <button type="button" aria-expanded={expanded} onClick={() => setExpandedDay(expanded ? null : day)} className="min-h-6 w-full rounded px-1.5 text-left text-[0.6875rem] font-medium hover:underline" style={{ color: 'var(--primary)' }}>
                      {expanded ? 'Show fewer' : `+${items.length - MODULE_CALENDAR_DAY_LIMIT} more`}
                    </button>
                  )}
                </CalendarDay>
              );
            })}
          </div>
        </div>
        <DragOverlay>
          {draggingRecord && (
            <div className="rounded px-1.5 py-1 text-[0.6875rem] font-medium text-white shadow-lg" style={{ background: 'var(--accent-fill)' }}>
              <span className="block truncate">{getModuleRecordTitle(draggingRecord, collection)}</span>
            </div>
          )}
        </DragOverlay>
      </DndContext>

      {undated.records.length > 0 && (
        <details className="mt-3 rounded-xl px-4 py-3 text-[0.8125rem]" style={{ background: 'var(--surface-container-low)', border: '1px solid var(--ghost-border)' }}>
          <summary className="cursor-pointer font-medium" style={{ color: 'var(--on-surface)' }}>
            {undated.records.length}{undated.nextCursor ? '+' : ''} with no {field.label.toLowerCase()}
          </summary>
          <ul className="mt-2 space-y-1">
            {undated.records.map((record) => (
              <li key={record.id}>
                <Link href={recordHref(record.id)} className="inline-flex min-h-9 items-center hover:underline" style={{ color: 'var(--on-surface-variant)' }}>{getModuleRecordTitle(record, collection)}</Link>
              </li>
            ))}
          </ul>
          {undated.nextCursor && (
            <button type="button" onClick={() => void undated.loadMore()} disabled={undated.isLoadingMore} className="mt-2 min-h-9 text-[0.75rem] font-medium underline disabled:opacity-60" style={{ color: 'var(--primary)' }}>
              {undated.isLoadingMore ? 'Loading…' : 'Load more'}
            </button>
          )}
        </details>
      )}
    </div>
  );
}

function CalendarDay({ day, inMonth, isToday, count, droppable, children }: {
  day: string;
  inMonth: boolean;
  isToday: boolean;
  count: number;
  droppable: boolean;
  children: React.ReactNode;
}) {
  const { setNodeRef, isOver } = useDroppable({ id: day, disabled: !droppable });
  return (
    <div
      ref={setNodeRef}
      role="gridcell"
      aria-label={`${formatModuleCalendarDay(day)}, ${count === 1 ? '1 record' : `${count} records`}`}
      className="min-h-[104px] min-w-0 border-l border-t p-1.5 [&:nth-child(7n+1)]:border-l-0"
      style={{
        borderColor: 'var(--ghost-border)',
        background: isOver ? 'var(--bg-active)' : inMonth ? 'transparent' : 'var(--surface-container)',
      }}
    >
      <div className="mb-1 flex justify-end">
        <span
          className="flex h-6 min-w-6 items-center justify-center rounded-full px-1 text-[0.6875rem] tabular-nums"
          style={isToday
            ? { background: 'var(--accent-fill)', color: '#fff', fontWeight: 600 }
            : { color: inMonth ? 'var(--on-surface-variant)' : 'var(--outline)' }}
        >
          {Number(day.slice(8))}
        </span>
      </div>
      <div className="space-y-1">{children}</div>
    </div>
  );
}

function CalendarChip({ record, title, href, draggable, saving, suppressClick }: {
  record: ModuleRecord;
  title: string;
  href: string;
  draggable: boolean;
  saving: boolean;
  suppressClick: React.RefObject<boolean>;
}) {
  const { attributes, listeners, setNodeRef, isDragging } = useDraggable({ id: record.id, disabled: !draggable });
  // The chip is a link first: dnd-kit's role and tabindex would hide that from assistive technology.
  const { role: _role, tabIndex: _tabIndex, ...dragAttributes } = attributes;
  return (
    <Link
      ref={setNodeRef}
      href={href}
      title={title}
      draggable={false}
      onClick={(event) => { if (suppressClick.current) event.preventDefault(); }}
      {...(draggable ? { ...dragAttributes, ...listeners } : {})}
      className="block truncate rounded px-1.5 py-1 text-[0.6875rem] font-medium hover:underline"
      style={{
        background: 'var(--surface-container-high)',
        color: 'var(--on-surface)',
        opacity: isDragging || saving ? 0.5 : 1,
        cursor: draggable ? 'grab' : 'pointer',
        touchAction: 'manipulation',
      }}
    >
      {title}
    </Link>
  );
}
