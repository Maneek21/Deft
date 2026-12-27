'use client';

import { useState, useEffect, useRef, useCallback, useId } from 'react';
import { api } from '@/lib/api';
import { createNativeCreateIntent } from '@/lib/native-create-intent';
import { calendarMemberDisplayName, calendarMemberMatches } from '@/lib/calendar-members';
import { dayAfter, type CalEvent } from '@/lib/calendar';
import { eventFormDefaults, eventSaveTarget } from '@/lib/calendar-event-form';
import { channelIdOf, CLOSED_CHANNEL, meetingLinkChange, webAddress } from '@/lib/meeting-link';
import { MenuSelect } from '@/components/controls/menu-select';
import { dateKeyInUserTimezone, getUserTimezone, userWallTimeToIso } from '@/lib/time';
import { sameZone } from '@/lib/time-zones';
import { canRepeat, dayInZone, isLateMonthDay, MAX_REPEAT_COUNT, REPEAT_LABEL, repeatForm, repeatOf, repeatToSave, wholeEvent } from '@/lib/event-repeat';
import { X, Users } from 'lucide-react';
import { PersonAvatar } from '../person-avatar';
import { AIBadge } from '../ai-badge';
import ConfirmDialog from '../confirm-dialog';
import { AppDialog } from '../overlay-primitives';
import { Callout } from '../controls/callout';
import { useDeftyUserId } from '@/hooks/use-defty-user-id';
import { useLeaveQuestion } from '@/lib/use-leave-question';
import { useIsGuest } from '@/hooks/use-is-guest';

type OrgMember = { id: string; name: string | null; email: string | null; avatar_url: string | null; kind?: string | null };

const LABEL = 'deft-label mb-1 block';

/** The day in `zone` on which an event at this date and time begins; the date itself while they are not a time yet. */
function firstDayIn(zone: string, date: string, time: string): string {
  try {
    return dayInZone(userWallTimeToIso(date, time), zone);
  } catch {
    return date;
  }
}

