'use client';

import { useState, useContext, useMemo } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import useSWR from 'swr';
import { CalEvent, eventDayKey, getEventTint, getEventSourceLabel, isAllDayEvent } from '@/lib/calendar';
import { formatCalendarDateLong, formatEventTime, formatFullDateLong } from '@/lib/time';
import { AutomationText } from '@/components/automation-text';
import { api } from '@/lib/api';
import { AuthContext } from '@/lib/auth-context';
import { DRIVES_KEY, fetchJson } from '@/lib/drive-actions';
import type { DriveListItem } from '@/lib/drive-tree';
import { MY_DRIVE } from '@/lib/document-copy';
import {
  attendeeCountLabel, attendeeEmailKey, attendeeLabel, createMeetingNotes, meetingNotesAction, meetingNotesDrives, meetingNotesHref,
  meetingPrepText, RESPONSE_LABEL,
} from '@/lib/meeting-notes';
import { fetchScopedJson, membersKey } from '@/components/documents/document-keys';
import { repeatOf, repeatSummary } from '@/lib/event-repeat';
import { ChoiceList } from '@/components/controls/choice-list';
import { MenuSelect } from '@/components/controls/menu-select';
import { Callout } from '@/components/controls/callout';
import { PersonAvatar } from '@/components/person-avatar';
import { AIBadge } from '@/components/ai-badge';
import { AppDialog } from '@/components/overlay-primitives';
import ConfirmDialog from '@/components/confirm-dialog';
import { useDeftyUserId } from '@/hooks/use-defty-user-id';
import {
  X, MapPin, ExternalLink, Users, Video, FileText, FilePlus,
  Clock, Edit2, Repeat, Trash2,
} from 'lucide-react';
import { CreateEventModal } from './create-event-modal';
import { EventReply } from './event-reply';
import { MeetingLinkButton } from './meeting-link-button';
import { eventAnswer, type EventAnswer } from '@/lib/event-reply';
import { meetingButton, webAddress } from '@/lib/meeting-link';
import { EventReminder } from './event-reminder';

type ResponseStatus = keyof typeof RESPONSE_LABEL;
const responseOf = (status: unknown): ResponseStatus =>
  typeof status === 'string' && Object.prototype.hasOwnProperty.call(RESPONSE_LABEL, status) ? status as ResponseStatus : 'needsAction';

/** The pill's text and soft fill per response: the fixed status pairs, readable in both modes. */
const RESPONSE_TONE: Record<ResponseStatus, 'done' | 'blocked' | 'review' | 'neutral'> = {
  accepted: 'done',
  declined: 'blocked',
  tentative: 'review',
  needsAction: 'neutral',
};

/** A member as GET /api/members gives it: the people the viewer may see, with the emails a guest may not see masked (null). */
type VisibleMember = { id: string; name: string | null; email?: string | null; avatar_url?: string | null; kind?: string | null };

/** Deleting from a repeating event: one date, or all of them. */
function DeleteDatesDialog({ title, dateLabel, onDelete, onCancel }: {
  title: string; dateLabel: string; onDelete: (onlyThisDate: boolean) => void; onCancel: () => void;
}) {
  const [choice, setChoice] = useState<'one' | 'all'>('one');
  return (
    <AppDialog
      onClose={onCancel}
      title="Delete this repeating event?"
      description={title}
      danger
      width={380}
      footer={
        <div className="flex flex-wrap justify-end gap-2">
          <button type="button" onClick={onCancel} className="deft-btn deft-btn-secondary">Cancel</button>
          <button type="button" onClick={() => onDelete(choice === 'one')} className="deft-btn deft-btn-danger">Delete</button>
        </div>
      }
    >
      <ChoiceList name="delete-dates" ariaLabel="What to delete" value={choice} onChange={setChoice}
        options={[
          { value: 'one', label: 'Only this date', description: dateLabel },
          { value: 'all', label: 'All dates', description: 'The whole event, past dates too' },
        ]} />
    </AppDialog>
  );
}

