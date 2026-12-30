// ICS subscription sync — periodically fetches each due ICS feed, parses it,
// and upserts events into the unified `events` table with source='ics'.
//
// Strategy: scan-then-fan-out. The handler runs while a feed is due, at most
// once a minute (workers/index.ts ON_DEMAND_SCANS), finds
// every active subscription whose `last_synced_at + sync_interval_min` has
// elapsed, and processes them sequentially. Per-subscription failures stamp
// `last_error` and don't break the scan.
//
// External_id key is `<subscription_id>:<ics_uid>` so two users subscribing
// to feeds with overlapping UIDs don't collide on the unique
// (source, external_id) index. A date of a repeating event adds `#` and the
// start it had in its series, so it keeps its row when it is moved.

import { createHash } from 'node:crypto';
import { eq, and, inArray, notExists, sql, type SQL } from 'drizzle-orm';
import { db } from '../../lib/db.js';
import { icsSubscriptions, events, meetingBriefs } from '@deft/db/schema';
import { documentEventLinks } from '@deft/db/documents';
import { assertCalendarText, humanizeIcsError, occurrenceKey, readICSFeed, type ParsedEvent, type ParsedFeed } from '../../lib/ics.js';
import { rescheduleEventReminders } from '../../lib/event-reminders.js';
import { fetchCalendarFeedText } from '../../lib/public-http-fetch.js';
import { WorkspaceLimitError } from '../../lib/workspace-limits.js';
import type { JobData } from '../types.js';

/** An active feed that is due, of someone who is in the workspace. NULL last_synced_at counts as due (first-run case). */
export function calendarFeedDueSql(): SQL {
  return sql`is_active = true
      AND EXISTS (SELECT 1 FROM org_members seat WHERE seat.org_id = ics_subscriptions.org_id
        AND seat.user_id = ics_subscriptions.user_id AND seat.is_active = true)
      AND (
        last_synced_at IS NULL
        OR last_synced_at < (now() - (sync_interval_min || ' minutes')::interval)
      )`;
}

export async function handleIcsSync(job: JobData): Promise<void> {
  const due = await db.execute(sql`
    SELECT id, org_id, user_id, ics_url, label, sync_interval_min
    FROM ics_subscriptions
    WHERE ${calendarFeedDueSql()}
    ORDER BY updated_at ASC
    LIMIT 50
  `);
  const rows = (due as unknown as { rows?: Array<Record<string, unknown>> }).rows
    ?? (due as unknown as Array<Record<string, unknown>>);

  if (rows.length === 0) return;
  console.log('[ics-sync] Subscriptions due for sync');

  const CONCURRENCY = 4;
  let nextIndex = 0;
  let limited = false;
  const runWorker = async () => {
    while (!limited && !job.signal?.aborted) {
      const index = nextIndex++;
      if (index >= rows.length) break;
      const sub = rows[index] as {
        id: string;
        org_id: string;
        user_id: string;
        ics_url: string;
        label: string | null;
        sync_interval_min: number;
      };
      await syncOne(sub).catch(async (err) => {
        const msg = humanizeIcsError(err);
        if (err instanceof WorkspaceLimitError) {
          // At the workspace's limit of outside requests: the reason is shown, the feed stays due (its last sync time is kept), and
          // the rest of this scan waits too (nothing more can be fetched now).
          limited = true;
          await db.update(icsSubscriptions).set({ last_error: msg }).where(eq(icsSubscriptions.id, sub.id)).catch(() => {});
          return;
        }
        console.warn('[ics-sync] Subscription sync failed');
        await db
          .update(icsSubscriptions)
          .set({ last_error: msg, last_synced_at: new Date() })
          .where(eq(icsSubscriptions.id, sub.id))
          .catch(() => {});
      });
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, rows.length) }, () => runWorker()));
}

async function readFeed(url: string): Promise<ParsedFeed> {
  const text = await fetchCalendarFeedText(url);
  assertCalendarText(text);
  return readICSFeed(text);
}

