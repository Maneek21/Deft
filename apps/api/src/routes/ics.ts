import { taskDescriptionText } from '@deft/shared/rich-text';
import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { eq, and, isNotNull, isNull, gte, lte, inArray, sql } from 'drizzle-orm';
import { db } from '../lib/db.js';
import { users, icsSubscriptions, meetingBriefs, tasks, events, projects, orgMembers } from '@deft/db/schema';
import { icsPublishTokens } from '@deft/db/ics-publish-tokens';
import { assertCalendarText, generateICS, humanizeIcsError, newPublishToken, parseICS, readICSFeed, extractICSCalendarName, type ParsedFeed } from '../lib/ics.js';
import { syncOne } from '../workers/handlers/ics-sync.js';
import { env } from '../lib/env.js';
import { visibleTaskCondition } from '../lib/task-visibility.js';
import { assignedToUserSql } from '../lib/my-tasks.js';
import { eventDistanceSql, liveHumanCalendarEventCondition } from '../lib/calendar-event-visibility.js';
import { notRepeatingSql, repeatingRows, seriesDates } from '../lib/event-repeat.js';
import { PublicFetchError, calendarFeedFetchUrl, fetchCalendarFeedText, isAllowedCalendarFeedAddress } from '../lib/public-http-fetch.js';
import { WorkspaceLimitError, limitResponse } from '../lib/workspace-limits.js';
import { icsFeedLimiter, type IcsFeedRateLimiter } from '../middleware/rate-limit.js';

// Two routers: one public (the feed) mounted before authMiddleware, one
// authenticated for management. Both export from the same module so the
// surface is easy to find.

export const icsRoutes = new Hono();

// Any failure in these handlers is answered and logged without the error
// object or request input: database errors can carry statement parameters
// (the feed URL or publish token). The fixed event identifies the failing
// subsystem without copying identifiers, paths or exception text.
function logRouteFailure(): void {
  console.error('[ics] Calendar feed request failed');
}

function guarded(route: string, handler: (c: Context) => Promise<Response>) {
  return async (c: Context): Promise<Response> => {
    try {
      return await handler(c);
    } catch (err) {
      logRouteFailure();
      return c.json({ error: 'Calendar feed request failed', code: 'ICS_ROUTE_FAILED' }, 500);
    }
  };
}

function publicApiBase(c: { req: { url: string } }): string {
  const configured = process.env.NEXT_PUBLIC_API_URL || process.env.DEFT_API_URL;
  if (configured) return configured.replace(/\/$/, '');
  return new URL(c.req.url).origin.replace(/\/$/, '');
}

const placeOf = (metadata: unknown): string | null => {
  const place = (metadata as { location?: unknown } | null)?.location;
  return typeof place === 'string' ? place.trim() : null;
};

