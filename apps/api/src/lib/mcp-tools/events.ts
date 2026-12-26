/**
 * events_query — Phase 6 read-only event search.
 *
 * Queries the `events` table (the unified schema where native events,
 * calendar reminders, imported ICS feeds, and connected-tool events land).
 * Reads only events owned by the authenticated employee's live member user,
 * including that user's connected accounts.
 *
 * Filtering:
 *   - `type` / `types` narrows by event_type (e.g. 'calendar_event')
 *   - `source` narrows by source enum (e.g. 'ics', 'google_calendar')
 *   - `since` / `until`— ISO8601 window on the event.timestamp field; without
 *     an offset, a time in the workspace's zone (platform_context's time_zone)
 *
 * Scoping is strict: every query is filtered by current owner and org. There is no
 * `is_deleted` column on `events`, so no soft-delete filter. Results are
 * capped at 200 rows and default to 50: the ones nearest to now, latest first.
 */
import { and, eq, inArray, desc } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { db } from '../db.js';
import { events } from '@deft/db/schema';
import { eventDistanceSql, liveEmployeeCalendarEventCondition } from '../calendar-event-visibility.js';
import { notRepeatingSql, repeatingEventsAroundNow } from '../event-repeat.js';
import { eventsStartingInSql, readCalendarTime, seriesRange, type CalendarTime } from '../calendar-local-time.js';
import { getOrgTimezone } from '../task-dates.js';
import type { ToolContext, ToolResult } from './types.js';
import { errorResult, textResult } from './types.js';

const VALID_SOURCES = new Set([
  'native',
  'google_calendar',
  'ics',
  'github',
  'linear',
]);

export type EventsQueryArgs = {
  caller_employee_slug: string;
  type?: string;
  types?: string[];
  since?: string;
  until?: string;
  source?: string;
  limit?: number;
};

function parseIsoDate(v: string | undefined, label: string, zone: string): CalendarTime | null | Error {
  if (v === undefined || v === null || v === '') return null;
  return readCalendarTime(v, zone) ?? new Error(`events_query: ${label} is not a valid ISO8601 date: ${v}`);
}

export async function eventsQuery(
  args: EventsQueryArgs,
  ctx: ToolContext,
): Promise<ToolResult> {
  const limit = Math.min(Math.max(1, args.limit ?? 50), 200);

  try {
    const conditions: SQL[] = [liveEmployeeCalendarEventCondition(ctx.org_id, ctx.employee_id)];

    // Type filter: prefer `types` (list) if present, else fall back to `type`.
    if (Array.isArray(args.types) && args.types.length > 0) {
      const cleaned = args.types.filter((t) => typeof t === 'string' && t.length > 0);
      if (cleaned.length > 0) {
        conditions.push(inArray(events.event_type, cleaned));
      }
    } else if (args.type && typeof args.type === 'string') {
      conditions.push(eq(events.event_type, args.type));
    }

    if (args.source && VALID_SOURCES.has(args.source)) {
      // Drizzle enum column — cast via `as any` since the column type is the
      // enum union. We've already validated membership.
      conditions.push(eq(events.source, args.source as any));
    }

    const zone = args.since || args.until ? await getOrgTimezone(ctx.org_id) : 'UTC';
    const sinceDate = parseIsoDate(args.since, 'since', zone);
    if (sinceDate instanceof Error) return errorResult(sinceDate.message);
    const untilDate = parseIsoDate(args.until, 'until', zone);
    if (untilDate instanceof Error) return errorResult(untilDate.message);

    // The dates of repeating events, by the same conditions but the time.
    const repeating = (await repeatingEventsAroundNow(db, and(...conditions), limit, seriesRange(sinceDate, untilDate, zone)))
      .map(({ id, source, event_type, external_id, title, body, url, actor, timestamp, user_id, connected_account_id, event_date }) =>
        ({ id, source, event_type, external_id, title, body, url, actor, timestamp, user_id, connected_account_id, event_date }));
    if (sinceDate || untilDate) conditions.push(eventsStartingInSql(sinceDate, untilDate, zone));
    const rows = await db
      .select({
        id: events.id,
        source: events.source,
        event_type: events.event_type,
        external_id: events.external_id,
        title: events.title,
        body: events.body,
        url: events.url,
        actor: events.actor,
        timestamp: events.timestamp,
        user_id: events.user_id,
        connected_account_id: events.connected_account_id,
      })
      .from(events)
      .where(and(...conditions, notRepeatingSql))
      .orderBy(eventDistanceSql, desc(events.timestamp))
      .limit(limit);

    const now = Date.now();
    const distance = (row: { timestamp: Date }) => Math.abs(row.timestamp.getTime() - now);
    const nearest = repeating.length === 0 ? rows : [...rows, ...repeating].sort((a, b) => distance(a) - distance(b)).slice(0, limit);
    return textResult(nearest.sort((a, b) => b.timestamp.getTime() - a.timestamp.getTime()));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return errorResult(`events_query failed: ${msg}`);
  }
}
