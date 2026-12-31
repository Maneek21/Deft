import { Hono } from 'hono';
import { z } from 'zod';
import { eq, and, between, desc, inArray, sql, type SQL } from 'drizzle-orm';
import { unionAll } from 'drizzle-orm/pg-core';
import { db } from '../lib/db.js';
import { tasks, events, projects, meetingBriefs, reminders, automationRuns, orgMembers } from '@deft/db/schema';
import { documents } from '@deft/db/documents';
import { visibleDocumentCondition } from '../lib/document-access.js';
import { calendarRange, dueDaySql, resolveViewerTimezone } from '../lib/task-dates.js';
import {readEmailCalendarOccurrences} from '../lib/email-calendar-projection.js';
import { DocumentRefusal } from '../lib/documents.js';
import { briefCitationsVisibleSql, createMeetingNotes, documentsOfDate, linkedDocumentsByEvent } from '../lib/meeting-notes.js';
import { jsonBody, noBodyOrJson } from '../lib/request-body.js';
import { readablePrepSources } from '../lib/meeting-prep-access.js';
import { liveHumanCalendarEventCondition } from '../lib/calendar-event-visibility.js';
import { dayOfSeries, eventOn, eventRepeat, eventsOnDays, nextOrLastDate } from '../lib/event-repeat.js';
import { assignedToUserSql, liveProjectSql } from '../lib/my-tasks.js';
import { loadVisibleReminderSources } from '../lib/reminder-source.js';
import { eventsToAnswer } from '../lib/event-replies.js';
import { withMeetingChannels } from '../lib/meeting-link.js';

/** The most events one read takes, and as many again of those that repeat. */
const CALENDAR_ROW_LIMIT = 10_000;

export const calendarRoutes = new Hono();

/** What the calendar reads of an event. */
const eventColumns = (viewerId: string) => ({
  id: events.id,
  title: events.title,
  body: events.body,
  event_type: events.event_type,
  url: events.url,
  timestamp: events.timestamp,
  metadata: events.metadata,
  source: events.source,
  // An attendee sees someone else's event read-only (calendar-event-visibility.ts).
  viewer_is_owner: sql<boolean>`${events.user_id} = ${viewerId}`,
});
/** An accepted invitation is shown once for each of its dates instead (lib/email-calendar-projection.ts). */
const notAnInvitationSql = and(
  sql`${events.metadata}->'email_invitation'->>'schema_version' IS DISTINCT FROM 'deft.email_calendar_event.v1'`,
)!;

/** The events as the calendar gives them to `user`. `stored`: those that are rows of their own. */
async function calendarEventsFor<T extends { id: string; timestamp: Date; metadata: unknown; event_date?: string; series?: { start: string } }>(
  user: { id: string; org_id: string }, rows: readonly T[], stored: Parameters<typeof eventsToAnswer>[1],
) {
  const reader = { orgId: user.org_id, userId: user.id };
  const [linkedDocuments, toAnswer, withChannels] = await Promise.all([
    // Each event's meeting notes this viewer can open (M2), in one query.
    linkedDocumentsByEvent(user.id, user.org_id, rows.map((event) => event.id)),
    // The events the viewer is on and can answer (lib/event-replies.ts).
    eventsToAnswer(reader, stored),
    withMeetingChannels(reader, rows),
  ]);
  return withChannels.map((event) => ({
    ...event, viewer_can_reply: toAnswer.has(event.id), documents: documentsOfDate(linkedDocuments.get(event.id) ?? [], event),
  }));
}

