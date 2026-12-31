// Who is on a calendar event, as SQL for any query. One rule for who may
// answer it, who is told about it and who may read a notice about it.
import { sql, type SQL, type SQLWrapper } from 'drizzle-orm';

/** The key of a person's invitation to an event among their notices (event-replies.ts). */
export const eventInviteKeySql = (eventId: SQLWrapper): SQL => sql`('event-invite:' || ${eventId})`;

/**
 * True unless the organizer is a guest who shares no room with `personId`: a
 * guest may not learn that this person is in the workspace
 * (people-visibility-sql.ts), so for the event they are nobody.
 */
export function knownToOrganizerSql(organizerId: SQLWrapper, orgId: SQLWrapper, personId: string | SQLWrapper): SQL {
  return sql`(NOT COALESCE((SELECT organizer_member.role = 'guest' FROM org_members organizer_member
      WHERE organizer_member.org_id = ${orgId} AND organizer_member.user_id = ${organizerId}), false)
    OR EXISTS (SELECT 1 FROM space_members organizer_room
      JOIN spaces shared_room ON shared_room.id = organizer_room.space_id AND shared_room.org_id = ${orgId}
      JOIN space_members person_room ON person_room.space_id = organizer_room.space_id AND person_room.user_id = ${personId}
      WHERE organizer_room.user_id = ${organizerId}))`;
}

/** `userId` is on the event of the outer `events` row named `event`, by the address they sign in with, and its organizer may know it. */
export function onEventSql(event: string, userId: string | SQLWrapper): SQL {
  const column = (name: string) => sql.raw(`${event}.${name}`);
  return sql`(lower(btrim((SELECT person_on_event.email FROM users person_on_event WHERE person_on_event.id = ${userId}))) IN (
      SELECT lower(btrim(attendee ->> 'email')) FROM jsonb_array_elements(CASE
        WHEN jsonb_typeof(${column('metadata')} -> 'attendees') = 'array' THEN ${column('metadata')} -> 'attendees' ELSE '[]'::jsonb END) AS attendee)
    AND ${knownToOrganizerSql(column('user_id'), column('org_id'), userId)})`;
}
