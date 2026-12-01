import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  attendeeCountLabel, attendeeLabel, createMeetingNotes, meetingNotesAction, meetingNotesDrives, meetingPrepText, RESPONSE_LABEL,
} from './meeting-notes';
import type { DriveListItem } from './drive-tree';

// The event detail's Meeting notes row (plan Task M2; U15): "Open meeting
// notes" when the event has notes the viewer can open, "Start meeting notes"
// otherwise.

test('the row opens the first linked notes, or offers to start them on a calendar event', () => {
  assert.deepEqual(meetingNotesAction({ event_type: 'calendar_event', documents: [{ id: 'd 1', title: 'Sync — 4 Dec 2026' }, { id: 'd2', title: 'Other' }] }),
    { kind: 'open', label: 'Open meeting notes', href: '/d/d%201', title: 'Sync — 4 Dec 2026' });
  assert.deepEqual(meetingNotesAction({ event_type: 'calendar_event', documents: [] }), { kind: 'create', label: 'Start meeting notes' });
  assert.deepEqual(meetingNotesAction({ event_type: 'calendar_event' }), { kind: 'create', label: 'Start meeting notes' },
    'an older API without documents');
  assert.equal(meetingNotesAction({ event_type: 'pr_merged', documents: [] }), null, 'not a meeting');
});

const respond = (status: number, body: unknown) => async () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

test('creating the notes posts to the event and answers the new id, or a message for a refusal', async () => {
  const paths: string[] = [];
  const client = (answer: () => Promise<Response>) => ({ post: async (path: string) => { paths.push(path); return answer(); } }) as any;

  assert.deepEqual(await createMeetingNotes(client(respond(201, { document: { id: 'doc-1' } })), 'ev/1'), { ok: true, id: 'doc-1' });
  assert.deepEqual(paths, ['/api/calendar/events/ev%2F1/document']);
  assert.deepEqual(await createMeetingNotes(client(respond(404, { error: 'Event not found', code: 'NOT_FOUND' })), 'e'),
    { ok: false, message: 'This event is no longer on your calendar.' });
  assert.deepEqual(await createMeetingNotes(client(respond(403, { error: 'x', code: 'FORBIDDEN_ROLE' })), 'e'),
    { ok: false, message: "You can't create documents in your drive." });
  assert.deepEqual(await createMeetingNotes(client(respond(503, {})), 'e'),
    { ok: false, message: 'The workspace is paused right now. Try again when it resumes.' });
  assert.deepEqual(await createMeetingNotes(client(respond(413, { error: 'The document is too large', code: 'TOO_LARGE' })), 'e'),
    { ok: false, message: 'The document is too large' });
  assert.deepEqual(await createMeetingNotes(client(respond(201, {})), 'e'), { ok: false, message: 'Could not create the meeting notes' });
  assert.deepEqual(await createMeetingNotes(client(async () => { throw new Error('offline'); }), 'e'),
    { ok: false, message: 'Could not reach the server. Check your connection and try again.' });
});

// Carry-forward 3 (M9): the footer used My drive always. A picker lists the
// drives where the person can create documents, My drive first and chosen by
// default; the notes are created in the drive picked.

const drive = (id: string, extra: Partial<DriveListItem>): DriveListItem => ({
  id, name: id, icon: null, kind: 'open', system_key: null, role: 'edit', default_role: null, frozen: false, pinned: false,
  admin_listed: false, is_member: true, is_mine: false, owner_name: null, ...extra,
});

test('carry-forward 3: the drive picker lists the drives where the person can create documents, My drive first', () => {
  const drives = [
    drive('eng', { name: 'Engineering', role: 'full' }),
    drive('mine', { name: 'My drive', kind: 'personal', is_mine: true, role: 'full' }),
    drive('wiki', { name: 'Handbook', role: 'view' }),
    drive('legal', { name: 'Legal', role: 'comment' }),
    drive('hidden', { name: 'Board', kind: 'private', role: null, admin_listed: true }),
    drive('frozen', { name: 'Old team', role: 'edit', frozen: true }),
    drive('ana', { name: 'My drive', kind: 'personal', role: 'edit', owner_name: 'Ana' }),
    drive('ops', { name: 'Ops', role: 'edit' }),
  ];
  assert.deepEqual(meetingNotesDrives(drives), [
    { id: 'mine', label: 'My drive', mine: true },
    { id: 'ana', label: "Ana's drive", mine: false },
    { id: 'eng', label: 'Engineering', mine: false },
    { id: 'ops', label: 'Ops', mine: false },
  ]);
  assert.deepEqual(meetingNotesDrives([]), [], 'nothing loaded yet');
});