// GET /?from=ISO&to=ISO — unified calendar data for a date range
calendarRoutes.get('/', async (c) => {
  const user = c.get('user');
  const fromStr = c.req.query('from');
  const toStr = c.req.query('to');

  if (!fromStr || !toStr) {
    return c.json({ error: 'from and to query params required', code: 'MISSING_PARAMS' }, 400);
  }

  const viewerTz = await resolveViewerTimezone({ requestedTz: c.req.query('tz'), userId: user.id, orgId: user.org_id });
  const range = calendarRange(fromStr, toStr, viewerTz);
  if (range === 'INVALID_DATE') {
    return c.json({ error: 'Invalid date format', code: 'INVALID_DATE' }, 400);
  }
  if (range === 'RANGE_TOO_LARGE') {
    return c.json({ error: 'Date range must be 0-45 days', code: 'RANGE_TOO_LARGE' }, 400);
  }
  const { start: from, end: to, from: fromDay, to: toDay } = range;

  const readEvents = (onDays: SQL) => db.select(eventColumns(user.id)).from(events)
    .where(and(liveHumanCalendarEventCondition(user.org_id, user.id), onDays, notAnInvitationSql))
    .orderBy(events.timestamp)
    .limit(CALENDAR_ROW_LIMIT);

  // Run queries in parallel
  const [taskRows, eventRows, documentRows, reminderRows, invitationOccurrences] = await Promise.all([
    // Tasks this user is the assignee or a co-assignee of, with due dates in range
    db.select({
      id: tasks.id,
      number: tasks.number,
      title: tasks.title,
      status: tasks.status,
      priority: tasks.priority,
      due_date: tasks.due_date,
      project_prefix: projects.prefix,
      project_color: projects.color,
    }).from(tasks)
      .innerJoin(projects, eq(tasks.project_id, projects.id))
      .where(and(
        eq(tasks.org_id, user.org_id),
        assignedToUserSql(user.id),
        eq(tasks.is_deleted, false),
        liveProjectSql(),
        sql`${dueDaySql} between ${fromDay}::date and ${toDay}::date`,
      ))
      .orderBy(tasks.due_date),

    // Events for this user in range; each date of a repeating event is an entry of its own.
    eventsOnDays(range, (single, repeating) => unionAll(readEvents(single), readEvents(repeating))),

    // Documents this user created in range, that they can still open (the
    // notes of the day before the notes move, F15).
    db.select({
      id: documents.id,
      title: documents.title,
      icon: documents.icon,
      created_at: documents.created_at,
    }).from(documents)
      .where(and(
        eq(documents.org_id, user.org_id),
        eq(documents.created_by, user.id),
        between(documents.created_at, from, to),
        visibleDocumentCondition(user.id, user.org_id),
      ))
      .orderBy(desc(documents.created_at))
      .limit(200),

    // Reminders for this user in this workspace in range
    db.select({
      id: reminders.id,
      message: reminders.message,
      remind_at: reminders.remind_at,
      is_sent: reminders.is_sent,
      source_message_id: reminders.source_message_id,
    }).from(reminders)
      .where(and(
        eq(reminders.org_id, user.org_id),
        eq(reminders.user_id, user.id),
        eq(reminders.is_sent, false),
        between(reminders.remind_at, from, to),
      ))
      .orderBy(reminders.remind_at),
    readEmailCalendarOccurrences(db,{org_id:user.org_id,owner_user_id:user.id,from,to}),
  ]);
  const calendarRows = [...eventRows,...invitationOccurrences].sort((a,b)=>a.timestamp.getTime()-b.timestamp.getTime());
  // A message reminder shows its source message while the user can still
  // read it, and is hidden otherwise, as on the Reminders page.
  const [calendarEvents, sources] = await Promise.all([
    calendarEventsFor(user, calendarRows, eventRows),
    loadVisibleReminderSources({
      sourceMessageIds: reminderRows.flatMap((row) => (row.source_message_id ? [row.source_message_id] : [])),
      orgId: user.org_id,
      userId: user.id,
    }),
  ]);
  const visibleReminders = reminderRows.flatMap(({ source_message_id: sourceMessageId, ...reminder }) => {
    if (!sourceMessageId) return [reminder];
    const source = sources.get(sourceMessageId);
    return source ? [{ ...reminder, message: source.preview }] : [];
  });

  return c.json({
    tasks: taskRows,
    events: calendarEvents,
    documents: documentRows.map((row) => ({ ...row, url: `/d/${row.id}` })),
    // Empty, for clients that still read the old key until the web reads documents (F16).
    notes: [],
    reminders: visibleReminders,
  });
});

// GET /events/:eventId — one event as the calendar gives it, whatever days are on screen (a notice's link). One that
// repeats is given as its next date, or its last.
calendarRoutes.get('/events/:eventId', async (c) => {
  const user = c.get('user');
  const rows = await db.select(eventColumns(user.id)).from(events).where(and(
    eq(events.id, c.req.param('eventId')),
    liveHumanCalendarEventCondition(user.org_id, user.id),
    notAnInvitationSql,
  )).limit(1);
  const dates = rows.map((row) => {
    const day = nextOrLastDate(row);
    return day ? eventOn(row, day) : row;
  });
  const [event] = await calendarEventsFor(user, dates, dates);
  return event ? c.json({ event }) : c.json({ error: 'Event not found', code: 'NOT_FOUND' }, 404);
});

const meetingNotesSchema = z.object({
  drive_id: z.string().trim().min(1).max(200).optional(),
  folder_id: z.string().trim().min(1).max(200).nullable().optional(),
  /** Which date of a repeating event the notes are for. */
  date: z.iso.date().optional(),
}).strict();

