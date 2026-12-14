'use client';

import { useState, useContext, useMemo, useRef } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import useSWR from 'swr';
import { CalEvent, eventDayKey, getEventSourceColor, getEventSourceLabel, isAllDayEvent } from '@/lib/calendar';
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
import { MenuSelect } from '@/components/controls/menu-select';
import { Callout } from '@/components/controls/callout';
import { PersonAvatar } from '@/components/person-avatar';
import { useDeftyUserId } from '@/hooks/use-defty-user-id';
import { useOverlayDismiss } from '@/components/overlay-primitives';
import {
  X, MapPin, ExternalLink, Users, Video, FileText, FilePlus,
  Clock, Edit2, Trash2,
} from 'lucide-react';
import { CreateEventModal } from './create-event-modal';

type ResponseStatus = keyof typeof RESPONSE_LABEL;
const responseOf = (status: unknown): ResponseStatus =>
  typeof status === 'string' && Object.prototype.hasOwnProperty.call(RESPONSE_LABEL, status) ? status as ResponseStatus : 'needsAction';

/** The pill's colours per response, from tokens (both themes). */
const RESPONSE_TONE: Record<ResponseStatus, string> = {
  accepted: 'var(--status-green)',
  declined: 'var(--status-red)',
  tentative: 'var(--status-yellow)',
  needsAction: 'var(--text-tertiary)',
};

/** A member as GET /api/members gives it: the people the viewer may see, with the emails a guest may not see masked (null). */
type VisibleMember = { id: string; name: string | null; email?: string | null; avatar_url?: string | null; kind?: string | null };

