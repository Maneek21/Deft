import { Hono } from 'hono';
import { eq, and, between, desc, inArray, sql } from 'drizzle-orm';
import { db } from '../lib/db.js';
import { tasks, events, notes, projects, meetingBriefs, reminders, automationRuns, orgMembers } from '@deft/db/schema';
import { getOrgTimezone, getDayBoundaries, calendarDayInZone } from '../lib/task-dates.js';
import {readEmailCalendarOccurrences} from '../lib/email-calendar-projection.js';
import { liveHumanCalendarEventCondition } from '../lib/calendar-event-visibility.js';
import { assignedToUserSql, liveProjectSql } from '../lib/my-tasks.js';
import { loadVisibleReminderSources } from '../lib/reminder-source.js';

export const calendarRoutes = new Hono();

// GET /?from=ISO&to=ISO — unified calendar data for a date range
calendarRoutes.get('/', async (c) => {
  const user = c.get('user');
  const fromStr = c.req.query('from');
  const toStr = c.req.query('to');

  if (!fromStr || !toStr) {
    return c.json({ error: 'from and to query params required', code: 'MISSING_PARAMS' }, 400);
  }

  const fromRaw = new Date(fromStr);
  const toRaw = new Date(toStr);

  if (isNaN(fromRaw.getTime()) || isNaN(toRaw.getTime())) {
    return c.json({ error: 'Invalid date format', code: 'INVALID_DATE' }, 400);
  }

  // Max range: 45 days (6 weeks + padding)
  const diffDays = (toRaw.getTime() - fromRaw.getTime()) / (1000 * 60 * 60 * 24);
  if (diffDays > 45 || diffDays < 0) {
    return c.json({ error: 'Date range must be 0-45 days', code: 'RANGE_TOO_LARGE' }, 400);
  }

  // Reinterpret `from`/`to` as org-local calendar-day boundaries. A client
  // asking for "from 2025-07-15" expects "start of Jul 15 in the org's tz",
  // not a UTC midnight instant — otherwise a Los_Angeles user would miss
  // tasks due at 02:00 UTC on Jul 15 (which is still Jul 14 locally).
  const orgTz = await getOrgTimezone(user.org_id);
  const fromWC = new Date(fromRaw.getTime());
  const toWC = new Date(toRaw.getTime());
  const { start: from } = getDayBoundaries(orgTz, 0, fromWC);
  const { end: to } = getDayBoundaries(orgTz, 0, toWC);
  // A task's due date is a calendar date (the date part of the stored value,
  // in UTC), so tasks are chosen by date: the org-local days from and to.
  const fromDay = calendarDayInZone(orgTz, 0, fromWC);
  const toDay = calendarDayInZone(orgTz, 0, toWC);

  // Run three queries in parallel
  const [taskRows, eventRows, noteRows, reminderRows, invitationOccurrences] = await Promise.all([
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
        sql`(${tasks.due_date})::date between ${fromDay}::date and ${toDay}::date`,
      ))
      .orderBy(tasks.due_date),

    // Events for this user in range
    db.select({
      id: events.id,
      title: events.title,
      body: events.body,
      event_type: events.event_type,
      url: events.url,
      timestamp: events.timestamp,
      metadata: events.metadata,
      source: events.source,
      // An attendee sees someone else's event read-only (calendar-event-visibility.ts).
      viewer_is_owner: sql<boolean>`${events.user_id} = ${user.id}`,
    }).from(events)
      .where(and(
        liveHumanCalendarEventCondition(user.org_id, user.id),
        between(events.timestamp, from, to),
        sql`${events.metadata}->'email_invitation'->>'schema_version' IS DISTINCT FROM 'deft.email_calendar_event.v1'`,
      ))
      .orderBy(events.timestamp),

    // Notes created by this user in range
    db.select({
      id: notes.id,
      title: notes.title,
      icon: notes.icon,
      created_at: notes.created_at,
    }).from(notes)
      .where(and(
        eq(notes.org_id, user.org_id),
        eq(notes.user_id, user.id),
        eq(notes.is_deleted, false),
        between(notes.created_at, from, to),
      ))
      .orderBy(desc(notes.created_at)),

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

  // A message reminder shows its source message while the user can still
  // read it, and is hidden otherwise, as on the Reminders page.
  const sources = await loadVisibleReminderSources({
    sourceMessageIds: reminderRows.flatMap((row) => (row.source_message_id ? [row.source_message_id] : [])),
    orgId: user.org_id,
    userId: user.id,
  });
  const visibleReminders = reminderRows.flatMap(({ source_message_id: sourceMessageId, ...reminder }) => {
    if (!sourceMessageId) return [reminder];
    const source = sources.get(sourceMessageId);
    return source ? [{ ...reminder, message: source.preview }] : [];
  });

  return c.json({
    tasks: taskRows,
    events: [...eventRows,...invitationOccurrences].sort((a,b)=>a.timestamp.getTime()-b.timestamp.getTime()),
    notes: noteRows,
    reminders: visibleReminders,
  });
});

// GET /briefs?event_ids=id1,id2 — meeting prep briefs for specific events
calendarRoutes.get('/briefs', async (c) => {
  const user = c.get('user');
  const idsParam = c.req.query('event_ids');

  if (!idsParam) {
    return c.json({ briefs: [] });
  }

  const eventIds = idsParam.split(',').filter(Boolean).slice(0, 50);
  if (eventIds.length === 0) {
    return c.json({ briefs: [] });
  }

  const rows = await db.select({
    id: meetingBriefs.id,
    event_id: meetingBriefs.event_id,
    brief_text: meetingBriefs.brief_text,
    created_at: meetingBriefs.created_at,
    generator: sql<string | null>`(
      SELECT ${automationRuns.generator} FROM ${automationRuns}
      WHERE ${automationRuns.result_entity_id} = ${meetingBriefs.id}
        AND ${automationRuns.org_id} = ${meetingBriefs.org_id}
      ORDER BY ${automationRuns.updated_at} DESC LIMIT 1
    )`,
  }).from(meetingBriefs)
    .innerJoin(events, and(eq(events.id, meetingBriefs.event_id), eq(events.org_id, user.org_id)))
    .innerJoin(orgMembers, and(
      eq(orgMembers.org_id, user.org_id),
      eq(orgMembers.user_id, user.id),
      eq(orgMembers.is_active, true),
    ))
    .where(and(
      eq(meetingBriefs.org_id, user.org_id),
      eq(meetingBriefs.user_id, user.id),
      inArray(meetingBriefs.event_id, eventIds),
    ))
    .orderBy(desc(meetingBriefs.created_at))
    .limit(50);

  return c.json({ briefs: rows });
});
