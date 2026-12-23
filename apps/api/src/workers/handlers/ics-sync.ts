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
// (source, external_id) index.

import { eq, and, sql, type SQL } from 'drizzle-orm';
import { db } from '../../lib/db.js';
import { icsSubscriptions, events } from '@deft/db/schema';
import { humanizeIcsError, parseICS } from '../../lib/ics.js';
import { fetchCalendarFeedText } from '../../lib/public-http-fetch.js';
import { WorkspaceLimitError } from '../../lib/workspace-limits.js';
import type { JobData } from '../types.js';

/** An active feed that is due. NULL last_synced_at counts as due (first-run case). */
export function calendarFeedDueSql(): SQL {
  return sql`is_active = true
      AND (
        last_synced_at IS NULL
        OR last_synced_at < (now() - (sync_interval_min || ' minutes')::interval)
      )`;
}

export async function handleIcsSync(_job: JobData): Promise<void> {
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

  for (const row of rows) {
    const sub = row as {
      id: string;
      org_id: string;
      user_id: string;
      ics_url: string;
      label: string | null;
      sync_interval_min: number;
    };
    let limited = false;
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
    if (limited) break;
  }
}

export async function syncOne(sub: {
  id: string;
  org_id: string;
  user_id: string;
  ics_url: string;
  label: string | null;
}): Promise<{ count: number }> {
  const text = await fetchCalendarFeedText(sub.ics_url);
  const parsed = parseICS(text);

  // Upsert each event. We rely on the existing
  // uniqueIndex(source, external_id) on the events table. Each one is written
  // while the subscription is held: after it is removed nothing more is
  // imported, and a removal in between takes the events written so far.
  let count = 0;
  for (const ev of parsed) {
    const externalId = `${sub.id}:${ev.uid}`;
    const title = ev.summary || '(untitled event)';
    const description = ev.description ?? '';
    const body = [description, ev.location ? `Location: ${ev.location}` : '', sub.label ? `Source: ${sub.label}` : '']
      .filter(Boolean)
      .join('\n\n');

    const live = await db.transaction(async (tx) => {
      const [held] = await tx.select({ id: icsSubscriptions.id }).from(icsSubscriptions)
        .where(eq(icsSubscriptions.id, sub.id)).for('key share');
      if (!held) return false;
      await tx
        .insert(events)
        .values({
          org_id: sub.org_id,
          source: 'ics' as const,
          event_type: 'calendar_event',
          external_id: externalId,
          title,
          body,
          url: null,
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
          user_id: sub.user_id,
        })
        .onConflictDoUpdate({
          target: [events.source, events.external_id],
          set: {
            title,
            body,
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
          },
        });
      return true;
    });
    if (!live) return { count: 0 };
    count += 1;
  }

  await db
    .update(icsSubscriptions)
    .set({ last_synced_at: new Date(), last_error: null, last_event_count: count })
    .where(eq(icsSubscriptions.id, sub.id));

  console.log('[ics-sync] Subscription sync completed');
  return { count };
}
