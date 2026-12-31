import { and, eq, or, sql, type SQL } from 'drizzle-orm';
import { agentEmployees, attentionItems, connectedAccounts, events, orgMembers, users } from '@deft/db/schema';
import { canonicalDeftyEmployeeCondition } from './defty-identity.js';
import { eventInviteKeySql, knownToOrganizerSql } from './event-people.js';

/** Who sees a calendar event. This is the one rule for every calendar read;
 * changing or cancelling an event stays with its own user (events.user_id).
 *
 * Events belong to their direct user or to the owner of the connected account.
 * The connected account must be in the event's organization as well. An event
 * made in Deft is also seen, read-only, by each attendee (metadata.attendees,
 * matched by email, ignoring case) who is an active owner, admin or member of
 * the event's organization. A guest, a deactivated member and anyone outside
 * the organization see nothing. An imported event stays its owner's: one from
 * another calendar, and an accepted invitation, which is stored as a native
 * event too but carries its own source fields (native-calendar-invitation-create.ts).
 * So only an event whose metadata holds nothing but the fields Deft writes
 * (DEFT_EVENT_FIELDS) is shared; anything else fails closed.
 *
 * An event that a guest organizes is on the calendar of the people who share a
 * room with them. It stays there afterwards for whoever was invited or said yes
 * or maybe, and did not decline. */
export const DEFT_EVENT_FIELD_NAMES = ['start', 'end', 'location', 'attendees', 'hangoutLink', 'status', 'allDay', 'repeat'] as const;
const DEFT_EVENT_FIELDS = sql.raw(DEFT_EVENT_FIELD_NAMES.map((name) => `'${name}'`).join(', '));

/** An event made in Deft, not an accepted invitation: its metadata holds only the fields Deft writes. */
export function isDeftMadeEvent(event: { source: string; metadata: unknown }): boolean {
  return event.source === 'native' && event.metadata !== null && typeof event.metadata === 'object'
    && Object.keys(event.metadata).every((name) => (DEFT_EVENT_FIELD_NAMES as readonly string[]).includes(name));
}

/** Whether the attendee of ownerCondition keeps an event whose organizer they share no room with. */
function keepsEventSql(viewerUserId: string | typeof agentEmployees.user_id): SQL {
  return sql`(CASE (SELECT own_entry ->> 'responseStatus' FROM jsonb_array_elements(CASE
      WHEN jsonb_typeof(${events.metadata} -> 'attendees') = 'array' THEN ${events.metadata} -> 'attendees'
      ELSE '[]'::jsonb END) AS own_entry
    WHERE lower(own_entry ->> 'email') = lower(attendee_user.email) LIMIT 1)
    WHEN 'accepted' THEN true WHEN 'tentative' THEN true WHEN 'declined' THEN false
    ELSE EXISTS (SELECT 1 FROM ${attentionItems} WHERE ${attentionItems.org_id} = ${events.org_id}
      AND ${attentionItems.user_id} = ${viewerUserId} AND ${attentionItems.dedupe_key} = ${eventInviteKeySql(events.id)}) END)`;
}

function ownerCondition(viewerUserId: string | typeof agentEmployees.user_id): SQL {
  return sql`(${events.user_id} = ${viewerUserId} OR EXISTS (
    SELECT 1 FROM ${connectedAccounts}
    WHERE ${connectedAccounts.id} = ${events.connected_account_id}
      AND ${connectedAccounts.org_id} = ${events.org_id}
      AND ${connectedAccounts.user_id} = ${viewerUserId}
  ) OR (${events.source} = 'native' AND ${events.event_type} = 'calendar_event'
    AND jsonb_typeof(${events.metadata}) = 'object'
    AND NOT EXISTS (SELECT 1 FROM jsonb_object_keys(CASE WHEN jsonb_typeof(${events.metadata}) = 'object'
      THEN ${events.metadata} ELSE '{}'::jsonb END) AS field(name) WHERE field.name NOT IN (${DEFT_EVENT_FIELDS}))
    AND EXISTS (
    SELECT 1 FROM ${orgMembers} attendee_member
    INNER JOIN ${users} attendee_user ON attendee_user.id = attendee_member.user_id
    WHERE attendee_member.org_id = ${events.org_id}
      AND attendee_member.user_id = ${viewerUserId}
      AND attendee_member.is_active = true
      AND attendee_member.role IN ('owner', 'admin', 'member')
      AND lower(attendee_user.email) IN (
        SELECT lower(attendee ->> 'email') FROM jsonb_array_elements(CASE
          WHEN jsonb_typeof(${events.metadata} -> 'attendees') = 'array' THEN ${events.metadata} -> 'attendees'
          ELSE '[]'::jsonb END) AS attendee)
      AND (${knownToOrganizerSql(events.user_id, events.org_id, viewerUserId)} OR ${keepsEventSql(viewerUserId)})
  )))`;
}

/** How far an event is from now, in seconds. A repeating event has a row for
 * each date up to a year ahead (workers/handlers/ics-sync.ts), so a read that
 * takes a limited number of events takes the nearest ones. */
export const eventDistanceSql: SQL = sql`abs(extract(epoch FROM ${events.timestamp} - (now() AT TIME ZONE 'UTC')))`;

/** Use for a host-authenticated human or native Defty caller. A stale or
 * removed organization membership cannot read private calendar content. */
export function liveHumanCalendarEventCondition(orgId: string, userId: string): SQL {
  return and(
    eq(events.org_id, orgId),
    ownerCondition(userId),
    sql`EXISTS (SELECT 1 FROM ${orgMembers}
      WHERE ${orgMembers.org_id} = ${orgId}
        AND ${orgMembers.user_id} = ${userId}
        AND ${orgMembers.is_active} = true)`,
  )!;
}

/** Employee credentials identify only the current employee's own shadow
 * member. A triggering user's id is never a delegated calendar credential. */
export function liveEmployeeCalendarEventCondition(orgId: string, employeeId: string): SQL {
  return and(
    eq(events.org_id, orgId),
    sql`EXISTS (SELECT 1 FROM ${agentEmployees}
      INNER JOIN ${orgMembers}
        ON ${orgMembers.org_id} = ${agentEmployees.org_id}
       AND ${orgMembers.user_id} = ${agentEmployees.user_id}
      WHERE ${agentEmployees.id} = ${employeeId}
        AND ${agentEmployees.org_id} = ${orgId}
        AND ${agentEmployees.is_active} = true
        AND ${orgMembers.is_active} = true
        AND ${or(eq(agentEmployees.is_deleted, false), canonicalDeftyEmployeeCondition())}
        AND ${ownerCondition(agentEmployees.user_id)})`,
  )!;
}
