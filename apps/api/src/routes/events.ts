import { Hono } from 'hono';
import { eq, and } from 'drizzle-orm';
import { z } from 'zod';
import { nativeCreate, nativeCreateKey, NativeCreateError } from '../lib/native-create.js';
import { events } from '@deft/db/schema';
import { createNativeCalendarEventInTransaction } from '../lib/native-calendar.js';
import { validateCalendarEventRange } from '../lib/calendar-event-range.js';
import { meetingLinkSchema, storedMeetingLink, withMeetingChannels } from '../lib/meeting-link.js';
import { EVENT_ANSWERS, keepAnswers, onePerAddress, replyToEvent, tellNewEvent, type AfterCommit } from '../lib/event-replies.js';
import { deleteOwnEventDate, deleteOwnNativeEvent } from '../lib/native-event-delete.js';
import { changeOwnNativeEvent, newRepeat, REPEATING_EVENT, repeatRefusal } from '../lib/native-event-update.js';
import { eventRepeat, repeatSchema } from '../lib/event-repeat.js';
import { readEventReminder, REMINDER_MINUTES, setEventReminder } from '../lib/event-reminders.js';
import { limitResponse, WorkspaceLimitError } from '../lib/workspace-limits.js';
import { jsonBody } from '../lib/request-body.js';

export const eventRoutes = new Hono();

const CLOSED_CHANNEL = { error: 'You can’t open this channel', code: 'CHANNEL_NOT_FOUND' };

const attendeeSchema = z.object({
  email: z.string().trim().email(),
  displayName: z.string().trim().min(1).max(120).optional(),
  name: z.string().trim().min(1).max(120).optional(),
});

// Schema for creating a native calendar event
export const createEventSchema = z.object({
  title: z.string().trim().min(1, 'Title is required'),
  start: z.string(),
  end: z.string(),
  description: z.string().optional(),
  location: z.string().optional(),
  metadata: z.object({
    attendees: z.array(attendeeSchema).max(100).optional(),
  }).optional(),
  // How it repeats; null for an event that does not.
  repeat: repeatSchema.nullable().optional(),
  // Left out, a stored link stays (lib/meeting-link.ts).
  meeting_link: meetingLinkSchema.optional(),
});

// POST / — create a native calendar event
eventRoutes.post('/', async (c) => {
  try {
  const user = c.get('user');
  const body = await c.req.json();

  const parsed = createEventSchema.safeParse(body);
  if (!parsed.success) {
    const firstError = Object.values(parsed.error.flatten().fieldErrors)[0]?.[0];
    return c.json({ error: firstError || 'Validation error', code: 'VALIDATION_ERROR' }, 400);
  }

  const { title, start, end, description, location, metadata, meeting_link } = parsed.data;

  const range = validateCalendarEventRange(start, end);
  if (!range.ok) return c.json({ error: range.error, code: range.code }, 400);

  const repeat = parsed.data.repeat ? await newRepeat(parsed.data.repeat, { orgId: user.org_id, userId: user.id }) : undefined;
  const refusal = repeat && repeatRefusal({ timestamp: range.start, metadata: { repeat } });
  if (refusal) return c.json({ error: refusal.error, code: refusal.code }, refusal.status);

  const link = await storedMeetingLink({ orgId: user.org_id, userId: user.id }, meeting_link ?? null, null);
  if (!link) return c.json(CLOSED_CHANNEL, 400);

  const afterCommit: AfterCommit = [];
  const { value: created } = await nativeCreate({
    orgId: user.org_id, userId: user.id, operation: 'event',
    key: nativeCreateKey(c.req.header('Idempotency-Key')), payload: parsed.data,
    replay: async (tx, id) => (await tx.select().from(events).where(and(eq(events.id, id), eq(events.org_id, user.org_id), eq(events.user_id, user.id), eq(events.source, 'native'))).limit(1))[0],
    create: async (tx) => {
      const event = await createNativeCalendarEventInTransaction(tx, { orgId: user.org_id, userId: user.id, email: user.email,
        input: { title, start, end, description, location, attendees: onePerAddress(metadata?.attendees ?? []), meetingLink: link.link, repeat } });
      return tellNewEvent(tx, event, afterCommit);
    },
  });
  for (const effect of afterCommit) await effect();
  const [answer] = await withMeetingChannels({ orgId: user.org_id, userId: user.id }, [created!]);
  return c.json(answer, 201);
  } catch (err) {
    if (err instanceof NativeCreateError) return c.json({ error: err.message, code: err.code }, err.status);
    throw err;
  }
});

// `all_dates`: the change is meant for every date of an event that repeats.
const updateEventSchema = createEventSchema.partial().extend({ all_dates: z.boolean().optional() });