export function EventDetailModal({
  event, briefText, briefGenerator, onClose, onDeleted, onUpdated, onAnswered,
}: {
  event: CalEvent;
  briefText?: string;
  briefGenerator?: 'agent' | 'fallback' | 'native' | null;
  onClose: () => void;
  onDeleted?: () => void;
  onUpdated?: () => void;
  /** The viewer answered: the event stays open. */
  onAnswered?: () => void;
}) {
  const [showEdit, setShowEdit] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const deftyUserId = useDeftyUserId();
  const [deleting, setDeleting] = useState(false);
  const [deleteFailed, setDeleteFailed] = useState(false);
  const router = useRouter();
  const notes = meetingNotesAction(event);
  const [creatingNotes, setCreatingNotes] = useState(false);
  const [notesError, setNotesError] = useState<string | null>(null);
  // M9 (carry-forward 3): the drive the notes go in, from the drives where the person can create documents; My drive by default.
  const drivesList = useSWR<{ drives: DriveListItem[] }>(notes?.kind === 'create' ? DRIVES_KEY : null, fetchJson);
  const listedDrives = drivesList.data?.drives;
  const notesDrives = meetingNotesDrives(Array.isArray(listedDrives) ? listedDrives : []);
  const [pickedDrive, setPickedDrive] = useState<string | null>(null);
  // Nothing picked, or a drive no longer offered: My drive (the default, sent as no drive).
  const notesDrive = notesDrives.find((drive) => drive.id === pickedDrive && !drive.mine) ?? null;
  // U15: the picker shows only when a drive other than My drive is offered; '' stands for My drive.
  const otherDrives = notesDrives.filter((drive) => !drive.mine);
  const showDrivePicker = otherDrives.length > 0;
  const driveOptions = [{ value: '', label: MY_DRIVE }, ...otherDrives.map((drive) => ({ value: drive.id, label: drive.label }))];

  const isNative = event.source === 'native';
  // Only the event's own user can change it; an attendee sees it read-only.
  const canEdit = isNative && event.viewer_is_owner !== false;
  const tint = getEventTint(event.source);
  const sourceLabel = getEventSourceLabel(event);
  const meta = event.metadata || {};
  const startTime = formatEventTime(meta.start || event.timestamp);
  const endTime = meta.end ? formatEventTime(meta.end) : null;
  const allDay = isAllDayEvent(event);
  const meeting = meetingButton(event);
  const locationLink = webAddress(meta.location);
  const repeat = repeatOf(event);
  const dateLabel = allDay ? formatCalendarDateLong(eventDayKey(event)) : formatFullDateLong(new Date(meta.start || event.timestamp));
  const attendees: Array<{ email?: string; displayName?: string; responseStatus?: string }> = Array.isArray(meta.attendees) ? meta.attendees : [];

  // The viewer's own entry, by the address they sign in with, and the answer they gave here a moment ago.
  const auth = useContext(AuthContext);
  const ownEmail = attendeeEmailKey(auth?.user?.email ?? '');
  const isOwn = (a: { email?: string }) => Boolean(ownEmail && a.email && attendeeEmailKey(a.email) === ownEmail);
  const [answered, setAnswered] = useState<EventAnswer | null>(null);
  const ownAnswer = answered ?? eventAnswer(attendees.find(isOwn)?.responseStatus);

  // U15 (rule C4): attendees are named only from the viewer's own GET
  // /api/members, which lists the people the viewer may see and masks the
  // emails a guest may not see; a member without an email can't match.
  const scope = auth?.sessionCacheScope ?? null;
  const members = useSWR<VisibleMember[]>(attendees.length > 0 ? membersKey(scope) : null, fetchScopedJson, { revalidateOnFocus: false });
  const memberByEmail = useMemo(() => {
    const byEmail = new Map<string, VisibleMember & { name: string }>();
    for (const member of Array.isArray(members.data) ? members.data : []) {
      const email = typeof member.email === 'string' ? member.email.trim() : '';
      const name = typeof member.name === 'string' ? member.name.trim() : '';
      if (email && name) byEmail.set(attendeeEmailKey(email), { ...member, name });
    }
    return byEmail;
  }, [members.data]);
  const nameByEmail = useMemo(() => new Map<string, string>([...memberByEmail].map(([email, member]): [string, string] => [email, member.name])), [memberByEmail]);

  const handleDelete = async (onlyThisDate: boolean) => {
    setConfirmingDelete(false);
    setDeleting(true);
    setDeleteFailed(false);
    try {
      const which = !event.event_date ? '' : onlyThisDate ? `?date=${event.event_date}` : '?all_dates=true';
      const res = await api.delete(`/api/events/${event.id}${which}`);
      if (res.ok) onDeleted?.();
      else setDeleteFailed(true);
    } catch {
      setDeleteFailed(true);
    } finally { setDeleting(false); }
  };

  // One creation at a time; on success the notes open, so the button stays busy until the page changes.
  const handleCreateNotes = async () => {
    if (creatingNotes) return;
    setCreatingNotes(true);
    setNotesError(null);
    const outcome = await createMeetingNotes(api, event.id, notesDrive?.id ?? null, event.event_date);
    if (outcome.ok) {
      router.push(meetingNotesHref(outcome.id));
      return;
    }
    setNotesError(outcome.message);
    setCreatingNotes(false);
  };

  if (showEdit && canEdit) {
    return (
      <CreateEventModal
        onClose={() => setShowEdit(false)}
        onCreated={() => { setShowEdit(false); onUpdated?.(); }}
        editEvent={event}
      />
    );
  }

  return (
    <>
      <AppDialog
        onClose={onClose}
        title={event.title}
        width={480}
        headerActions={
          <button type="button" onClick={onClose} aria-label="Close" className="deft-icon-button -mr-2 flex-shrink-0">
            <X size={16} aria-hidden="true" />
          </button>
        }
        footer={(event.url || canEdit) ? (
          // Footer: the source link, then Edit and Delete, secondary to the Meeting notes row.
          <div className="flex flex-wrap items-center justify-between gap-2 pt-3"
            style={{ borderTop: '1px solid var(--ghost-border)' }}>
            <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-1.5">
              {event.url && (
                <a href={event.url} target="_blank" rel="noopener noreferrer"
                  className="deft-control flex items-center gap-1.5 text-[12px] hover:underline"
                  style={{ color: 'var(--primary)' }}>
                  <ExternalLink size={12} aria-hidden="true" />
                  Open source event
                </a>
              )}
            </div>
            {canEdit && (
              <div className="flex items-center gap-2">
                <button type="button" onClick={() => setShowEdit(true)} className="deft-btn deft-btn-secondary deft-btn-sm">
                  <Edit2 size={12} aria-hidden="true" />
                  Edit
                </button>
                <button type="button" onClick={() => setConfirmingDelete(true)} disabled={deleting} aria-busy={deleting || undefined}
                  className="deft-btn deft-btn-ghost deft-btn-sm text-[var(--danger)]">
                  <Trash2 size={12} aria-hidden="true" />
                  {deleting ? 'Deleting...' : 'Delete'}
                </button>
              </div>
            )}
          </div>
        ) : undefined}
      >
        <div className="space-y-4 break-words">
          {/* Where the event comes from */}
          <p className="deft-label -mt-2 flex items-center gap-2">
            <span aria-hidden="true" className="h-2.5 w-2.5 flex-shrink-0 rounded-full" style={{ background: tint.fg }} />
            {sourceLabel}
          </p>

          {/* Time */}
          <div className="flex items-center gap-2.5">
            <Clock size={14} aria-hidden="true" style={{ color: 'var(--outline)' }} />
            <div>
              <p className="text-[13px] font-medium leading-[18px]" style={{ color: 'var(--on-surface)' }}>
                {dateLabel}
              </p>
              <p className="deft-num text-[12px] leading-4" style={{ color: 'var(--on-surface-variant)' }}>
                {allDay ? 'All day' : `${startTime}${endTime ? ` – ${endTime}` : ''}`}
              </p>
            </div>
          </div>

          {event.viewer_can_reply && (
            <section aria-label="Your answer">
              <p className="mb-1.5 text-[12px] font-semibold" style={{ color: 'var(--on-surface-variant)' }}>{repeat ? 'Are you going? One answer counts for all dates.' : 'Are you going?'}</p>
              <EventReply eventId={event.id} title={event.title} answer={ownAnswer} onAnswered={(answer) => { setAnswered(answer); onAnswered?.(); }} />
            </section>
          )}

          {/* How it repeats */}
          {repeat && (
            <div className="flex items-center gap-2.5">
              <Repeat size={14} aria-hidden="true" className="flex-shrink-0" style={{ color: 'var(--outline)' }} />
              <p className="min-w-0 text-[13px]" style={{ color: 'var(--on-surface)' }}>{repeatSummary(repeat)}</p>
            </div>
          )}

          {/* The viewer's own reminder */}
          {event.event_type === 'calendar_event' && <EventReminder event={event} scope={scope} />}

          {/* Location */}
          {meta.location && (
            <div className="flex items-center gap-2.5">
              <MapPin size={14} aria-hidden="true" className="flex-shrink-0" style={{ color: 'var(--outline)' }} />
              <p className="min-w-0 text-[13px]" style={{ color: 'var(--on-surface)' }}>
                {locationLink
                  ? <a href={locationLink.href} target="_blank" rel="noopener noreferrer" className="[overflow-wrap:anywhere] hover:underline" style={{ color: 'var(--primary)' }}>{meta.location}</a>
                  : meta.location}
              </p>
            </div>
          )}

          {/* Meeting link: one button that says where it goes */}
          {meeting && (
            <div className="flex min-w-0 flex-wrap items-center gap-2.5">
              <Video size={14} aria-hidden="true" className="flex-shrink-0" style={{ color: 'var(--outline)' }} />
              <MeetingLinkButton meeting={meeting} />
            </div>
          )}

          {/* Attendees */}
          {attendees.length > 0 && (
            <div>
              <div className="flex items-center gap-2 mb-2">
                <Users size={14} aria-hidden="true" style={{ color: 'var(--outline)' }} />
                <span className="text-[12px] font-semibold" style={{ color: 'var(--on-surface-variant)' }}>
                  {attendeeCountLabel(attendees.length)}
                </span>
              </div>
              <ul className="ml-6 space-y-1.5" aria-label="Attendees">
                {attendees.map((a, i) => {
                  const member = a.email?.trim() ? memberByEmail.get(attendeeEmailKey(a.email)) : undefined;
                  const response = responseOf(event.viewer_can_reply && isOwn(a) ? ownAnswer : a.responseStatus);
                  return (
                    <li key={`${a.email ?? ''}-${i}`} data-testid="event-attendee" className="flex min-w-0 items-center gap-2">
                      {member && <PersonAvatar name={member.name} avatarUrl={member.avatar_url} kind={member.kind} isDefty={member.id === deftyUserId} size={20} />}
                      <span className="min-w-0 truncate text-[13px]" style={{ color: 'var(--on-surface)' }}>
                        {attendeeLabel(a, nameByEmail)}
                      </span>
                      {member?.kind === 'agent' && <AIBadge />}
                      <span className="flex-shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium"
                        style={{ color: `var(--status-${RESPONSE_TONE[response]}-fg)`, background: `var(--status-${RESPONSE_TONE[response]}-bg)` }}>
                        {RESPONSE_LABEL[response]}
                      </span>
                    </li>
                  );
                })}
              </ul>
            </div>
          )}

          {/* Meeting prep brief */}
          {briefText && (
            <div className="rounded-[var(--radius-md)] p-3 text-[13px]" style={{ background: 'var(--surface-container-low)' }}>
              <div className="flex flex-wrap items-center gap-1.5 mb-2">
                <FileText size={12} aria-hidden="true" style={{ color: 'var(--on-surface-variant)' }} />
                <span className="text-[12px] font-semibold" style={{ color: 'var(--on-surface)' }}>
                  Meeting prep
                </span>
                <span className="text-[11px]" style={{ color: 'var(--outline)' }}>
                  {briefGenerator === 'fallback' ? 'Basic summary' : 'AI synthesis'}
                </span>
              </div>
              {/* Polish2 D4: chat lines as plain text (mentions as @name, no tags), never raw markup. */}
              <AutomationText text={meetingPrepText(briefText)} />
            </div>
          )}

          {/* Description */}
          {event.body && (
            <div>
              <p className="deft-label mb-1">Description</p>
              <p className="text-[13px] leading-relaxed whitespace-pre-wrap"
                style={{ color: 'var(--on-surface-variant)' }}>
                {event.body}
              </p>
            </div>
          )}

          {/* Meeting notes (U15): its own section between the body and the footer, the event's main action. */}
          {notes && (
            <section aria-label="Meeting notes" className="space-y-2 pt-3"
              style={{ borderTop: '1px solid var(--ghost-border)' }}>
              <div className="deft-label">Meeting notes</div>
              {notes.kind === 'open' && (
                <Link href={notes.href} title={notes.title} aria-label={`${notes.label}: ${notes.title || 'Untitled'}`}
                  data-testid="meeting-notes-linked"
                  className="flex min-h-[44px] w-full min-w-0 items-center gap-3 rounded-[var(--radius-md)] border p-2 transition hover:brightness-95"
                  style={{ borderColor: 'var(--ghost-border)', background: 'var(--surface-container)' }}>
                  <span aria-hidden="true" className="flex h-8 w-8 shrink-0 items-center justify-center rounded-[var(--radius-md)]"
                    style={{ background: 'var(--surface-container-high)', color: 'var(--on-surface-variant)' }}>
                    <FileText size={16} />
                  </span>
                  <span className="min-w-0 flex-1 truncate text-[13px] font-semibold" style={{ color: 'var(--on-surface)' }}>
                    {notes.title || 'Untitled'}
                  </span>
                  <span className="deft-btn deft-btn-secondary deft-btn-sm shrink-0">Open</span>
                </Link>
              )}
              {notes.kind === 'create' && (
                <div data-testid="meeting-notes-create" className="flex flex-col items-stretch gap-2 max-[720px]:gap-y-3 pointer-coarse:gap-y-3 sm:flex-row sm:items-center">
                  <button type="button" onClick={handleCreateNotes} disabled={creatingNotes} aria-busy={creatingNotes || undefined}
                    className="deft-btn deft-btn-primary w-full sm:w-auto">
                    <FilePlus size={14} aria-hidden="true" />
                    {creatingNotes ? 'Creating notes…' : showDrivePicker ? notes.label : `${notes.label} in ${MY_DRIVE}`}
                  </button>
                  {showDrivePicker && (
                    <div className="flex w-full min-w-0 items-center gap-2 sm:w-auto">
                      <span className="shrink-0 text-[13px]" style={{ color: 'var(--on-surface-variant)' }}>in</span>
                      <div className="flex min-w-0 flex-1 sm:max-w-[14rem] [&>button]:min-w-0 [&>button]:flex-1 [&>button>span]:truncate">
                        <MenuSelect
                          ariaLabel="Drive for the meeting notes"
                          size="md"
                          value={notesDrive?.id ?? ''}
                          options={driveOptions}
                          onChange={(value) => setPickedDrive(value || null)}
                          disabled={creatingNotes}
                        />
                      </div>
                    </div>
                  )}
                </div>
              )}
              {notesError && <Callout tone="error" urgent>{notesError}</Callout>}
            </section>
          )}

          {deleteFailed && <Callout tone="error" urgent>Couldn&apos;t delete the event.</Callout>}
        </div>
      </AppDialog>

      {confirmingDelete && event.event_date && (
        <DeleteDatesDialog title={event.title} dateLabel={dateLabel}
          onDelete={(onlyThisDate) => { void handleDelete(onlyThisDate); }} onCancel={() => setConfirmingDelete(false)} />
      )}
      {confirmingDelete && !event.event_date && (
        <ConfirmDialog
          title="Delete this event?"
          message={event.title}
          confirmLabel="Delete"
          danger
          onConfirm={() => { void handleDelete(false); }}
          onCancel={() => setConfirmingDelete(false)}
        />
      )}
    </>
  );
}
