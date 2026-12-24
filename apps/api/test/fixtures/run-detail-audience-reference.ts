/**
 * Who may receive an agent message's run details, asked for one viewer at a
 * time: `agentRunDetailAudience` of apps/api/src/lib/agent-message-run-details.ts
 * at c344e46f, copied verbatim with what only it uses, before viewers were
 * asked for together. The rules it calls are imported from the source. Do not
 * edit: it is the oracle of agent-run-details-viewers-db.test.ts.
 */
import { and, eq, inArray, sql } from 'drizzle-orm';
import { agentActions, messages } from '@deft/db/schema';
import { db } from '../../src/lib/db.js';
import { hasAgentRunDetails, type MessageDetailViewer } from '../../src/lib/agent-message-run-details.js';
import { actionContentVisibleSql, canonicalDeftyActionSql, visibleModuleActionSql } from '../../src/lib/module-action-visibility.js';
import { readableSpaceSql } from '../../src/lib/space-visibility.js';

type DetailMessage = { id: string; user_id: string; space_id?: string | null; metadata: unknown };

function isRecord(value: unknown): value is Record<string, any> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

const RESULT_ACTION_KEYS = ['approval_execution_result_for_action_id', 'approval_rejection_result_for_action_id', 'agent_action_id'] as const;

/** Stands for a result row whose markers name no single resolvable action. */
const UNRESOLVABLE_ACTION = Symbol('unresolvable-action');

/**
 * The action a result row reports on. Null when the row carries no result
 * marker. A marker that is not a valid id, or markers that name different
 * actions, resolve to no action: such a row's details go to owners/admins only
 * and never fall through to authorship.
 */
function resultActionId(metadata: unknown): string | typeof UNRESOLVABLE_ACTION | null {
  if (!isRecord(metadata)) return null;
  const named = new Set<string>();
  for (const key of RESULT_ACTION_KEYS) {
    if (!Object.hasOwn(metadata, key)) continue;
    const value = metadata[key];
    if (typeof value !== 'string' || value.length === 0 || value.length > 255) return UNRESOLVABLE_ACTION;
    named.add(value);
  }
  if (named.size > 1) return UNRESOLVABLE_ACTION;
  return named.values().next().value ?? null;
}

