import { logId, logNumber } from '../../lib/log-metadata.js';
import { and, eq, gte, inArray, lt, sql } from 'drizzle-orm';
import { automationRuns, events, orgMembers } from '@deft/db/schema';
import type { JobData } from '../types.js';
import { db } from '../../lib/db.js';
import { meetingPrepRunKey, meetingPrepWindow } from '../../lib/automation-schedule.js';
import { generateMeetingPrep } from '../../lib/meeting-prep-automation.js';
import { eventOn, notEndedSql, notRepeatingSql, repeatingSql, seriesDates, type SeriesDay } from '../../lib/event-repeat.js';

/** How many repeating events are read at once. */
const PORTION = 500;
const KEY_CHUNK_SIZE = 500;

export async function handleMeetingPrepCheck(job: JobData, portion = PORTION): Promise<void> {
  if (job.signal?.aborted) {
    throw job.signal.reason instanceof Error ? job.signal.reason : new Error('meeting-prep-check aborted');
  }
  const now = new Date();
  const window = meetingPrepWindow(now);
  const ofActiveMember = and(
    eq(orgMembers.org_id, events.org_id),
    eq(orgMembers.user_id, events.user_id),
    eq(orgMembers.is_active, true),
  );
  const single = await db.select({ id: events.id, org_id: events.org_id, timestamp: events.timestamp }).from(events)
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
  const upcoming: Array<{ id: string; org_id: string; runKey: string; day?: SeriesDay }> = single.map((row) => ({
    id: row.id,
    org_id: row.org_id,
    runKey: meetingPrepRunKey(row.id, row.timestamp),
  }));
  for (let last: { org_id: string; at: string; id: string } | undefined, more = true; more;) {
    if (job.signal?.aborted) {
      throw job.signal.reason instanceof Error ? job.signal.reason : new Error('meeting-prep-check aborted');
    }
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
    for (const row of rows) {
      for (const day of seriesDates(row, window.from, window.to)) {
        const occurrence = eventOn(row, day);
        upcoming.push({
          id: row.id,
          org_id: row.org_id,
          runKey: meetingPrepRunKey(row.id, occurrence.timestamp),
          day,
        });
      }
    }
    last = rows.at(-1);
    more = rows.length === portion;
  }

  // Batch-prefetch already-delivered automation_runs keys so we don't claim/re-read them one by one.
  const deliveredKeys = new Set<string>();
  for (let i = 0; i < upcoming.length; i += KEY_CHUNK_SIZE) {
    const chunk = upcoming.slice(i, i + KEY_CHUNK_SIZE);
    const orgIds = [...new Set(chunk.map((item) => item.org_id))];
    const keys = [...new Set(chunk.map((item) => item.runKey))];
    const existing = await db
      .select({ org_id: automationRuns.org_id, idempotency_key: automationRuns.idempotency_key })
      .from(automationRuns)
      .where(
        and(
          eq(automationRuns.kind, 'meeting_prep'),
          eq(automationRuns.status, 'delivered'),
          inArray(automationRuns.org_id, orgIds),
          inArray(automationRuns.idempotency_key, keys),
        ),
      );
    for (const row of existing) {
      deliveredKeys.add(`${row.org_id}\0${row.idempotency_key}`);
    }
  }

  const pending = upcoming.filter((meeting) => !deliveredKeys.has(`${meeting.org_id}\0${meeting.runKey}`));
  console.log(`[meeting-prep-check] Found ${logNumber(upcoming.length)} meeting(s) in the next 30 minutes (${logNumber(pending.length)} pending)`);
  for (const meeting of pending) {
    if (job.signal?.aborted) {
      throw job.signal.reason instanceof Error ? job.signal.reason : new Error('meeting-prep-check aborted');
    }
    try {
      await generateMeetingPrep(meeting.id, meeting.day);
    } catch (error) {
      console.error(`[meeting-prep-check] Failed for event ${logId(meeting.id)}:`);
    }
  }
}
