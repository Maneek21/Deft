import { Hono } from 'hono';
import { eq, and } from 'drizzle-orm';
import { z } from 'zod';
import { nativeCreate, nativeCreateKey, NativeCreateError } from '../lib/native-create.js';
import { events } from '@deft/db/schema';
import { createNativeCalendarEventInTransaction } from '../lib/native-calendar.js';
import { validateCalendarEventRange } from '../lib/calendar-event-range.js';
import { meetingLinkSchema, storedMeetingLink, withMeetingChannels } from '../lib/meeting-link.js';
import { deleteOwnNativeEvent } from '../lib/native-event-delete.js';
import { changeOwnNativeEvent, EVENT_ANSWERS, keepAnswers, onePerAddress, replyToEvent, tellNewEvent, type AfterCommit } from '../lib/event-replies.js';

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

  const link = await storedMeetingLink({ orgId: user.org_id, userId: user.id }, meeting_link ?? null, null);
  if (!link) return c.json(CLOSED_CHANNEL, 400);

  const afterCommit: AfterCommit = [];
  const { value: created } = await nativeCreate({
    orgId: user.org_id, userId: user.id, operation: 'event',
    key: nativeCreateKey(c.req.header('Idempotency-Key')), payload: parsed.data,
    replay: async (tx, id) => (await tx.select().from(events).where(and(eq(events.id, id), eq(events.org_id, user.org_id), eq(events.user_id, user.id), eq(events.source, 'native'))).limit(1))[0],
    create: async (tx) => {
      const event = await createNativeCalendarEventInTransaction(tx, { orgId: user.org_id, userId: user.id, email: user.email,
        input: { title, start, end, description, location, attendees: onePerAddress(metadata?.attendees ?? []), meetingLink: link.link } });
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

// PATCH /:id — update a native event
eventRoutes.patch('/:id', async (c) => {
  const user = c.get('user');
  const id = c.req.param('id');
  const parsed = createEventSchema.partial().safeParse(await c.req.json());
  if (!parsed.success) {
    return c.json({ error: 'Invalid event update', code: 'VALIDATION_ERROR' }, 400);
  }
  const body = parsed.data;

  // Read and written under one lock, so that an answer given meanwhile stays (lib/event-replies.ts).
  const changed = await changeOwnNativeEvent<{ error: string; code: string }>({ orgId: user.org_id, userId: user.id }, id, async (existing, tx) => {
    const updates: Partial<typeof events.$inferInsert> = {};
    const metaUpdates = { ...(existing.metadata as any) };

    if (body.start !== undefined || body.end !== undefined) {
      const range = validateCalendarEventRange(
        body.start ?? metaUpdates.start ?? existing.timestamp.toISOString(),
        body.end ?? metaUpdates.end,
      );
      if (!range.ok) return { refused: { error: range.error, code: range.code } };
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
      if (!link) return { refused: CLOSED_CHANNEL };
      metaUpdates.hangoutLink = link.link;
    }
    return { updates: { ...updates, metadata: metaUpdates } };
  });

  if (!changed) {
    return c.json({ error: 'Event not found or not editable', code: 'NOT_FOUND' }, 404);
  }
  if ('refused' in changed) return c.json(changed.refused, 400);
  const [answer] = await withMeetingChannels({ orgId: user.org_id, userId: user.id }, [changed.event]);
  return c.json(answer);
});

// DELETE /:id — delete a native event
eventRoutes.delete('/:id', async (c) => {
  const user = c.get('user');
  const id = c.req.param('id');

  // Its meeting-prep briefs go with it (lib/native-event-delete.ts).
  const deleted = await deleteOwnNativeEvent(user.org_id, user.id, id);
  if (!deleted) {
    return c.json({ error: 'Event not found or not deletable', code: 'NOT_FOUND' }, 404);
  }

  return c.json({ deleted: true });
});

const replySchema = z.object({ response: z.enum(EVENT_ANSWERS) }).strict();

// POST /:id/reply { response } — a person on the event says yes, maybe or no, for themselves
eventRoutes.post('/:id/reply', async (c) => {
  const user = c.get('user');
  const parsed = replySchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: 'Answer with accepted, tentative or declined', code: 'VALIDATION_ERROR' }, 400);
  const outcome = await replyToEvent({ orgId: user.org_id, userId: user.id }, c.req.param('id'), parsed.data.response);
  if (!outcome.ok) return c.json({ error: outcome.error, code: outcome.code }, outcome.status);
  return c.json({ response: outcome.response });
});