/** Ids of the given messages whose run details this viewer may receive. */
export async function agentRunDetailAudience(viewer: MessageDetailViewer, rows: readonly DetailMessage[]): Promise<Set<string>> {
  const candidates = rows.filter((row) => hasAgentRunDetails(row.metadata));
  if (candidates.length === 0) return new Set();
  const granted = new Set<string>();
  // Owners/admins read a run's details where they can read its room now
  // (W2-FIX-006); anywhere else only by the rules below, like everyone.
  if (viewer.role === 'owner' || viewer.role === 'admin') {
    const roomIds = [...new Set(candidates.map((row) => row.space_id).filter((id): id is string => typeof id === 'string' && id.length > 0))];
    // An alias: readableSpaceSql reads `spaces` itself.
    const readable = roomIds.length === 0 ? { rows: [] } : await db.execute(sql`SELECT run_room.id FROM spaces run_room
      WHERE run_room.org_id = ${viewer.org_id}
        AND run_room.id IN (${sql.join(roomIds.map((id) => sql`${id}`), sql`, `)})
        AND ${readableSpaceSql(viewer.id, sql.raw('run_room.id'), sql.raw('run_room.org_id'))}`);
    const readableRooms = new Set((readable.rows as Array<{ id: string }>).map((row) => row.id));
    // A result row follows its action's audience below, never the room alone;
    // a row an action is anchored to also needs that action's content
    // (actionContentVisibleSql): its details can carry the action's content.
    const inRoom = candidates.filter((row) => row.space_id && readableRooms.has(row.space_id) && resultActionId(row.metadata) === null);
    const hiddenAnchors = inRoom.length === 0 ? [] : await db.selectDistinct({ message_id: agentActions.message_id }).from(agentActions).where(and(
      eq(agentActions.org_id, viewer.org_id),
      inArray(agentActions.message_id, inRoom.map((row) => row.id)),
      sql`NOT ${actionContentVisibleSql(viewer.role ?? undefined, { userId: viewer.id, orgId: viewer.org_id })}`,
    ));
    const hidden = new Set(hiddenAnchors.map((row) => row.message_id));
    for (const row of inRoom) if (!hidden.has(row.id)) granted.add(row.id);
    if (granted.size === candidates.length) return granted;
  }

  // A row that records the outcome of one action (an approval execution or
  // rejection result, an agent document) has exactly that action's audience
  // under the shared rule. Its author (for example the approver) gets nothing
  // from authorship.
  const resultRows = new Map<string, string | typeof UNRESOLVABLE_ACTION>();
  for (const row of candidates) {
    const actionId = resultActionId(row.metadata);
    if (actionId) resultRows.set(row.id, actionId);
  }
  const namedActions = [...new Set(resultRows.values())].filter((id): id is string => typeof id === 'string');
  if (namedActions.length > 0) {
    const visible = await db.select({ id: agentActions.id }).from(agentActions).where(and(
      eq(agentActions.org_id, viewer.org_id),
      inArray(agentActions.id, namedActions),
      visibleModuleActionSql(viewer.role ?? undefined, { userId: viewer.id, orgId: viewer.org_id }),
      // A result row carries the action's content: D-003's content rule too.
      actionContentVisibleSql(viewer.role ?? undefined, { userId: viewer.id, orgId: viewer.org_id }),
    ));
    const visibleIds = new Set(visible.map((row) => row.id));
    for (const [messageId, actionId] of resultRows) if (typeof actionId === 'string' && visibleIds.has(actionId)) granted.add(messageId);
  }
  const resolved = (row: DetailMessage) => resultRows.has(row.id) || granted.has(row.id);

  // Any other run row: its author (a requester's own tool-result row).
  for (const row of candidates) if (!resolved(row) && row.user_id === viewer.id) granted.add(row.id);

  // The requester: the author of the message this reply answers (or whose
  // clarification draft it holds), in the same space.
  const replyTargets = new Map<string, DetailMessage[]>();
  for (const row of candidates) {
    if (resolved(row) || !isRecord(row.metadata)) continue;
    const pending = isRecord(row.metadata.defty_pending) ? row.metadata.defty_pending.request_message_id : undefined;
    for (const target of new Set([row.metadata.reply_to_message_id, pending])) {
      if (typeof target === 'string') replyTargets.set(target, [...(replyTargets.get(target) ?? []), row]);
    }
  }
  if (replyTargets.size > 0) {
    // ...while they can still read the room they asked in (W2-FIX-006).
    const asked = await db.select({ id: messages.id, space_id: messages.space_id }).from(messages).where(and(
      inArray(messages.id, [...replyTargets.keys()]),
      eq(messages.org_id, viewer.org_id),
      eq(messages.user_id, viewer.id),
      readableSpaceSql(viewer.id, messages.space_id, messages.org_id),
    ));
    for (const request of asked) {
      for (const row of replyTargets.get(request.id) ?? []) {
        if (!row.space_id || row.space_id === request.space_id) granted.add(row.id);
      }
    }
  }

  // The audience of a Defty action anchored to the message, under the shared rule.
  const remaining = candidates.filter((row) => !resolved(row)).map((row) => row.id);
  if (remaining.length > 0) {
    const anchored = await db.selectDistinct({ message_id: agentActions.message_id }).from(agentActions).where(and(
      eq(agentActions.org_id, viewer.org_id),
      inArray(agentActions.message_id, remaining),
      sql`(${agentActions.agent_employee_id} IS NULL OR ${canonicalDeftyActionSql()})`,
      visibleModuleActionSql(viewer.role ?? undefined, { userId: viewer.id, orgId: viewer.org_id }),
      actionContentVisibleSql(viewer.role ?? undefined, { userId: viewer.id, orgId: viewer.org_id }),
    ));
    for (const row of anchored) if (row.message_id) granted.add(row.message_id);
  }
  return granted;
}