export function CreateEventModal({
  onClose, onCreated, defaultDate, defaultStart, defaultEndDate, defaultEnd, editEvent,
}: {
  onClose: () => void;
  /** It is saved. `left`: the person closed the window before the answer came, so what is open now is another one. */
  onCreated?: (left: boolean) => void;
  defaultDate?: string;
  defaultStart?: string;
  /** The day of the end, when it is not the day of the start. */
  defaultEndDate?: string;
  defaultEnd?: string;
  editEvent?: CalEvent;
}) {
  const today = new Date();
  const deftyUserId = useDeftyUserId();
  const fieldId = useId();
  const todayStr = dateKeyInUserTimezone(today);

  const initial = editEvent ? eventFormDefaults(wholeEvent(editEvent)) : null;
  const savedRepeat = editEvent ? repeatOf(editEvent) : null;
  const [repeat, setRepeat] = useState(() => repeatForm(savedRepeat));
  const repeats = repeat.frequency !== 'none';
  // A series keeps the time zone it was made in: its days are days there.
  const zone = savedRepeat?.timezone ?? getUserTimezone();
  const [title, setTitle] = useState(initial?.title ?? '');
  const [date, setDate] = useState(initial?.date ?? defaultDate ?? todayStr);
  const [endDate, setEndDate] = useState(initial?.endDate ?? defaultEndDate ?? defaultDate ?? todayStr);
  const lastDate = useRef(date);
  const [startTime, setStartTime] = useState(initial?.startTime ?? defaultStart ?? '09:00');
  const [endTime, setEndTime] = useState(initial?.endTime ?? defaultEnd ?? '10:00');
  const [description, setDescription] = useState(initial?.description ?? '');
  const [location, setLocation] = useState(initial?.location ?? '');
  const [linkBefore] = useState(() => {
    const stored: unknown = editEvent?.metadata?.hangoutLink;
    const channel = editEvent?.meeting_channel === null ? CLOSED_CHANNEL : channelIdOf(stored) ?? '';
    return { url: channel || typeof stored !== 'string' ? '' : stored, channel };
  });
  const [link, setLink] = useState(linkBefore);
  const [channels, setChannels] = useState<Array<{ value: string; label: string }>>([]);
  const [attendees, setAttendees] = useState<OrgMember[]>(initial?.attendees ?? []);
  const [allMembers, setAllMembers] = useState<OrgMember[]>([]);
  const [membersRead, setMembersRead] = useState(false);
  const [attendeeSearch, setAttendeeSearch] = useState('');
  const [showAttendeeDropdown, setShowAttendeeDropdown] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);
  const createIntentRef = useRef(createNativeCreateIntent('event:create-modal'));
  const left = useRef(false);
  useEffect(() => { left.current = false; return () => { left.current = true; }; }, []);
  const leave = () => {
    // Closed while a request is under way, its key stays: the event may be made yet.
    if (!submitting) createIntentRef.current.cancel();
    onClose();
  };
  // What the person has put in, as text: nothing drops it without a question.
  const filledIn = JSON.stringify([title.trim(), date, endDate, startTime, endTime, repeats ? repeat : null, location.trim(), link, description.trim(), attendees.map((a) => a.id)]);
  const [filledAtFirst] = useState(filledIn);
  const asks = filledIn !== filledAtFirst;
  // What happens after the window is closed: nothing more, or the way out that was taken (a link, Back).
  const [leaving, setLeaving] = useState<(() => void) | null>(null);
  const letLeave = useLeaveQuestion(asks, useCallback((next: () => void) => setLeaving(() => next), []), 'event');
  const handleClose = () => { if (asks) setLeaving(() => () => undefined); else leave(); };

  useEffect(() => {
    api.get('/api/members').then(async res => {
      if (!res.ok) return;
      setAllMembers(await res.json());
      setMembersRead(true);
    }).catch(() => {});
    // The channels the person is in: without them the field takes a web address.
    api.get('/api/spaces').then(async res => {
      if (!res.ok) return;
      const spaces = await res.json() as Array<{ id: string; name: string | null; type: string }>;
      setChannels(spaces.filter((space) => space.type === 'public' || space.type === 'private')
        .map((space) => ({ value: space.id, label: `#${space.name ?? ''}` })).sort((a, b) => a.label.localeCompare(b.label)));
    }).catch(() => {});
  }, []);

  // Attendees are invited by email address. A guest receives no one's email
  // but their own (GET /api/members), so only people with one are offered.
  const filteredMembers = allMembers.filter(m =>
    Boolean(m.email) &&
    !attendees.some(a => a.id === m.id) &&
    calendarMemberMatches(m, attendeeSearch)
  );

  // Known only once the members are read, and never to a guest, whose list leaves people and their addresses out.
  const isGuest = useIsGuest();
  const outside = !membersRead || isGuest ? [] : attendees.filter((a) =>
    !allMembers.some((m) => m.email && a.email && m.email.trim().toLowerCase() === a.email.trim().toLowerCase()));

  // A stored channel that is not in the person's own list keeps its place in the menu, by name only when they can open it.
  const kept = linkBefore.channel && !channels.some((channel) => channel.value === linkBefore.channel)
    ? [{ value: linkBefore.channel, label: editEvent?.meeting_channel?.name ? `#${editEvent.meeting_channel.name}` : 'A channel you can’t open' }] : [];
  const linkPlaces = [{ value: '', label: 'A web address' }, ...[...kept, ...channels].map((channel) => ({ ...channel, group: 'Channels' }))];

  /** The first date where the series is. */
  const firstDay = firstDayIn(zone, date, startTime);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!title.trim() || !date || !endDate || !startTime || !endTime || submitting) return;

    setSubmitting(true);
    setError('');

    try {
      const start = userWallTimeToIso(date, startTime);
      const end = userWallTimeToIso(endDate, endTime);
      if (end <= start) throw new Error('End must be after start');
      const repeatChoice = repeatToSave(repeat, firstDay, zone);
      if ('error' in repeatChoice) throw new Error(repeatChoice.error);
      const repeatChanged = editEvent ? JSON.stringify(repeat) !== JSON.stringify(repeatForm(savedRepeat)) : repeats;

      const linkChange = meetingLinkChange(linkBefore, link);
      if (linkChange.meeting_link && 'url' in linkChange.meeting_link && webAddress(linkChange.meeting_link.url)?.protocol !== 'https:') {
        throw new Error('The meeting link must start with https://');
      }

      const originalAttendeeEmails = editEvent
        ? (editEvent.metadata?.attendees ?? []).map((a: { email?: string }) => a.email ?? '').filter(Boolean).sort()
        : [];
      const attendeeEmails = attendees.map((a) => a.email ?? '').filter(Boolean).sort();
      const attendeesChanged = !editEvent || originalAttendeeEmails.join('\n') !== attendeeEmails.join('\n');

      const body = {
        title: title.trim(),
        start,
        end,
        description: editEvent ? description.trim() : description.trim() || undefined,
        location: editEvent ? location.trim() : location.trim() || undefined,
        metadata: attendeesChanged ? {
          attendees: attendees.map(a => ({
            name: calendarMemberDisplayName(a),
            email: a.email ?? '',
          })),
        } : undefined,
        ...linkChange,
        repeat: repeatChanged ? repeatChoice.repeat : undefined,
        all_dates: savedRepeat ? true : undefined,
      };
      const target = eventSaveTarget(editEvent?.id);
      const intentKey = editEvent ? null : await createIntentRef.current.keyFor(body);
      const res = await (target.method === 'patch'
        ? api.patch(target.path, body)
        : api.post('/api/events', body, { headers: { 'Idempotency-Key': intentKey! } }))
        // The browser's own words say nothing to people.
        .catch(() => { throw new Error(`The event was not ${editEvent ? 'saved' : 'created'}. Check your connection and try again.`); });

      if (res.ok) {
        if (intentKey) createIntentRef.current.acknowledgeSuccess(intentKey);
        onCreated?.(left.current);
      } else {
        const data = await res.json().catch(() => null);
        setError(data?.error || (editEvent ? 'Failed to save event' : 'Failed to create event'));
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Failed to save event');
    } finally {
      setSubmitting(false);
    }
  };

  return (<>
    <AppDialog
      onClose={handleClose}
      title={editEvent ? 'Edit event' : 'New event'}
      width={420}
      initialFocusRef={inputRef}
      headerActions={
        <button type="button" onClick={handleClose} aria-label="Close" className="deft-icon-button -mr-2 flex-shrink-0">
          <X size={16} aria-hidden="true" />
        </button>
      }
      // The actions stay in view while the form scrolls, and what went wrong is said beside them.
      footer={
        <div className="pt-3" style={{ borderTop: '1px solid var(--ghost-border)' }}>
          {error && (
            <p role="alert" className="mb-2 text-[12px]" style={{ color: 'var(--status-blocked-fg)' }}>{error}</p>
          )}
          <div className="flex flex-wrap justify-end gap-2">
            <button type="button" onClick={handleClose} className="deft-btn deft-btn-ghost">
              Cancel
            </button>
            <button type="submit" form={`${fieldId}-form`} disabled={!title.trim() || submitting} aria-busy={submitting || undefined}
              className="deft-btn deft-btn-primary">
              {submitting ? (editEvent ? 'Saving...' : 'Creating...') : (editEvent ? 'Save changes' : 'Create event')}
            </button>
          </div>
        </div>
      }
    >
      <form id={`${fieldId}-form`} onSubmit={handleSubmit} className="space-y-3">
        {savedRepeat && <Callout tone="info">This event repeats. What you change here changes on all its dates.</Callout>}
        <p className="deft-label">Times in {getUserTimezone()}</p>
        {repeats && !sameZone(zone, getUserTimezone()) && (
          <p className="text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>The dates it repeats on are in {zone} time.</p>
        )}
        <div>
          <label htmlFor={`${fieldId}-title`} className={LABEL}>Title</label>
          <input id={`${fieldId}-title`} ref={inputRef} value={title} onChange={(e) => setTitle(e.target.value)}
            placeholder="Event title"
            className="deft-input"
          />
        </div>

        <div className="grid grid-cols-2 gap-3">
          <div>
            <label htmlFor={`${fieldId}-date`} className={LABEL}>{repeats ? 'First date' : 'Date'}</label>
            <input id={`${fieldId}-date`} type="date" value={date} onChange={(e) => {
              const nextDate = e.target.value;
              setDate(nextDate);
              // Empty while a date is being typed.
              if (!nextDate) return;
              const before = lastDate.current;
              lastDate.current = nextDate;
              // The end moves along on the same day, and at the midnight that ends it.
              setEndDate((current) => current === before ? nextDate
                : current === dayAfter(before) && endTime === '00:00' ? dayAfter(nextDate) : current);
            }}
              className="deft-input"
            />
          </div>
          <div>
            <label htmlFor={`${fieldId}-start`} className={LABEL}>Start</label>
            <input id={`${fieldId}-start`} type="time" value={startTime} onChange={(e) => setStartTime(e.target.value)}
              className="deft-input"
            />
          </div>
          <div>
            <label htmlFor={`${fieldId}-end-date`} className={LABEL}>End date</label>
            <input id={`${fieldId}-end-date`} type="date" value={endDate} onChange={(e) => setEndDate(e.target.value)}
              className="deft-input"
            />
          </div>
          <div>
            <label htmlFor={`${fieldId}-end`} className={LABEL}>End</label>
            <input id={`${fieldId}-end`} type="time" value={endTime} onChange={(e) => setEndTime(e.target.value)}
              className="deft-input"
            />
          </div>
        </div>

        {(!editEvent || canRepeat(editEvent)) && (
          <div className="space-y-3">
            <div className={repeats ? 'grid gap-3 sm:grid-cols-2' : undefined}>
              <div className="min-w-0">
                <span className={LABEL} aria-hidden="true">Repeats</span>
                <MenuSelect ariaLabel="Repeats" fullWidth value={repeat.frequency}
                  options={[
                    { value: 'none', label: 'Does not repeat' },
                    { value: 'daily', label: REPEAT_LABEL.daily },
                    { value: 'weekly', label: REPEAT_LABEL.weekly },
                    { value: 'monthly', label: REPEAT_LABEL.monthly },
                  ]}
                  onChange={(frequency) => setRepeat((current) => ({ ...current, frequency }))} />
              </div>
              {repeats && (
                <div className="min-w-0">
                  <span className={LABEL} aria-hidden="true">Ends</span>
                  <MenuSelect ariaLabel="Ends" fullWidth value={repeat.ends}
                    options={[{ value: 'never', label: 'Never' }, { value: 'until', label: 'On a date' }, { value: 'count', label: 'After a number of times' }]}
                    onChange={(ends) => setRepeat((current) => ({ ...current, ends }))} />
                </div>
              )}
            </div>
            {repeats && repeat.ends === 'until' && (
              <div>
                <label htmlFor={`${fieldId}-until`} className={LABEL}>Last date</label>
                <input id={`${fieldId}-until`} type="date" value={repeat.until} min={firstDay} required
                  onChange={(e) => { const until = e.target.value; setRepeat((current) => ({ ...current, until })); }}
                  className="deft-input"
                />
              </div>
            )}
            {repeats && repeat.ends === 'count' && (
              <div>
                <label htmlFor={`${fieldId}-count`} className={LABEL}>Number of times</label>
                <input id={`${fieldId}-count`} type="number" inputMode="numeric" value={repeat.count} min={1} max={MAX_REPEAT_COUNT} step={1} required
                  onChange={(e) => { const count = e.target.value; setRepeat((current) => ({ ...current, count })); }}
                  className="deft-input"
                />
              </div>
            )}
            {repeat.frequency === 'monthly' && isLateMonthDay(firstDay) && (
              <p className="text-[12px]" style={{ color: 'var(--on-surface-variant)' }}>In a shorter month it is on the last day.</p>
            )}
          </div>
        )}

        <div>
          <label htmlFor={`${fieldId}-location`} className={LABEL}>Location</label>
          <input id={`${fieldId}-location`} value={location} onChange={(e) => setLocation(e.target.value)}
            placeholder="Add location"
            className="deft-input"
          />
        </div>

        <div role="group" aria-labelledby={`${fieldId}-link-label`}>
          <span id={`${fieldId}-link-label`} className={LABEL}>Meeting link</span>
          {linkPlaces.length > 1 && (
            <MenuSelect ariaLabel="Where the meeting is" value={link.channel} options={linkPlaces} fullWidth
              onChange={(channel) => setLink((now) => ({ ...now, channel }))} />
          )}
          {/* A text field: the form checks the address itself, and an old one stays as it is until it is changed. */}
          {!link.channel && (
            <input aria-label="Meeting link address" type="text" inputMode="url" maxLength={2000} value={link.url} onChange={(e) => setLink({ url: e.target.value, channel: '' })}
              placeholder="https://"
              className={`deft-input ${linkPlaces.length > 1 ? 'mt-2' : ''}`}
            />
          )}
        </div>

        <div>
          <label htmlFor={`${fieldId}-description`} className={LABEL}>Description</label>
          <textarea id={`${fieldId}-description`} value={description} onChange={(e) => setDescription(e.target.value)}
            placeholder="Add description"
            rows={3}
            className="deft-input resize-none"
          />
        </div>

        {/* Attendees */}
        <div>
          <label htmlFor={`${fieldId}-attendees`} className={LABEL}>
            <Users size={12} aria-hidden="true" className="mr-1 inline" />Attendees
          </label>
          {attendees.length > 0 && (
            <div className="mb-2 mt-1.5 flex flex-wrap gap-x-2 gap-y-3">
              {/* Rows are 12 px apart, so that the remove buttons' 44 px reaches never meet. */}
              {attendees.map((a) => {
                // An event being edited gives names and addresses only: the member list says who is an agent.
                const kind = a.kind ?? allMembers.find((m) => m.id === a.id || (a.email && m.email === a.email))?.kind;
                return (
                  <span key={a.id} data-testid="attendee-chip" className="deft-chip h-8 whitespace-nowrap">
                    <span className="min-w-0 truncate">{calendarMemberDisplayName(a)}</span>
                    {kind === 'agent' && <AIBadge />}
                    <button type="button" aria-label={`Remove ${calendarMemberDisplayName(a)}`}
                      onClick={() => setAttendees(prev => prev.filter(x => x.id !== a.id))}
                      className="relative -mr-1 inline-flex h-6 w-6 flex-shrink-0 items-center justify-center rounded-full hover:opacity-70 before:absolute before:left-1/2 before:top-1/2 before:h-11 before:w-11 before:-translate-x-1/2 before:-translate-y-1/2 before:content-['']">
                      <X size={12} aria-hidden="true" />
                    </button>
                  </span>
                );
              })}
            </div>
          )}
          {outside.length > 0 && (
            <p role="note" className="mb-2 text-[12px] leading-4 [overflow-wrap:anywhere]" style={{ color: 'var(--on-surface-variant)' }}>
              <span className="font-semibold">{outside.map(calendarMemberDisplayName).join(', ')}</span>
              {' '}Not in this workspace: they won&apos;t be told.
            </p>
          )}
          <div className="relative">
            <input
              id={`${fieldId}-attendees`}
              value={attendeeSearch}
              onChange={e => { setAttendeeSearch(e.target.value); setShowAttendeeDropdown(true); }}
              onFocus={() => setShowAttendeeDropdown(true)}
              placeholder="Search members..."
              className="deft-input"
            />
            {showAttendeeDropdown && filteredMembers.length > 0 && (
              <>
                <div className="fixed inset-0 z-10" onClick={() => setShowAttendeeDropdown(false)} />
                {/* Opening near the footer, the list is brought into the form's view. */}
                <div ref={(list) => list?.scrollIntoView?.({ block: 'nearest' })}
                  className="deft-menu-surface absolute left-0 right-0 top-full z-20 mt-1 max-h-32 overflow-y-auto p-1">
                  {filteredMembers.slice(0, 8).map(m => (
                    <button key={m.id} type="button"
                      onClick={() => { setAttendees(prev => [...prev, m]); setAttendeeSearch(''); setShowAttendeeDropdown(false); }}
                      className="deft-menu-item flex w-full flex-wrap items-center gap-x-2 px-2 py-1 text-left text-[13px]">
                      <PersonAvatar name={calendarMemberDisplayName(m)} avatarUrl={m.avatar_url} kind={m.kind} isDefty={m.id === deftyUserId} size={20} />
                      <span className="min-w-0 break-words">{calendarMemberDisplayName(m)}</span>
                      {m.kind === 'agent' && <AIBadge />}
                      <span className="ml-auto min-w-0 break-all text-[12px]" style={{ color: 'var(--outline)' }}>{m.email}</span>
                    </button>
                  ))}
                </div>
              </>
            )}
          </div>
        </div>
      </form>
    </AppDialog>
    {leaving && (
      <ConfirmDialog
        title="Leave without saving?"
        message={submitting ? 'This event is still being saved. If that fails after you leave, what you filled in is lost.'
          : editEvent ? 'Your changes to this event will be lost.' : 'What you filled in for this event will be lost.'}
        confirmLabel="Leave"
        cancelLabel="Keep editing"
        danger
        onConfirm={() => { letLeave(); leave(); leaving(); }}
        onCancel={() => setLeaving(null)}
      />
    )}
  </>);
}
