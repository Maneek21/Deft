import { logId, logNumber } from '../../lib/log-metadata.js';
import { and, eq, gte, inArray, lt, sql } from 'drizzle-orm';
import { events, orgMembers } from '@deft/db/schema';
import type { JobData } from '../types.js';
import { db } from '../../lib/db.js';
import { meetingPrepWindow } from '../../lib/automation-schedule.js';
import { generateMeetingPrep } from '../../lib/meeting-prep-automation.js';
import { notEndedSql, notRepeatingSql, repeatingSql, seriesDates, type SeriesDay } from '../../lib/event-repeat.js';

/** How many repeating events are read at once. */
const PORTION = 500;

export async function handleMeetingPrepCheck(_job: JobData, portion = PORTION): Promise<void> {
  const now = new Date();
  const window = meetingPrepWindow(now);
  const ofActiveMember = and(
    eq(orgMembers.org_id, events.org_id),
    eq(orgMembers.user_id, events.user_id),
    eq(orgMembers.is_active, true),
  );
  const single: Array<{ id: string; day?: SeriesDay }> = await db.select({ id: events.id }).from(events)
    .innerJoin(orgMembers, ofActiveMember)
    .where(and(
    inArray(events.source, ['google_calendar', 'ics', 'native']),
    eq(events.event_type, 'calendar_event'),
    gte(events.timestamp, window.from),
    lt(events.timestamp, window.to),
    notRepeatingSql,
    // An all-day date of a connected calendar (a birthday, a holiday) is not a
    // meeting that is about to start.
    sql`(${events.source} <> 'ics' OR ${events.metadata}->>'all_day' IS DISTINCT FROM 'true')`,
  ));
  // The dates of repeating events that are about to start, in the order of the index of those events.
  const upcoming = [...single];
  for (let last: { org_id: string; at: string; id: string } | undefined, more = true; more;) {
    const rows = await db.select({
      id: events.id, org_id: events.org_id, timestamp: events.timestamp, at: sql<string>`${events.timestamp}::text`, metadata: events.metadata,
    }).from(events).innerJoin(orgMembers, ofActiveMember).where(and(
      repeatingSql,
      eq(events.event_type, 'calendar_event'),
      sql`coalesce(${events.metadata}->>'all_day', ${events.metadata}->>'allDay') IS DISTINCT FROM 'true'`,
      lt(events.timestamp, window.to),
      notEndedSql(now.toISOString().slice(0, 10)),
      last && sql`(${events.org_id}, ${events.timestamp}, ${events.id}) > (${last.org_id}, ${last.at}::timestamp, ${last.id})`,
    )).orderBy(events.org_id, events.timestamp, events.id).limit(portion);
    for (const row of rows) upcoming.push(...seriesDates(row, window.from, window.to).map((day) => ({ id: row.id, day })));
    last = rows.at(-1);
    more = rows.length === portion;
  }

  console.log(`[meeting-prep-check] Found ${logNumber(upcoming.length)} meeting(s) in the next 30 minutes`);
  for (const meeting of upcoming) {
    try {
      await generateMeetingPrep(meeting.id, now, meeting.day);
    } catch (error) {
      console.error(`[meeting-prep-check] Failed for event ${logId(meeting.id)}:`);
    }
  }
}
