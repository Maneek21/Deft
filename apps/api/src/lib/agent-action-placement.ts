/**
 * Where an agent's action stands in a conversation, for its card while it
 * waits and for its receipt or dismissal afterwards: under the message it
 * names, or else under the message the agent was answering when it proposed
 * it (a Knowledge page or a document need not name the chat it came from).
 *
 * This only finds the place, as `msg`, for the actions `a` of one room. It is
 * no permission: whoever lists them applies the usual rule for who may see an
 * action, and a place found this way is not a source the action cites.
 *
 * `messageIds` keeps the actions placed at one of these messages of the room,
 * each looked up by the message it names and by the message it answered.
 */
import { sql, type SQL } from 'drizzle-orm';

export function actionsInRoomSql(orgId: string, spaceId: string, messageIds?: readonly string[]): SQL {
  if (messageIds) {
    const asked = sql`= ANY(${sql.param([...messageIds])}::text[])`;
    return sql`(SELECT named.id AS action_id, named.message_id AS at_message FROM agent_actions named
        WHERE named.org_id = ${orgId} AND named.message_id ${asked}
      UNION ALL
      SELECT answering.id, origin.source_id FROM agent_channel_events origin
        JOIN agent_actions answering ON answering.channel_event_id = origin.id AND answering.org_id = origin.org_id
          AND answering.agent_employee_id = origin.agent_employee_id AND answering.message_id IS NULL
        WHERE origin.org_id = ${orgId} AND origin.source_kind = 'message' AND origin.source_id ${asked}
          AND (origin.space_id IS NULL OR origin.space_id = ${spaceId})
    ) place
    JOIN agent_actions a ON a.id = place.action_id AND a.org_id = ${orgId}
    JOIN messages msg ON msg.id = place.at_message AND msg.space_id = ${spaceId} AND msg.org_id = ${orgId}`;
  }
  return sql`agent_actions a
    LEFT JOIN agent_channel_events origin ON origin.id = a.channel_event_id
      AND origin.org_id = a.org_id AND origin.agent_employee_id = a.agent_employee_id
      AND origin.source_kind = 'message' AND a.message_id IS NULL
    JOIN messages msg ON msg.id = COALESCE(a.message_id, origin.source_id)
      AND (origin.space_id IS NULL OR origin.space_id = msg.space_id)
      AND msg.space_id = ${spaceId} AND msg.org_id = ${orgId} AND a.org_id = ${orgId}`;
}