// ─── Public feed ─────────────────────────────────────────────────────────────
// GET /api/ics/feed/:token — token IS the auth. No JWT, no session.
// Returns a text/calendar VCALENDAR with the user's tasks-with-due-dates and
// ICS-ingested events. Subscribed clients (Apple/Google/Outlook) re-fetch on
// their own schedule; we never push.
export function createIcsPublicRoutes(limiter: IcsFeedRateLimiter = icsFeedLimiter): Hono {
  const publicRoutes = new Hono();
  publicRoutes.use('/feed/*', limiter.middleware);
  publicRoutes.get('/feed/:token', guarded('GET /feed', async (c) => {
  const token = c.req.param('token');
  if (!token || token.length < 16) {
    return c.text('Not found', 404);
  }

  // A token serves exactly the workspace it was issued in, and only while its
  // owner is an active member there.
  const [feed] = await db
    .select({ id: users.id, name: users.name, org_id: icsPublishTokens.org_id })
    .from(icsPublishTokens)
    .innerJoin(users, eq(users.id, icsPublishTokens.user_id))
    .innerJoin(orgMembers, and(
      eq(orgMembers.org_id, icsPublishTokens.org_id),
      eq(orgMembers.user_id, icsPublishTokens.user_id),
      eq(orgMembers.is_active, true),
    ))
    .where(and(eq(icsPublishTokens.token, token), isNull(icsPublishTokens.revoked_at)))
    .limit(1);
  if (!feed) return c.text('Not found', 404);
  const limited = limiter.consumeValidToken(c, token);
  if (limited) return limited;
  const user = { id: feed.id, name: feed.name };
  const orgId = feed.org_id;

  const horizonStart = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000); // 30 days back
  const horizonEnd = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000); // 1 year forward

  // 1. Live tasks with due dates, where the user is the assignee or a
  // co-assignee (listed once): no deleted or
  // template tasks, nothing from an archived or deleted project.
  const taskRows = await db
    .select({
      id: tasks.id,
      number: tasks.number,
      title: tasks.title,
      description: tasks.description,
      due_date: tasks.due_date,
      project_prefix: projects.prefix,
    })
    .from(tasks)
    .innerJoin(projects, and(eq(tasks.project_id, projects.id), eq(projects.org_id, orgId)))
    .where(
      and(
        eq(tasks.org_id, orgId),
        assignedToUserSql(user.id),
        eq(tasks.is_deleted, false),
        eq(tasks.is_template, false),
        eq(projects.is_archived, false),
        eq(projects.is_deleted, false),
        visibleTaskCondition(user.id),
        isNotNull(tasks.due_date),
        gte(tasks.due_date, horizonStart),
        lte(tasks.due_date, horizonEnd),
      ),
    )
    .limit(500);

  // 2. Deft-native and ICS-ingested events for this user: their own first,
  // then the nearest dates of the calendars they connected.
  const notCancelledSql = sql`lower(coalesce(${events.metadata}->>'status', '')) NOT IN ('canceled', 'cancelled')`;
  const eventRows = await db
    .select({
      id: events.id,
      title: events.title,
      body: events.body,
      source: events.source,
      timestamp: events.timestamp,
      metadata: events.metadata,
    })
    .from(events)
    .where(
      and(
        liveHumanCalendarEventCondition(orgId, user.id),
        notRepeatingSql,
        inArray(events.source, ['native', 'ics']),
        eq(events.event_type, 'calendar_event'),
        notCancelledSql,
        gte(events.timestamp, horizonStart),
        lte(events.timestamp, horizonEnd),
      ),
    )
    .orderBy(sql`${events.source} = 'native' DESC`, eventDistanceSql)
    .limit(1000);
  // Repeating events with a date in that time, each as one series.
  const seriesRows = (await repeatingRows(db, and(
    liveHumanCalendarEventCondition(orgId, user.id),
    inArray(events.source, ['native', 'ics']),
    eq(events.event_type, 'calendar_event'),
    notCancelledSql,
    lte(events.timestamp, horizonEnd),
  )))
    .filter((row) => seriesDates(row, horizonStart, horizonEnd, 1).length > 0).slice(0, 1000);

  const appUrl = env.NEXT_PUBLIC_APP_URL || 'http://localhost:3000';
  const ics = generateICS(
    [
      ...taskRows.map((t) => ({
        uid: `task-${t.id}@deft`,
        summary: `[task] ${t.title}`,
        description: taskDescriptionText(t.description),
        start: t.due_date as Date,
        end: null,
        all_day: true,
        url: `${appUrl}/tasks?task=${t.project_prefix}-${t.number}`,
      })),
      ...seriesRows.map((e) => ({
        uid: `${e.source}-event-${e.id}@deft`, summary: e.title ?? '(untitled)', description: e.body, location: placeOf(e.metadata), start: e.timestamp,
        repeating: e, url: e.source === 'native' ? `${appUrl}/calendar` : null,
      })),
      ...eventRows.map((e) => {
        const meta = (e.metadata ?? {}) as { end?: string | null; all_day?: boolean; allDay?: boolean };
        const parsedEnd = meta.end ? new Date(meta.end) : null;
        return {
          uid: `${e.source}-event-${e.id}@deft`,
          summary: e.title ?? '(untitled)',
          description: e.body ?? null,
          location: placeOf(e.metadata),
          start: e.timestamp as Date,
          end: parsedEnd && !Number.isNaN(parsedEnd.getTime()) ? parsedEnd : null,
          all_day: meta.all_day === true || meta.allDay === true,
          url: e.source === 'native' ? `${appUrl}/calendar` : null,
        };
      }),
    ],
    { name: `Deft — ${user.name}`, description: 'Your tasks and synced events from Deft' },
  );

  return new Response(ics, {
    status: 200,
    headers: {
      'Content-Type': 'text/calendar; charset=utf-8',
      'Content-Disposition': 'inline; filename="deft.ics"',
      // The person's tasks and events: no browser or proxy may keep them
      // (check 14.3). Calendar apps poll on their own schedule regardless.
      'Cache-Control': 'private, no-store',
    },
  });
  }));
  return publicRoutes;
}

