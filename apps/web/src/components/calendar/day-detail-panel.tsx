'use client';

import { CalBrief, CalEvent, DayBucket, ITEM_COLORS, calNoteHref, getEventTint, getEventSourceLabel, isAllDayEvent, briefFor, daySummary, plural } from '@/lib/calendar';
import { formatCalendarDateLong, formatEventTime } from '@/lib/time';
import { eventKey } from '@/lib/event-repeat';
import { plainAutomationText } from '@/components/automation-text';
import { meetingPrepText } from '@/lib/meeting-prep-text';
import { X, ExternalLink, MapPin, Users, FileText, Bell } from 'lucide-react';
import Link from 'next/link';
import { StatusMark } from '@/components/status-mark';
import { RecordKey } from '@/components/record-key';
import { Callout } from '@/components/controls/callout';
import { priorityVisual } from '@/lib/task-visuals';

/** A white card floating on the panel's well. */
const CARD = 'deft-soft-card p-3';

export function DayDetailPanel({
  dateKey, bucket, onClose, briefs, onEventClick, failed = false, onRetry,
}: {
  dateKey: string;
  bucket: DayBucket | null;
  onClose: () => void;
  briefs?: Map<string, CalBrief>;
  onEventClick?: (event: CalEvent) => void;
  /** The last load did not come through: a day with nothing to show is unknown, not empty. */
  failed?: boolean;
  onRetry?: () => void;
}) {
  const dateLabel = formatCalendarDateLong(dateKey);
  const events = bucket?.events || [];
  const tasks = bucket?.tasks || [];
  const notes = bucket?.notes || [];
  const remindersList = bucket?.reminders || [];
  const summary = daySummary(bucket);

  return (
    <>
      <button
        type="button"
        aria-label="Close day details"
        className="fixed inset-0 z-40 bg-black/45 md:hidden"
        onClick={onClose}
      />
      <aside
        className="fixed inset-x-0 bottom-0 z-50 flex max-h-[82svh] flex-col overflow-hidden rounded-t-[var(--radius-2xl)] border-t shadow-2xl md:static md:z-auto md:h-full md:max-h-none md:w-[340px] md:flex-shrink-0 md:rounded-none md:border-l md:border-t-0 md:shadow-none"
        style={{
          background: 'var(--surface-container-low)',
          borderColor: 'var(--ghost-border)',
        }}
      >
        <div className="flex justify-center pt-2 md:hidden">
          <div className="h-1 w-10 rounded-full" style={{ background: 'var(--outline-variant)' }} />
        </div>

        <div className="flex items-center justify-between gap-2 border-b px-4 pb-3 pt-3 md:pt-4"
          style={{ borderColor: 'var(--ghost-border)' }}>
          <div className="min-w-0">
            <span className="deft-section-title block truncate" style={{ color: 'var(--on-surface)' }}>
              {dateLabel}
            </span>
            {summary && (
              <span className="deft-num block text-[12px] leading-4" style={{ color: 'var(--outline)' }}>
                {summary}
              </span>
            )}
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="deft-icon-button deft-control flex-shrink-0"
          >
            <X size={16} aria-hidden="true" />
          </button>
        </div>

        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-4">
          {!summary && (failed ? (
            <Callout tone="error" urgent action={
              <button type="button" className="deft-btn deft-btn-secondary deft-btn-sm flex-shrink-0" onClick={onRetry}>
                Try again
              </button>
            }>
              Couldn't load this day.
            </Callout>
          ) : (
            <p className="py-6 text-center text-[13px]" style={{ color: 'var(--outline)' }}>
              Nothing on this day
            </p>
          ))}

          {events.length > 0 && (
            <Section title="Events" color={ITEM_COLORS.event}>
              {events.map((e) => {
                const startTime = formatEventTime(e.metadata?.start || e.timestamp);
                const endTime = e.metadata?.end ? formatEventTime(e.metadata.end) : null;
                const brief = briefFor(briefs, e);
                const briefText = brief?.brief_text;
                const attendeeCount = e.metadata?.attendees?.length || 0;

                return (
                  <div
                    key={eventKey(e)}
                    className={`${CARD} relative space-y-2 transition hover:brightness-95`}
                  >
                    <div className="flex items-start gap-2">
                      <div aria-hidden="true" className="mt-1.5 h-2 w-2 flex-shrink-0 rounded-full"
                        style={{ background: getEventTint(e.source).fg }} />
                      <div className="min-w-0 flex-1">
                        <button type="button" onClick={() => onEventClick?.(e)}
                          className="block w-full break-words text-left text-[14px] font-semibold leading-snug cursor-pointer after:absolute after:inset-0 after:content-['']"
                          style={{ color: 'var(--on-surface)' }}>
                          {e.title}
                        </button>
                        <p className="deft-num mt-1 text-[12px] leading-4" style={{ color: 'var(--on-surface-variant)' }}>
                          {isAllDayEvent(e) ? 'All day' : `${startTime}${endTime ? ` - ${endTime}` : ''}`}
                        </p>
                        <p className="deft-label mt-0.5">
                          {getEventSourceLabel(e)}
                        </p>
                      </div>
                      {briefText && (
                        <span role="img" aria-label="Has meeting prep" className="mt-1 flex-shrink-0" style={{ color: 'var(--on-surface-variant)' }}>
                          <FileText size={12} aria-hidden="true" />
                        </span>
                      )}
                      {e.url && (
                        <a
                          href={e.url}
                          target="_blank"
                          rel="noopener noreferrer"
                          aria-label="Open source event"
                          className="deft-control relative z-[1] inline-flex flex-shrink-0 items-center justify-center rounded-full p-0.5"
                          style={{ color: 'var(--outline)' }}
                        >
                          <ExternalLink size={12} aria-hidden="true" />
                        </a>
                      )}
                    </div>

                    {e.metadata?.location && (
                      <div className="ml-4 flex items-center gap-1.5 text-[12px]"
                        style={{ color: 'var(--on-surface-variant)' }}>
                        <MapPin size={11} aria-hidden="true" />
                        <span className="min-w-0 break-words">{e.metadata.location}</span>
                      </div>
                    )}
                    {attendeeCount > 0 && (
                      <div className="ml-4 flex items-center gap-1.5 text-[12px]"
                        style={{ color: 'var(--on-surface-variant)' }}>
                        <Users size={11} aria-hidden="true" />
                        <span>{plural(attendeeCount, 'attendee')}</span>
                      </div>
                    )}
                    {briefText && (
                      <div className="ml-4 mt-1 break-words rounded-[var(--radius-md)] p-2 text-[12px] leading-relaxed"
                        style={{ background: 'var(--surface-container-low)', color: 'var(--on-surface-variant)' }}>
                        <div className="mb-1 flex flex-wrap items-center gap-x-1.5 text-[11px] font-semibold"
                          style={{ color: 'var(--on-surface)' }}>
                          <FileText size={11} aria-hidden="true" /> Meeting prep
                          <span className="font-normal" style={{ color: 'var(--outline)' }}>
                            {brief?.generator === 'fallback' ? 'Basic summary' : 'AI synthesis'}
                          </span>
                        </div>
                        {plainAutomationText(meetingPrepText(briefText)).slice(0, 200)}{plainAutomationText(meetingPrepText(briefText)).length > 200 ? '...' : ''}
                      </div>
                    )}
                  </div>
                );
              })}
            </Section>
          )}

          {tasks.length > 0 && (
            <Section title="Tasks" color={ITEM_COLORS.task}>
              {tasks.map((t) => (
                <Link
                  key={t.id}
                  href={`/tasks?task=${t.project_prefix}-${t.number}`}
                  className={`${CARD} deft-control flex items-center gap-2`}
                >
                  <StatusMark status={t.status} />
                  <span className={`min-w-0 flex-1 truncate text-[13px] ${t.status === 'done' ? 'text-[var(--outline)] line-through' : 'text-[var(--on-surface)]'}`}>
                    {t.title}
                  </span>
                  <span className="flex-shrink-0 rounded-[var(--radius-sm)] px-1 text-[11px] font-semibold leading-4"
                    style={{ color: priorityVisual(t.priority).fg, background: priorityVisual(t.priority).bg }}>
                    {priorityVisual(t.priority).label}
                  </span>
                  <RecordKey value={`${t.project_prefix}-${t.number}`} />
                </Link>
              ))}
            </Section>
          )}

          {notes.length > 0 && (
            <Section title="Documents" color={ITEM_COLORS.note}>
              {notes.map((n) => (
                <Link
                  key={n.id}
                  href={calNoteHref(n)}
                  className={`${CARD} deft-control flex items-center gap-2`}
                >
                  <span className="flex-shrink-0 text-[11px]">{n.icon || <FileText size={14} strokeWidth={1.5} aria-hidden="true" style={{ color: 'var(--outline)' }} />}</span>
                  <span className="truncate text-[13px]" style={{ color: 'var(--on-surface)' }}>
                    {n.title || 'Untitled'}
                  </span>
                </Link>
              ))}
            </Section>
          )}

          {remindersList.length > 0 && (
            <Section title="Reminders" color={ITEM_COLORS.reminder}>
              {remindersList.map((r) => (
                <div
                  key={r.id}
                  className={`${CARD} flex items-center gap-2`}
                >
                  <Bell size={12} aria-hidden="true" style={{ color: ITEM_COLORS.reminder }} />
                  <div className="min-w-0 flex-1">
                    <span className="block truncate text-[13px]" style={{ color: 'var(--on-surface)' }}>
                      {r.message}
                    </span>
                    <span className="deft-num block text-[12px] leading-4" style={{ color: 'var(--outline)' }}>
                      {formatEventTime(r.remind_at)}
                    </span>
                  </div>
                </div>
              ))}
            </Section>
          )}
        </div>
      </aside>
    </>
  );
}

function Section({ title, color, children }: { title: string; color: string; children: React.ReactNode }) {
  return (
    <section>
      <div className="mb-2 flex items-center gap-2">
        <div aria-hidden="true" className="h-2 w-2 rounded-full" style={{ background: color }} />
        <span className="deft-label">{title}</span>
      </div>
      <div className="space-y-2">
        {children}
      </div>
    </section>
  );
}