// POST /events/:eventId/document { drive_id?, folder_id?, date? } — "Notes for this
// meeting" (M2): a document from the meeting notes template, linked to the
// event. The caller must see the event and have edit on the drive (by
// default their My drive); see lib/meeting-notes.ts.
calendarRoutes.post('/events/:eventId/document', async (c) => {
  const user = c.get('user');
  const eventId = c.req.param('eventId');
  if (!(await noBodyOrJson(c))) return c.json({ error: 'Invalid input', code: 'VALIDATION_ERROR' }, 400);
  const parsed = meetingNotesSchema.safeParse((await jsonBody(c)) ?? {});
  if (!parsed.success) return c.json({ error: 'Invalid input', code: 'VALIDATION_ERROR' }, 400);
  if (eventId.length > 200) return c.json({ error: 'Event not found', code: 'NOT_FOUND' }, 404);
  try {
    const { document, finish } = await createMeetingNotes({
      orgId: user.org_id, userId: user.id, eventId, driveId: parsed.data.drive_id, folderId: parsed.data.folder_id, date: parsed.data.date,
    });
    await finish();
    return c.json({ document }, 201);
  } catch (error) {
    if (error instanceof DocumentRefusal) return c.json({ error: error.message, code: error.code }, error.status);
    console.error('[calendar] creating meeting notes failed');
    return c.json({ error: 'Failed to create the meeting notes', code: 'INTERNAL_ERROR' }, 500);
  }
});

// GET /briefs?event_ids=id1,id2 — meeting prep briefs for specific events
calendarRoutes.get('/briefs', async (c) => {
  const user = c.get('user');
  const idsParam = c.req.query('event_ids');

  if (!idsParam) {
    return c.json({ briefs: [] });
  }

  const eventIds = [...new Set(idsParam.split(',').filter(Boolean))].slice(0, 50);
  if (eventIds.length === 0) {
    return c.json({ briefs: [] });
  }

  const rows = (await db.execute(sql`
    SELECT
      ${meetingBriefs.id} AS id,
      ${meetingBriefs.event_id} AS event_id,
      ${meetingBriefs.brief_text} AS brief_text,
      ${meetingBriefs.created_at} AS created_at,
      runs.generator AS generator,
      runs.sources AS sources,
      runs.written_for AS written_for,
      ${events.metadata} AS event_metadata,
      ${events.timestamp} AS event_timestamp
    FROM ${meetingBriefs}
    INNER JOIN ${events}
      ON ${events.id} = ${meetingBriefs.event_id} AND ${events.org_id} = ${user.org_id}
    INNER JOIN ${orgMembers}
      ON ${orgMembers.org_id} = ${user.org_id}
      AND ${orgMembers.user_id} = ${user.id}
      AND ${orgMembers.is_active} = true
    LEFT JOIN LATERAL (
      SELECT
        (array_agg(ar.generator ORDER BY ar.updated_at DESC))[1] AS generator,
        jsonb_agg(ar.output->'evidence') AS sources,
        (array_agg(to_char(ar.scheduled_for, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') ORDER BY ar.updated_at DESC))[1] AS written_for
      FROM ${automationRuns} ar
      WHERE ar.result_entity_id = ${meetingBriefs.id}
        AND ar.org_id = ${meetingBriefs.org_id}
    ) runs ON true
    WHERE ${meetingBriefs.org_id} = ${user.org_id}
      AND ${meetingBriefs.user_id} = ${user.id}
      AND ${inArray(meetingBriefs.event_id, eventIds)}
      AND ${briefCitationsVisibleSql(user.id, user.org_id)}
    ORDER BY ${meetingBriefs.created_at} DESC
    LIMIT 50
  `)).rows as Array<{
    id: string;
    event_id: string;
    brief_text: string;
    created_at: Date;
    generator: string | null;
    sources: unknown[] | null;
    written_for: string | null;
    event_metadata: unknown;
    event_timestamp: Date;
  }>;

  const sources = rows.map((row) => row.sources?.flatMap((list) => (Array.isArray(list) && list.length > 0 ? list : [null])));
  const readable = await readablePrepSources(user.id, user.org_id, sources);
  // A repeating event has one brief at a time: `event_date` says which date it is for.
  return c.json({ briefs: rows.flatMap(({ sources: _sources, written_for, event_metadata, event_timestamp, ...brief }, at) => {
    if (!readable[at]) return [];
    if (!eventRepeat(event_metadata)) return [brief];
    return [{ ...brief, event_date: written_for && dayOfSeries({ timestamp: event_timestamp, metadata: event_metadata }, new Date(written_for)) }];
  }) });
});