export const icsPublicRoutes = createIcsPublicRoutes();

// ─── Authenticated management ────────────────────────────────────────────────

// GET /api/ics/subscriptions
icsRoutes.get('/subscriptions', guarded('GET /subscriptions', async (c) => {
  const user = c.get('user') as { id: string; org_id: string };
  const subs = await db
    .select()
    .from(icsSubscriptions)
    .where(and(eq(icsSubscriptions.user_id, user.id), eq(icsSubscriptions.org_id, user.org_id)));
  return c.json(subs);
}));

const icsUrlSchema = z.string().trim().min(1).max(2048).refine((value) => {
  try {
    const normalized = value.replace(/^webcal:\/\//i, 'https://');
    const url = new URL(normalized);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}, 'Must be an http, https, or webcal ICS URL');

// A feed address no fetch could use is refused before it is stored, in the
// shape the AI address fields use (routes/org.ts). Every fetch checks the
// address again (lib/public-http-fetch.ts). Preview is not checked here: it
// fetches at once, and answers a refused address exactly like a connection
// failure.
export const ICS_URL_NOT_PUBLIC = 'ICS_URL_NOT_PUBLIC';
const ICS_URL_NOT_PUBLIC_MESSAGE = 'Calendar feeds must use a public internet address on port 80 or 443, without a user name or password. '
  + 'This address points to a private network, to this server or to another port, carries a user name or password, '
  + 'or its name could not be found.';

// POST /api/ics/subscriptions
const createSchema = z.object({
  ics_url: icsUrlSchema,
  label: z.string().max(120).optional(),
  sync_interval_min: z.number().int().min(5).max(720).optional(),
});

const previewSchema = z.object({
  ics_url: icsUrlSchema,
});

const updateSchema = z.object({
  label: z.string().max(120).nullable().optional(),
  sync_interval_min: z.number().int().min(5).max(720).optional(),
  is_active: z.boolean().optional(),
});

const inputError = (error: z.ZodError): string => error.issues.some((issue) => issue.path[0] === 'ics_url')
  ? 'Enter the whole address of the calendar. It starts with https://, http:// or webcal://.'
  : 'Invalid input';

// POST /api/ics/preview
icsRoutes.post('/preview', guarded('POST /preview', async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const parsed = previewSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: inputError(parsed.error), code: 'VALIDATION_ERROR' }, 400);
  }

  try {
    const text = await fetchCalendarFeedText(parsed.data.ics_url);
    assertCalendarText(text);
    const parsedEvents = parseICS(text).sort((a, b) => a.start.getTime() - b.start.getTime());
    const now = Date.now();
    const upcoming = parsedEvents
      .filter((event) => event.start.getTime() >= now - 24 * 60 * 60 * 1000)
      .slice(0, 5)
      .map((event) => ({
        uid: event.occurrence === null ? event.uid : `${event.uid}#${event.occurrence}`,
        title: event.summary || '(untitled event)',
        starts_at: event.start.toISOString(),
        ends_at: event.end?.toISOString() ?? null,
        all_day: event.all_day,
        location: event.location,
      }));

    return c.json({
      ok: true,
      calendar_name: extractICSCalendarName(text),
      event_count: parsedEvents.length,
      upcoming,
    });
  } catch (err) {
    if (err instanceof WorkspaceLimitError) return limitResponse(c, err);
    logRouteFailure();
    return c.json({
      error: 'Preview failed',
      code: 'PREVIEW_FAILED',
      detail: humanizeIcsError(err),
    }, 502);
  }
}));

