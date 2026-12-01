// Meeting notes on a calendar event (plan Task M2; U15). The event detail's
// Meeting notes row offers the linked document the viewer can open (GET
// /api/calendar gives each event only those), and "Start meeting notes"
// otherwise, which creates the notes (POST
// /api/calendar/events/:id/document { drive_id? }) and opens them. A refusal
// comes back as a message to show, as createDocumentAndOpen's do
// (quick-actions.ts).
//
// M9 (carry-forward 3): the notes go in a drive the person picks, from the
// drives where they can create documents (edit or full access, not frozen),
// My drive first and chosen by default; My drive sends no drive_id, as before.
import type { api as ApiClient } from './api';
import { driveWrite } from './drive-actions';
import { driveLabel, type DriveListItem } from './drive-tree';
import { stripHtml } from './strip-html';

export type LinkedDocument = { id: string; title: string };

type EventWithNotes = { event_type: string; documents?: LinkedDocument[] | null };

export type MeetingNotesAction =
  | { kind: 'open'; label: 'Open meeting notes'; href: string; title: string }
  | { kind: 'create'; label: 'Start meeting notes' };

export const meetingNotesHref = (documentId: string) => `/d/${encodeURIComponent(documentId)}`;

/** What the Meeting notes row offers: the first linked notes, else starting them (calendar events only); null for anything else. */
export function meetingNotesAction(event: EventWithNotes): MeetingNotesAction | null {
  const linked = event.documents?.[0];
  if (linked) return { kind: 'open', label: 'Open meeting notes', href: meetingNotesHref(linked.id), title: linked.title };
  return event.event_type === 'calendar_event' ? { kind: 'create', label: 'Start meeting notes' } : null;
}

/** The key an attendee's email matches a member's under: trimmed and lower-cased. */
export const attendeeEmailKey = (email: string) => email.trim().toLowerCase();

/**
 * U15: how an attendee is shown. Their workspace name when their email matches
 * a member in `nameByEmail` (built only from GET /api/members, which lists the
 * people the viewer may see and masks the emails a guest may not see, so a
 * guest gets no match for a hidden person); else the calendar's display name;
 * else the email.
 */
export function attendeeLabel(a: { email?: string; displayName?: string }, nameByEmail: ReadonlyMap<string, string>): string {
  const email = a.email?.trim() || '';
  const named = email ? nameByEmail.get(attendeeEmailKey(email)) : undefined;
  if (named) return named;
  return a.displayName?.trim() || email;
}

/** The attendee's response, as plain words on a small pill. */
export const RESPONSE_LABEL: Record<'accepted' | 'declined' | 'tentative' | 'needsAction', string> = {
  accepted: 'Going',
  declined: 'Declined',
  tentative: 'Maybe',
  needsAction: 'No reply',
};

export type MeetingNotesDrive = { id: string; label: string; mine: boolean };

/** The drives the picker offers: where the person can create documents, My drive first, then by name. */
export function meetingNotesDrives(drives: readonly DriveListItem[]): MeetingNotesDrive[] {
  const writable = drives.filter((drive) => (drive.role === 'edit' || drive.role === 'full') && !drive.frozen);
  const mine = writable.filter((drive) => drive.is_mine).map((drive) => ({ id: drive.id, label: driveLabel(drive), mine: true }));
  const others = writable.filter((drive) => !drive.is_mine).map((drive) => ({ id: drive.id, label: driveLabel(drive), mine: false }))
    .sort((a, b) => a.label.localeCompare(b.label) || a.id.localeCompare(b.id));
  return [...mine, ...others];
}

export type CreateMeetingNotesOutcome = { ok: true; id: string } | { ok: false; message: string };

const FALLBACK = 'Could not create the meeting notes';

/** Creates the event's meeting notes in `driveId`, or in the caller's My drive when none is given. */
export async function createMeetingNotes(
  client: Pick<typeof ApiClient, 'post'>, eventId: string, driveId?: string | null,
): Promise<CreateMeetingNotesOutcome> {
  const path = `/api/calendar/events/${encodeURIComponent(eventId)}/document`;
  const created = await driveWrite<{ document?: { id?: string } }>(
    () => (driveId ? client.post(path, { drive_id: driveId }) : client.post(path)),
    FALLBACK,
  );
  if (!created.ok) {
    if (created.status === 503) return { ok: false, message: 'The workspace is paused right now. Try again when it resumes.' };
    if (created.status === 403) return { ok: false, message: driveId ? "You can't create documents in that drive." : "You can't create documents in your drive." };
    if (created.status === 404) return { ok: false, message: 'This event is no longer on your calendar.' };
    return { ok: false, message: created.message };
  }
  const id = created.body.document?.id;
  return id ? { ok: true, id } : { ok: false, message: FALLBACK };
}

/** "1 attendee", "2 attendees" (polish2 D4: was "1 Attendees"). */
export const attendeeCountLabel = (count: number) => `${count} ${count === 1 ? 'attendee' : 'attendees'}`;

/**
 * The meeting prep brief as plain text, line by line (polish2 D4): its chat lines go through chat's plain-text
 * formatter (stripHtml), so a mention "<@id|name>" reads "@name" and tags are stripped. The brief's own "**heading**"
 * and "- " markers stay for AutomationText. Nothing is drawn as HTML.
 */
export function meetingPrepText(text: string): string {
  return text.split('\n').map((line) => stripHtml(line)).join('\n');
}