export function EventDetailModal({
  event, briefText, briefGenerator, onClose, onDeleted, onUpdated,
}: {
  event: CalEvent;
  briefText?: string;
  briefGenerator?: 'agent' | 'fallback' | 'native' | null;
  onClose: () => void;
  onDeleted?: () => void;
  onUpdated?: () => void;
}) {
  const [showEdit, setShowEdit] = useState(false);
  const deftyUserId = useDeftyUserId();
  const [deleting, setDeleting] = useState(false);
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
  const sourceColor = getEventSourceColor(event.source);
  const sourceLabel = getEventSourceLabel(event);
  const meta = event.metadata || {};
  const startTime = formatEventTime(meta.start || event.timestamp);
  const endTime = meta.end ? formatEventTime(meta.end) : null;
  const allDay = isAllDayEvent(event);
  const dateLabel = allDay ? formatCalendarDateLong(eventDayKey(event)) : formatFullDateLong(new Date(meta.start || event.timestamp));
  const attendees: Array<{ email?: string; displayName?: string; responseStatus?: string }> = Array.isArray(meta.attendees) ? meta.attendees : [];

  // U15 (rule C4): attendees are named only from the viewer's own GET
  // /api/members, which lists the people the viewer may see and masks the
  // emails a guest may not see; a member without an email can't match.
  const scope = useContext(AuthContext)?.sessionCacheScope ?? null;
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

  // Escape goes through the overlay stack (U8), so with the drive menu open it closes the menu, not the event.
  const panelRef = useRef<HTMLDivElement>(null);
  useOverlayDismiss({ open: true, onClose, refs: [panelRef], closeOnOutside: false });

  const handleDelete = async () => {
    if (!confirm('Delete this event?')) return;
    setDeleting(true);
    try {
      const res = await api.delete(`/api/events/${event.id}`);
      if (res.ok) onDeleted?.();
    } catch {} finally { setDeleting(false); }
  };

  // One creation at a time; on success the notes open, so the button stays busy until the page changes.
  const handleCreateNotes = async () => {
    if (creatingNotes) return;
    setCreatingNotes(true);
    setNotesError(null);
    const outcome = await createMeetingNotes(api, event.id, notesDrive?.id ?? null);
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
    <div className="fixed inset-0 z-[80] flex items-center justify-center"
      style={{ background: 'rgba(0, 0, 0, 0.5)' }}
      onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div ref={panelRef} role="dialog" aria-label={event.title}
        className="w-[calc(100vw-2rem)] max-w-[480px] rounded-xl overflow-hidden max-h-[80vh] overflow-y-auto"
        style={{ background: 'var(--card-bg, var(--surface-container-low))', border: '1px solid var(--border-default)', boxShadow: '0 25px 50px -12px rgba(0,0,0,.25)' }}>

        {/* Header */}
        <div className="px-5 py-4 flex items-start justify-between gap-3"
          style={{ borderBottom: '1px solid var(--border-default)' }}>
          <div className="flex items-start gap-3 min-w-0">
            <div className="w-3 h-3 rounded-full mt-1 flex-shrink-0"
              style={{ background: sourceColor }} />
            <div className="min-w-0">
              <h2 className="text-[15px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                {event.title}
              </h2>
              <p className="text-[11px] mt-0.5" style={{ color: 'var(--text-tertiary)' }}>
                {sourceLabel}
              </p>
            </div>
          </div>
          <button type="button" onClick={onClose} aria-label="Close" className="deft-icon-button -mr-2 -mt-2 flex-shrink-0">
            <X size={16} aria-hidden="true" />
          </button>
        </div>

        {/* Content */}
        <div className="p-5 space-y-4">
          {/* Time */}
          <div className="flex items-center gap-2.5">
            <Clock size={14} style={{ color: 'var(--text-tertiary)' }} />
            <div>
              <p className="text-[12px] font-medium" style={{ color: 'var(--text-primary)' }}>
                {dateLabel}
              </p>
              <p className="text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                {allDay ? 'All day' : `${startTime}${endTime ? ` – ${endTime}` : ''}`}
              </p>
            </div>
          </div>

          {/* Location */}
          {meta.location && (
            <div className="flex items-center gap-2.5">
              <MapPin size={14} style={{ color: 'var(--text-tertiary)' }} />
              <p className="text-[12px]" style={{ color: 'var(--text-primary)' }}>{meta.location}</p>
            </div>
          )}

          {/* Google Meet */}
          {meta.hangoutLink && (
            <div className="flex items-center gap-2.5">
              <Video size={14} style={{ color: 'var(--accent)' }} />
              <a href={meta.hangoutLink} target="_blank" rel="noopener noreferrer"
                className="text-[12px] hover:underline" style={{ color: 'var(--accent)' }}>
                Join Google Meet
              </a>
            </div>
          )}

          {/* Attendees */}
          {attendees.length > 0 && (
            <div>
              <div className="flex items-center gap-2 mb-2">
                <Users size={14} style={{ color: 'var(--text-tertiary)' }} />
                <span className="text-[11px] font-semibold" style={{ color: 'var(--text-secondary)' }}>
                  {attendeeCountLabel(attendees.length)}
                </span>
              </div>
              <ul className="ml-6 space-y-1.5" aria-label="Attendees">
                {attendees.map((a, i) => {
                  const member = a.email?.trim() ? memberByEmail.get(attendeeEmailKey(a.email)) : undefined;
                  const response = responseOf(a.responseStatus);
                  return (
                    <li key={`${a.email ?? ''}-${i}`} data-testid="event-attendee" className="flex min-w-0 items-center gap-2">
                      {member && <PersonAvatar name={member.name} avatarUrl={member.avatar_url} kind={member.kind} isDefty={member.id === deftyUserId} size={20} />}
                      <span className="min-w-0 truncate text-[12px]" style={{ color: 'var(--text-primary)' }}>
                        {attendeeLabel(a, nameByEmail)}
                      </span>
                      <span className="flex-shrink-0 rounded-full px-2 py-0.5 text-[10.5px] font-medium"
                        style={{ color: RESPONSE_TONE[response], background: `color-mix(in srgb, ${RESPONSE_TONE[response]} 14%, transparent)` }}>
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
            <div className="rounded-lg p-3"
              style={{ background: 'var(--accent-muted, rgba(99,102,241,0.08))', border: '1px solid var(--accent-muted, rgba(99,102,241,0.15))' }}>
              <div className="flex items-center gap-1.5 mb-2">
                <FileText size={12} style={{ color: 'var(--accent)' }} />
                <span className="text-[11px] font-semibold uppercase tracking-wider" style={{ color: 'var(--accent)' }}>
                  Meeting Prep
                </span>
                <span className="text-[10px]" style={{ color: 'var(--text-tertiary)' }}>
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
              <p className="text-[11px] font-semibold mb-1" style={{ color: 'var(--text-tertiary)' }}>Description</p>
              <p className="text-[12px] leading-relaxed whitespace-pre-wrap"
                style={{ color: 'var(--text-secondary)' }}>
                {event.body}
              </p>
            </div>
          )}
        </div>

        {/* Meeting notes (U15): its own section between the body and the footer, the event's main action. */}
        {notes && (
          <section aria-label="Meeting notes" className="px-5 py-3 space-y-2"
            style={{ borderTop: '1px solid var(--border-default)' }}>
            <div className="eyebrow">Meeting notes</div>
            {notes.kind === 'open' && (
              <Link href={notes.href} title={notes.title} aria-label={`${notes.label}: ${notes.title || 'Untitled'}`}
                data-testid="meeting-notes-linked"
                className="flex min-h-[44px] w-full min-w-0 items-center gap-3 rounded-[10px] border p-2 hover:opacity-90"
                style={{ borderColor: 'var(--border-default)', background: 'var(--surface-container)' }}>
                <span aria-hidden="true" className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg"
                  style={{ background: 'var(--surface-container-high)', color: 'var(--accent)' }}>
                  <FileText size={16} />
                </span>
                <span className="min-w-0 flex-1 truncate text-[13px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                  {notes.title || 'Untitled'}
                </span>
                <span className="deft-btn deft-btn-secondary deft-btn-sm shrink-0">Open</span>
              </Link>
            )}
            {notes.kind === 'create' && (
              <div data-testid="meeting-notes-create" className="flex flex-col items-stretch gap-2 sm:flex-row sm:items-center">
                <button type="button" onClick={handleCreateNotes} disabled={creatingNotes}
                  className="deft-btn deft-btn-primary w-full sm:w-auto">
                  <FilePlus size={14} aria-hidden="true" />
                  {creatingNotes ? 'Creating notes…' : showDrivePicker ? notes.label : `${notes.label} in ${MY_DRIVE}`}
                </button>
                {showDrivePicker && (
                  <div className="flex w-full min-w-0 items-center gap-2 sm:w-auto">
                    <span className="shrink-0 text-[13px]" style={{ color: 'var(--text-secondary)' }}>in</span>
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

        {/* Footer: the source link, then Edit and Delete, secondary to the Meeting notes row. */}
        {(event.url || canEdit) && (
          <div className="px-5 py-3 flex flex-wrap items-center justify-between gap-2"
            style={{ borderTop: '1px solid var(--border-default)' }}>
            <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-1.5">
              {event.url && (
                <a href={event.url} target="_blank" rel="noopener noreferrer"
                  className="flex items-center gap-1.5 text-[11px] hover:underline"
                  style={{ color: 'var(--accent)' }}>
                  <ExternalLink size={11} />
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
                <button type="button" onClick={handleDelete} disabled={deleting} className="deft-btn deft-btn-secondary deft-btn-sm"
                  style={{ color: 'var(--danger)' }}>
                  <Trash2 size={12} aria-hidden="true" />
                  {deleting ? 'Deleting...' : 'Delete'}
                </button>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