icsRoutes.post('/subscriptions', guarded('POST /subscriptions', async (c) => {
  const user = c.get('user') as { id: string; org_id: string };
  const body = await c.req.json().catch(() => ({}));
  const parsed = createSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: inputError(parsed.error), code: 'VALIDATION_ERROR' }, 400);
  }

  let allowed: boolean;
  try {
    allowed = await isAllowedCalendarFeedAddress(parsed.data.ics_url);
  } catch (err) {
    if (err instanceof WorkspaceLimitError) return limitResponse(c, err);
    throw err;
  }
  if (!allowed) return c.json({ error: ICS_URL_NOT_PUBLIC_MESSAGE, code: ICS_URL_NOT_PUBLIC }, 400);

  const url = calendarFeedFetchUrl(parsed.data.ics_url);

  // Read to its end before it is kept: only a calendar is.
  let feed: ParsedFeed;
  try {
    const text = await fetchCalendarFeedText(url);
    assertCalendarText(text);
    feed = readICSFeed(text);
  } catch (err) {
    if (err instanceof WorkspaceLimitError) return limitResponse(c, err);
    logRouteFailure();
    return c.json({ error: humanizeIcsError(err), code: 'ICS_FEED_UNREADABLE' }, 400);
  }

  const [created] = await db
    .insert(icsSubscriptions)
    .values({
      org_id: user.org_id,
      user_id: user.id,
      ics_url: url,
      label: parsed.data.label ?? null,
      sync_interval_min: parsed.data.sync_interval_min ?? 15,
    })
    .returning();
  if (!created) {
    return c.json({ error: 'Failed to create subscription', code: 'CREATE_FAILED' }, 500);
  }

  try {
    await syncOne({
      id: created.id,
      org_id: created.org_id,
      user_id: created.user_id,
      ics_url: created.ics_url,
      label: created.label,
    }, feed);
  } catch (err) {
    logRouteFailure();
    await db
      .update(icsSubscriptions)
      .set({ last_error: humanizeIcsError(err), last_synced_at: new Date() })
      .where(eq(icsSubscriptions.id, created.id));
  }

  const [refreshed] = await db
    .select()
    .from(icsSubscriptions)
    .where(eq(icsSubscriptions.id, created.id))
    .limit(1);

  return c.json(refreshed ?? created, 201);
}));

// PATCH /api/ics/subscriptions/:id
icsRoutes.patch('/subscriptions/:id', guarded('PATCH /subscriptions/:id', async (c) => {
  const user = c.get('user') as { id: string; org_id: string };
  const id = c.req.param('id') as string;
  const body = await c.req.json().catch(() => ({}));
  const parsed = updateSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: 'Invalid input', code: 'VALIDATION_ERROR', detail: parsed.error.message }, 400);
  }

  const updates: Record<string, unknown> = { updated_at: new Date() };
  if (parsed.data.label !== undefined) updates.label = parsed.data.label?.trim() || null;
  if (parsed.data.sync_interval_min !== undefined) updates.sync_interval_min = parsed.data.sync_interval_min;
  if (parsed.data.is_active !== undefined) updates.is_active = parsed.data.is_active;

  const [updated] = await db
    .update(icsSubscriptions)
    .set(updates)
    .where(and(eq(icsSubscriptions.id, id), eq(icsSubscriptions.user_id, user.id), eq(icsSubscriptions.org_id, user.org_id)))
    .returning();
  if (!updated) return c.json({ error: 'Not found', code: 'NOT_FOUND' }, 404);
  return c.json(updated);
}));

// DELETE /api/ics/subscriptions/:id
icsRoutes.delete('/subscriptions/:id', guarded('DELETE /subscriptions/:id', async (c) => {
  const user = c.get('user') as { id: string; org_id: string };
  const id = c.req.param('id') as string;
  const removed = await db.transaction(async (tx) => {
    const [row] = await tx
      .delete(icsSubscriptions)
      .where(and(eq(icsSubscriptions.id, id), eq(icsSubscriptions.user_id, user.id), eq(icsSubscriptions.org_id, user.org_id)))
      .returning({ id: icsSubscriptions.id });
    if (!row) return null;
    // Its events go with it, and Defty's meeting briefs for them. What a person
    // made stays: their own events, and the documents of their meeting notes
    // (only the link to the removed event goes). A sync in progress finishes
    // first or finds the subscription gone (syncOne).
    const imported = and(
      eq(events.org_id, user.org_id),
      eq(events.user_id, user.id),
      eq(events.source, 'ics'),
      sql`starts_with(${events.external_id}, ${`${id}:`})`,
    );
    // Held first, so a brief that is being saved for one is seen and removed.
    await tx.select({ id: events.id }).from(events).where(imported).for('update');
    await tx.delete(meetingBriefs).where(inArray(meetingBriefs.event_id, tx.select({ id: events.id }).from(events).where(imported)));
    await tx.delete(events).where(imported);
    return row;
  });
  if (!removed) return c.json({ error: 'Not found', code: 'NOT_FOUND' }, 404);
  return c.json({ ok: true });
}));