test('carry-forward 3: the notes go to the drive picked; My drive (the default) sends no drive', async () => {
  const sent: Array<{ path: string; body: unknown }> = [];
  const client = { post: async (path: string, body?: unknown) => { sent.push({ path, body }); return respond(201, { document: { id: 'doc-9' } })(); } } as any;
  assert.deepEqual(await createMeetingNotes(client, 'ev-1', 'eng'), { ok: true, id: 'doc-9' });
  assert.deepEqual(sent.at(-1), { path: '/api/calendar/events/ev-1/document', body: { drive_id: 'eng' } });
  await createMeetingNotes(client, 'ev-1');
  assert.deepEqual(sent.at(-1), { path: '/api/calendar/events/ev-1/document', body: undefined });
  await createMeetingNotes(client, 'ev-1', null);
  assert.deepEqual(sent.at(-1)?.body, undefined);
  // A refusal in a drive that isn't the person's own names no drive.
  const refused = { post: async () => respond(403, { error: 'x', code: 'FORBIDDEN_ROLE' })() } as any;
  assert.deepEqual(await createMeetingNotes(refused, 'e', 'eng'), { ok: false, message: "You can't create documents in that drive." });
});

// U15: an attendee shows their workspace name when their email matches a
// member the viewer may see (GET /api/members, which masks the emails a guest
// may not see), else the calendar's display name, else the email.

test('U15: an attendee shows the member name for a matching email in any case, else the display name, else the email', () => {
  const nameByEmail: ReadonlyMap<string, string> = new Map([['olive@deft.test', 'Olive Owner']]);
  assert.equal(attendeeLabel({ email: 'Olive@Deft.TEST', displayName: 'olive (Google)' }, nameByEmail), 'Olive Owner');
  assert.equal(attendeeLabel({ email: ' olive@deft.test ' }, nameByEmail), 'Olive Owner');
  assert.equal(attendeeLabel({ email: 'raj@example.test', displayName: 'Raj' }, nameByEmail), 'Raj', 'no member match: the display name');
  assert.equal(attendeeLabel({ email: 'raj@example.test' }, nameByEmail), 'raj@example.test', 'no match and no display name: the email');
  assert.equal(attendeeLabel({ email: 'raj@example.test', displayName: '  ' }, nameByEmail), 'raj@example.test', 'a blank display name is no name');
  assert.equal(attendeeLabel({ email: 'olive@deft.test' }, new Map()), 'olive@deft.test', 'no visible members (a guest, emails masked): the email, no name');
  assert.equal(attendeeLabel({ displayName: 'Ana' }, nameByEmail), 'Ana');
});

test('U15: the response pill reads Going, Declined, Maybe or No reply', () => {
  assert.deepEqual(RESPONSE_LABEL, { accepted: 'Going', declined: 'Declined', tentative: 'Maybe', needsAction: 'No reply' });
});

// DOCS-UI polish2 D4: the event panel's Meeting prep shows chat lines as chat's plain-text formatter does: a mention
// "<@id|name>" reads "@name" and tags are stripped, line by line, keeping the brief's "**heading**" and "- " markers.
// The attendee count is pluralised.
test('polish2 D4: meeting prep lines are plain text (mentions as @name, no tags); the attendee count is pluralised', () => {
  const brief = [
    '**Meeting prep: CP2b Weekly sync**',
    '**Share**',
    '- Olive Owner in #docs-room: <@7d5c2221-b070-4527-8d49-b09172908b85|Scribe> please polish the agenda once more',
    '- Olive Owner in #general: <p>CP2b desktop real-click send 74999</p>',
    '- Olive Owner in #general: CP2b thread root: does the <b>thread</b> Send button work?',
    '',
    'Plain line &amp; more',
  ].join('\n');
  assert.equal(meetingPrepText(brief), [
    '**Meeting prep: CP2b Weekly sync**',
    '**Share**',
    '- Olive Owner in #docs-room: @Scribe please polish the agenda once more',
    '- Olive Owner in #general: CP2b desktop real-click send 74999',
    '- Olive Owner in #general: CP2b thread root: does the thread Send button work?',
    '',
    'Plain line & more',
  ].join('\n'));
  assert.doesNotMatch(meetingPrepText(brief), /<@|<\/?p>|7d5c2221/);
  assert.equal(attendeeCountLabel(1), '1 attendee');
  assert.equal(attendeeCountLabel(2), '2 attendees');
  assert.equal(attendeeCountLabel(0), '0 attendees');
});
test('polish2 D4: the event panel and the day list draw the prep through meetingPrepText, and the count through attendeeCountLabel', () => {
  const read = (file: string) => readFileSync(fileURLToPath(new URL(file, import.meta.url)), 'utf8');
  const modal = read('../components/calendar/event-detail-modal.tsx');
  assert.match(modal, /<AutomationText text=\{meetingPrepText\(briefText\)\} \/>/);
  assert.match(modal, /\{attendeeCountLabel\(attendees\.length\)\}/);
  assert.doesNotMatch(modal, /\{attendees\.length\} Attendees/);
  assert.doesNotMatch(modal, /dangerouslySetInnerHTML/, 'no new raw HTML');
  const day = read('../components/calendar/day-detail-panel.tsx');
  assert.doesNotMatch(day, /plainAutomationText\(briefText\)/, 'the day list strips the markup too');
});