// PATCH /:id — update a native event. A repeating event changes on every date;
// its start and end are those of its first date, and need all_dates.
eventRoutes.patch('/:id', async (c) => {
  const user = c.get('user');
  const parsed = updateEventSchema.safeParse(await jsonBody(c));
  if (!parsed.success) {
    return c.json({ error: 'Invalid event update', code: 'VALIDATION_ERROR' }, 400);
  }
  const body = parsed.data;

  // Read and written under one lock, so that an answer given meanwhile stays.
  const result = await changeOwnNativeEvent({ orgId: user.org_id, userId: user.id }, c.req.param('id'), async (existing, tx) => {
    const updates: { title?: string; body?: string; timestamp?: Date } = {};
    const { repeat: _repeat, ...metaUpdates } = { ...(existing.metadata as any) };

    if (body.start !== undefined || body.end !== undefined) {
      if (eventRepeat(existing.metadata) && !body.all_dates) return REPEATING_EVENT;
      const range = validateCalendarEventRange(
        body.start ?? metaUpdates.start ?? existing.timestamp.toISOString(),
        body.end ?? metaUpdates.end,
      );
      if (!range.ok) return { status: 400, error: range.error, code: range.code };
      updates.timestamp = range.start;
      metaUpdates.start = range.start.toISOString();
      metaUpdates.end = range.end.toISOString();
    }

    if (body.title) updates.title = body.title;
    if (body.description !== undefined) updates.body = body.description;
    if (body.location !== undefined) {
      metaUpdates.location = body.location || null;
    }
    if (body.metadata?.attendees !== undefined) {
      metaUpdates.attendees = keepAnswers(existing, onePerAddress(body.metadata.attendees).map((attendee) => ({
        email: attendee.email,
        displayName: attendee.displayName ?? attendee.name ?? attendee.email.split('@')[0]!,
      })), user.email);
    }
    if (body.meeting_link !== undefined) {
      const link = await storedMeetingLink({ orgId: user.org_id, userId: user.id }, body.meeting_link, metaUpdates.hangoutLink, tx);
      if (!link) return { status: 400, ...CLOSED_CHANNEL };
      metaUpdates.hangoutLink = link.link;
    }
    return { set: updates, metadata: metaUpdates, repeat: body.repeat };
  });
  if ('error' in result) return c.json({ error: result.error, code: result.code }, result.status);
  const [answer] = await withMeetingChannels({ orgId: user.org_id, userId: user.id }, [result.event]);
  return c.json(answer);
});

const deleteQuerySchema = z.object({ date: z.iso.date().optional(), all_dates: z.literal('true').optional() });

// DELETE /:id — delete a native event. Of a repeating event, ?date=YYYY-MM-DD
// deletes only that date, and ?all_dates=true the whole event.
eventRoutes.delete('/:id', async (c) => {
  const user = c.get('user');
  const id = c.req.param('id');
  const query = deleteQuerySchema.safeParse({ date: c.req.query('date'), all_dates: c.req.query('all_dates') });
  if (!query.success) return c.json({ error: 'Invalid date or all_dates', code: 'VALIDATION_ERROR' }, 400);

  // Its meeting-prep briefs go with it (lib/native-event-delete.ts).
  const deleted = query.data.date === undefined
    ? await deleteOwnNativeEvent(user.org_id, user.id, id, query.data.all_dates === 'true')
    : await deleteOwnEventDate(user.org_id, user.id, id, query.data.date);
  if (deleted === 'repeats') return c.json({ error: REPEATING_EVENT.error, code: REPEATING_EVENT.code }, REPEATING_EVENT.status);
  if (deleted === 'too_many') {
    return c.json({ error: 'Too many dates of this event were deleted. End it, or delete all dates.', code: 'TOO_MANY_DELETED_DATES' }, 409);
  }
  if (!deleted) {
    return c.json({ error: 'Event not found or not deletable', code: 'NOT_FOUND' }, 404);
  }

  return c.json({ deleted: true });
});

const reminderSchema = z.object({ minutes_before: z.literal(REMINDER_MINUTES).nullable() }).strict();

// GET /:id/reminder — the caller's own reminder on an event they see.
eventRoutes.get('/:id/reminder', async (c) => {
  const user = c.get('user');
  const reminder = await readEventReminder({ orgId: user.org_id, userId: user.id }, c.req.param('id'));
  return reminder ? c.json(reminder) : c.json({ error: 'Event not found', code: 'NOT_FOUND' }, 404);
});

// PUT /:id/reminder { minutes_before } — sets it, before every date of the
// event; null removes it.
eventRoutes.put('/:id/reminder', async (c) => {
  const user = c.get('user');
  const parsed = reminderSchema.safeParse(await jsonBody(c));
  if (!parsed.success) return c.json({ error: 'Invalid reminder', code: 'VALIDATION_ERROR' }, 400);
  try {
    const reminder = await setEventReminder({ orgId: user.org_id, userId: user.id }, c.req.param('id'), parsed.data.minutes_before);
    return reminder ? c.json(reminder) : c.json({ error: 'Event not found', code: 'NOT_FOUND' }, 404);
  } catch (error) {
    if (error instanceof WorkspaceLimitError) return limitResponse(c, error);
    throw error;
  }
});

const replySchema = z.object({ response: z.enum(EVENT_ANSWERS) }).strict();

// POST /:id/reply { response } — a person on the event says yes, maybe or no, for themselves; to one that repeats, for all its dates
eventRoutes.post('/:id/reply', async (c) => {
  const user = c.get('user');
  const parsed = replySchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: 'Answer with accepted, tentative or declined', code: 'VALIDATION_ERROR' }, 400);
  const outcome = await replyToEvent({ orgId: user.org_id, userId: user.id }, c.req.param('id'), parsed.data.response);
  if (!outcome.ok) return c.json({ error: outcome.error, code: outcome.code }, outcome.status);
  return c.json({ response: outcome.response });
});