/** Stores what the calendar has now; `read` is what it has when it was just read. */
export async function syncOne(sub: {
  id: string;
  org_id: string;
  user_id: string;
  ics_url: string;
  label: string | null;
}, read?: ParsedFeed): Promise<{ count: number }> {
  const feed = read ?? await readFeed(sub.ics_url);
  const now = new Date();

  const wanted = new Map<string, StoredEvent>();
  for (const ev of feed.events) wanted.set(externalId(sub.id, ev.uid, ev.occurrence), storedEvent(sub, ev));

  // Everything is written while the subscription is held: after it is removed
  // nothing more is imported, a removal in between waits and takes these
  // events too, and two syncs of one calendar follow each other.
  const live = await db.transaction(async (tx) => {
    const [held] = await tx.select({ id: icsSubscriptions.id }).from(icsSubscriptions)
      .where(eq(icsSubscriptions.id, sub.id)).for('no key update');
    if (!held) return false;

    type StoredRow = { id: string; external_id: string; uid: string | null; starts_at: number; digest: string };
    const { rows } = await tx.execute(sql`
      SELECT ${events.id} AS id, ${events.external_id} AS external_id, ${events.metadata}->>'ics_uid' AS uid,
             (extract(epoch FROM ${events.timestamp}) * 1000)::float8 AS starts_at, ${storedDigestSql} AS digest
      FROM ${events}
      WHERE ${events.org_id} = ${sub.org_id} AND ${events.source} = 'ics' AND starts_with(${events.external_id}, ${`${sub.id}:`})
    `) as unknown as { rows: StoredRow[] };
    const stored = new Map(rows.map((row) => [row.external_id, row]));

    // An event that starts or stops repeating keeps its row, and what is
    // linked to it, as the date the event itself starts on.
    for (const ev of feed.events) {
      if (!ev.first) continue;
      const id = externalId(sub.id, ev.uid, ev.occurrence);
      const before = externalId(sub.id, ev.uid, ev.occurrence === null ? occurrenceKey(ev.start, ev.all_day) : null);
      const row = stored.get(before);
      if (!row || stored.has(id) || wanted.has(before)) continue;
      await tx.update(events).set({ external_id: id }).where(eq(events.id, row.id));
      stored.delete(before);
      stored.set(id, { ...row, external_id: id });
    }

    const changed = [...wanted].filter(([id, event]) => stored.get(id)?.digest !== eventDigest(event));
    for (let at = 0; at < changed.length; at += WRITE_BATCH) {
      await tx.insert(events)
        .values(changed.slice(at, at + WRITE_BATCH).map(([external_id, event]) => ({
          ...event, external_id, org_id: sub.org_id, source: 'ics' as const, event_type: 'calendar_event', url: null, user_id: sub.user_id,
        })))
        .onConflictDoUpdate({
          target: [events.source, events.external_id],
          set: {
            title: sql`excluded.title`, body: sql`excluded.body`, actor: sql`excluded.actor`,
            timestamp: sql`excluded.timestamp`, metadata: sql`excluded.metadata`,
          },
        });
    }

    // What the calendar no longer has: dates of a series, with those now too
    // far back, and single events. A date with notes stays when it has begun,
    // or when it may only have been left out of a feed read in part. A single
    // event that has begun stays, since many feeds list only recent events.
    const touched = new Set(changed.map(([, event]) => event.metadata.ics_uid));
    if (feed.complete) {
      const gone = [...stored.values()].filter((row) => !wanted.has(row.external_id) && row.uid
        && (feed.series.has(row.uid) || row.external_id !== externalId(sub.id, row.uid, null)
          || (row.starts_at >= now.getTime() && !feed.unread.has(row.uid))));
      for (const row of gone) touched.add(row.uid!);
      const keepNoted = (row: StoredRow) => feed.limited || row.starts_at < now.getTime();
      await removeEvents(tx, gone.filter((row) => !keepNoted(row)).map((row) => row.id), false);
      await removeEvents(tx, gone.filter(keepNoted).map((row) => row.id), true);
    }

    if (touched.size > 0) await rescheduleEventReminders({ orgId: sub.org_id, icsSubscriptionId: sub.id, icsUids: [...touched] }, tx);

    await tx
      .update(icsSubscriptions)
      .set({ last_synced_at: new Date(), last_error: feed.limited ? DATES_LEFT_OUT : null, last_event_count: wanted.size })
      .where(eq(icsSubscriptions.id, sub.id));
    return true;
  });
  if (!live) return { count: 0 };

  if (feed.limited) console.warn('[ics-sync] Some repeating dates were left out');
  console.log('[ics-sync] Subscription sync completed');
  return { count: wanted.size };
}

const WRITE_BATCH = 500;
/** Shown on the calendar's row in Settings, which has room for 80 characters. */
export const DATES_LEFT_OUT = 'Some repeating dates are left out. The dates nearest to today are shown.';

const externalId = (subscriptionId: string, uid: string, occurrence: string | null): string =>
  `${subscriptionId}:${uid}${occurrence === null ? '' : `#${occurrence}`}`;

type StoredEvent = ReturnType<typeof storedEvent>;

function storedEvent(sub: { id: string; label: string | null }, ev: ParsedEvent) {
  return {
    title: ev.summary || '(untitled event)',
    body: [ev.description ?? '', ev.location ? `Location: ${ev.location}` : '', sub.label ? `Source: ${sub.label}` : '']
      .filter(Boolean)
      .join('\n\n'),
    actor: ev.organizer,
    timestamp: ev.start,
    metadata: {
      start: ev.start.toISOString(),
      end: ev.end ? ev.end.toISOString() : null,
      all_day: ev.all_day,
      location: ev.location,
      ics_uid: ev.uid,
      ics_subscription_id: sub.id,
      ics_label: sub.label,
    },
  };
}

// A sync writes only what changed. The digest is computed the same way here
// and in the query, so the stored text is not read back.
const eventDigest = ({ title, body, actor, metadata: m }: StoredEvent): string => createHash('md5')
  .update([title, body, actor ?? '', m.start, m.end ?? '', String(m.all_day), m.location ?? '', m.ics_label ?? ''].join('\x1f')).digest('hex');
const meta = (key: string) => sql`coalesce(${events.metadata}->>${key}, '')`;
const storedDigestSql = sql`md5(concat_ws(E'\\x1f', coalesce(${events.title}, ''), coalesce(${events.body}, ''), coalesce(${events.actor}, ''),
  ${meta('start')}, ${meta('end')}, ${meta('all_day')}, ${meta('location')}, ${meta('ics_label')}))`;

/** Removes events and their meeting briefs; with `keepNoted`, not those a document (meeting notes) is linked to. */
async function removeEvents(tx: Parameters<Parameters<typeof db.transaction>[0]>[0], ids: string[], keepNoted: boolean): Promise<void> {
  for (let at = 0; at < ids.length; at += 5_000) {
    const batch = inArray(events.id, ids.slice(at, at + 5_000));
    // Held first, so a brief or a link that is being saved for one is seen.
    await tx.select({ id: events.id }).from(events).where(batch).for('update');
    const these = keepNoted
      ? and(batch, notExists(tx.select({ id: documentEventLinks.event_id }).from(documentEventLinks).where(eq(documentEventLinks.event_id, events.id))))
      : batch;
    await tx.delete(meetingBriefs).where(inArray(meetingBriefs.event_id, tx.select({ id: events.id }).from(events).where(these)));
    await tx.delete(events).where(these);
  }
}