// POST /api/ics/subscriptions/:id/sync — force-sync a single subscription
icsRoutes.post('/subscriptions/:id/sync', guarded('POST /subscriptions/:id/sync', async (c) => {
  const user = c.get('user') as { id: string; org_id: string };
  const id = c.req.param('id') as string;
  const [sub] = await db
    .select()
    .from(icsSubscriptions)
    .where(and(eq(icsSubscriptions.id, id), eq(icsSubscriptions.user_id, user.id), eq(icsSubscriptions.org_id, user.org_id)))
    .limit(1);
  if (!sub) return c.json({ error: 'Not found', code: 'NOT_FOUND' }, 404);

  try {
    const { count } = await syncOne({
      id: sub.id,
      org_id: sub.org_id,
      user_id: sub.user_id,
      ics_url: sub.ics_url,
      label: sub.label,
    });
    const [refreshed] = await db
      .select()
      .from(icsSubscriptions)
      .where(eq(icsSubscriptions.id, sub.id))
      .limit(1);
    return c.json({ ok: true, count, subscription: refreshed });
  } catch (err) {
    // At the workspace's limit nothing was fetched: the feed's own schedule is left as it was.
    if (err instanceof WorkspaceLimitError) return limitResponse(c, err);
    logRouteFailure();
    const msg = humanizeIcsError(err);
    await db
      .update(icsSubscriptions)
      .set({ last_error: msg, last_synced_at: new Date() })
      .where(eq(icsSubscriptions.id, sub.id));
    return c.json({ error: 'Sync failed', code: 'SYNC_FAILED', detail: msg }, 502);
  }
}));

type FeedDb = Pick<typeof db, 'select' | 'insert'>;

// The caller's live feed token in their current workspace, created if missing.
// The partial unique index keeps one live row per person per workspace, so
// concurrent first loads converge on the same row.
async function liveFeedToken(tx: FeedDb, user: { id: string; org_id: string }): Promise<string> {
  const live = and(eq(icsPublishTokens.org_id, user.org_id), eq(icsPublishTokens.user_id, user.id), isNull(icsPublishTokens.revoked_at));
  const read = async () => (await tx.select({ token: icsPublishTokens.token }).from(icsPublishTokens).where(live).limit(1))[0]?.token;
  const existing = await read();
  if (existing) return existing;
  await tx.insert(icsPublishTokens).values({ org_id: user.org_id, user_id: user.id, token: newPublishToken() }).onConflictDoNothing();
  const created = await read();
  if (!created) throw new Error('Feed token could not be created');
  return created;
}

// GET /api/ics/my-feed-url — the caller's feed URL for their current workspace.
icsRoutes.get('/my-feed-url', guarded('GET /my-feed-url', async (c) => {
  const user = c.get('user') as { id: string; org_id: string };
  const token = await liveFeedToken(db, user);
  // Public feed URL — clients paste this into their calendar app.
  return c.json({ feed_url: `${publicApiBase(c)}/api/ics/feed/${token}` });
}));

// POST /api/ics/my-feed-url/regenerate — rotate the current workspace's feed
// token. Subscribers of the old URL get 404 until they update it; feeds in
// other workspaces are unchanged.
icsRoutes.post('/my-feed-url/regenerate', guarded('POST /my-feed-url/regenerate', async (c) => {
  const user = c.get('user') as { id: string; org_id: string };
  const token = await db.transaction(async (tx) => {
    await tx.update(icsPublishTokens).set({ revoked_at: new Date() }).where(and(
      eq(icsPublishTokens.org_id, user.org_id), eq(icsPublishTokens.user_id, user.id), isNull(icsPublishTokens.revoked_at)));
    return liveFeedToken(tx, user);
  });
  return c.json({ feed_url: `${publicApiBase(c)}/api/ics/feed/${token}` });
}));
