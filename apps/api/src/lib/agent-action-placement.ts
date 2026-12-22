/**
 * Where an agent's action stands in a conversation, for its card while it
 * waits and for its receipt or dismissal afterwards: under the message it
 * names, or else under the message the agent was answering when it proposed
 * it (a Knowledge page or a document need not name the chat it came from).
 *
 * This only finds the place, as `msg`, for the actions `a` of one room. It is
 * no permission: whoever lists them applies the usual rule for who may see an
 * action, and a place found this way is not a source the action cites.
 */
import { sql, type SQL } from 'drizzle-orm';

export function actionsInRoomSql(orgId: string, spaceId: string): SQL {
  return sql`agent_actions a
    LEFT JOIN agent_channel_events origin ON origin.id = a.channel_event_id
      AND origin.org_id = a.org_id AND origin.agent_employee_id = a.agent_employee_id
      AND origin.source_kind = 'message' AND a.message_id IS NULL
    JOIN messages msg ON msg.id = COALESCE(a.message_id, origin.source_id)
      AND (origin.space_id IS NULL OR origin.space_id = msg.space_id)
      AND msg.space_id = ${spaceId} AND msg.org_id = ${orgId} AND a.org_id = ${orgId}`;
}
