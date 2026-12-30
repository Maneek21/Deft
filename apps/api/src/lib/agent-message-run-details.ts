import { withForwardedAnswers } from './forwarded-answer.js';
import { isPersonalAgentSql } from './personal-agent-rule.js';
import { and, eq, inArray, sql, type SQL } from 'drizzle-orm';
import { agentActions, agentEmployees, messages, orgMembers, users } from '@deft/db/schema';
import { documents } from '@deft/db/documents';
import { db } from './db.js';
import { avatarAddress, AVATAR_ADDRESS_SOCKETS, AVATAR_STORED_SOCKETS } from './avatar-address.js';
import { captureRealtimeAccessGeneration, isRealtimeAccessGenerationCurrent } from '../socket.js';
import { projectPendingDeftyMetadataForOutbound } from './defty-pending-action.js';
import { contentVisibleByReader } from './action-content.js';
import { canonicalDeftyActionSql, visibleModuleActionSql } from './module-action-visibility.js';
import { readableSpaceSql } from './space-visibility.js';
import { visibleDocumentCondition } from './document-access.js';
import { draftTextOmittedFromMetadata } from './document-draft-params.js';
import { sendUnreadSignals } from './unread-signal.js';

/**
 * Run details in chat message metadata follow the Defty action audience.
 *
 * A Defty reply can carry what its run did: tool arguments and tool results
 * (`agent_blocks`, `tool_calls`), the planned action graph and a clarification
 * draft (`defty_pending.draft`). Those values can contain content from places
 * only the requester can read, so they are delivered with a message only to
 * the same audience as the actions themselves (module-action-visibility.ts):
 * the requester, an assigned approver of a Defty action anchored to the
 * message, and org owners/admins; a guest only for its own request. Every
 * other member of the space receives only the allowlisted metadata of an
 * agent message (AGENT_METADATA_FOR_EVERYONE): the reply text, the tool names,
 * identity/status keys and a neutral marker of each proposed action (id,
 * action, tier, status). Anything else is audience-only.
 *
 * `pending_actions` entries never carry params on any outbound path: approval
 * cards load action details from the audience-checked action endpoints.
 *
 * Documents (consult rule C4; plan Task M3): a run stores a document only as
 * a reference (lib/document-audience.ts), and a document citation is shown
 * only to a viewer in that audience who can open the document now, with its
 * current title (withViewerDocumentCitations). Owners and admins included:
 * the action audience doesn't open a document.
 */

export type MessageDetailViewer = { id: string; org_id: string; role?: string | null };
type DetailMessage = { id: string; user_id: string; space_id?: string | null; metadata: unknown };

const PENDING_ACTION_MARKER_KEYS = ['id', 'action', 'approval_tier', 'status'] as const;

function isRecord(value: unknown): value is Record<string, any> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** Identity and status of each proposed action; no params, results or state. */
export function pendingActionMarkers(value: unknown): unknown {
  if (!Array.isArray(value)) return value;
  return value.map((entry) => {
    if (!isRecord(entry)) return entry;
    const marker: Record<string, unknown> = {};
    for (const key of PENDING_ACTION_MARKER_KEYS) if (Object.hasOwn(entry, key)) marker[key] = entry[key];
    return marker;
  });
}

/**
 * Metadata keys of agent messages (Defty replies, approval confirmations and
 * results, provider/failure notices, agent documents) that every member of the
 * space may receive: identity, status, the reply's own text and model usage.
 * `agent_blocks`, `tool_calls`, `defty_pending`, `web_search` and
 * `pending_actions` are projected field by field below. Every other key (sources, result copies,
 * error text, warnings, diagnostics, metrics, the action graph, and any key a
 * future writer adds) is delivered only to the action audience.
 */
const AGENT_METADATA_FOR_EVERYONE = new Set([
  'is_agent_reply', 'reply_to_message_id', 'kind', 'hidden', 'subtype', 'model', 'tokens_in', 'tokens_out',
  'duplicate_action_ids', 'rejected_module_actions', 'rejected_action_proposals', 'defty_pending_resolved_at',
  'approval_confirmation_for_message_id', 'confirmed_action_ids', 'rejected_action_ids', 'requested_by_user_id',
  'approval_proposal_original_content', 'approval_resolution_message_id',
  'approval_rejection_result_for_action_id', 'approval_execution_result_for_action_id',
  'agent_action_id', 'source_message_id', 'provider',
]);
/** Keys that make a message an agent-run message wherever they appear. */
const AGENT_RUN_MARKER_KEYS = [
  'agent_blocks', 'tool_calls', 'action_graph', 'defty_pending', 'citations',
  'approval_execution_result', 'pending_actions_error', 'pending_actions',
] as const;
const DEFTY_PENDING_FOR_EVERYONE = ['kind', 'request_message_id', 'request_text', 'question', 'created_at'] as const;

function isAgentRunMessage(metadata: Record<string, any>): boolean {
  return metadata.is_agent_reply === true || metadata.kind === 'tool_result'
    || AGENT_RUN_MARKER_KEYS.some((key) => Object.hasOwn(metadata, key));
}

function projectedAgentBlocks(metadata: Record<string, any>): Record<string, unknown>[] | undefined {
  // A tool-result row's text is the result itself, not a reply.
  if (!Array.isArray(metadata.agent_blocks) || metadata.kind === 'tool_result') return undefined;
  return metadata.agent_blocks.flatMap((block: unknown): Record<string, unknown>[] => {
    if (!isRecord(block)) return [];
    if (block.type === 'text' && typeof block.text === 'string') return [{ type: 'text', text: block.text }];
    if (block.type === 'tool_use' && typeof block.name === 'string') {
      return [{ type: 'tool_use', ...(typeof block.id === 'string' ? { id: block.id } : {}), name: block.name }];
    }
    if (block.type === 'tool_result' && typeof block.tool_use_id === 'string') {
      return [{ type: 'tool_result', tool_use_id: block.tool_use_id, ...(block.is_error === true ? { is_error: true } : {}) }];
    }
    return [];
  });
}

function withoutRunDetails(metadata: Record<string, any>): Record<string, any> {
  const out: Record<string, any> = {};
  for (const key of Object.keys(metadata)) {
    if (AGENT_METADATA_FOR_EVERYONE.has(key)) out[key] = metadata[key];
  }
  const blocks = projectedAgentBlocks(metadata);
  if (blocks) out.agent_blocks = blocks;
  if (Array.isArray(metadata.tool_calls)) {
    out.tool_calls = metadata.tool_calls.flatMap((call: unknown) => {
      if (!isRecord(call)) return [];
      const name = typeof call.tool === 'string' ? { tool: call.tool } : typeof call.name === 'string' ? { name: call.name } : null;
      return name ? [{ ...(typeof call.id === 'string' ? { id: call.id } : {}), ...name }] : [];
    });
  }
  if (isRecord(metadata.defty_pending)) {
    const pending: Record<string, unknown> = {};
    for (const key of DEFTY_PENDING_FOR_EVERYONE) if (Object.hasOwn(metadata.defty_pending, key)) pending[key] = metadata.defty_pending[key];
    out.defty_pending = pending;
  }
  if (Object.hasOwn(metadata, 'pending_actions')) out.pending_actions = pendingActionMarkers(metadata.pending_actions);
  // Everyone learns that the answer used the web; the words searched for are the asker's.
  if (isRecord(metadata.web_search)) {
    const { failed, some_failed: someFailed } = metadata.web_search;
    out.web_search = failed === true ? { failed: true } : someFailed === true ? { some_failed: true } : {};
  }
  return out;
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (isRecord(value)) return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  return JSON.stringify(value) ?? 'null';
}

/** True when an agent message holds anything beyond what every member may receive. */
export function hasAgentRunDetails(metadata: unknown): boolean {
  if (!isRecord(metadata) || !isAgentRunMessage(metadata)) return false;
  const everyone = withoutRunDetails(metadata);
  const full = Object.hasOwn(metadata, 'pending_actions')
    ? { ...metadata, pending_actions: pendingActionMarkers(metadata.pending_actions) }
    : metadata;
  return canonical(everyone) !== canonical(full);
}

/** Outbound metadata for one viewer: `withDetails` comes from agentRunDetailAudience. */
export function projectAgentMessageMetadata<T>(metadata: T, withDetails: boolean): T {
  // M7 fix round 5: a draft's text (a note's, canvas's or document's title and
  // text) reaches nobody through message metadata, owners and admins included,
  // whenever the reply was stored; its requester sees it on the card.
  const projected = draftTextOmittedFromMetadata(projectPendingDeftyMetadataForOutbound(metadata)) as unknown;
  if (!isRecord(projected)) return projected as T;
  const base = Object.hasOwn(projected, 'pending_actions')
    ? { ...projected, pending_actions: pendingActionMarkers(projected.pending_actions) }
    : projected;
  return (withDetails || !hasAgentRunDetails(base) ? base : withoutRunDetails(base)) as T;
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
  const audience = (await runDetailAudiences([viewer], rows)).get(viewer.id)!;
  const authors = [...new Set(rows.flatMap((row) => (audience.has(row.id) ? [row.user_id] : [])))];
  if (authors.length === 0) return audience;
  const withheld = new Set((await db.select({ id: agentEmployees.user_id }).from(agentEmployees).where(and(
    eq(agentEmployees.org_id, viewer.org_id), inArray(agentEmployees.user_id, authors), othersPersonalAgentSql(sql`${viewer.id}`),
  ))).map((row) => row.id));
  for (const row of rows) if (withheld.has(row.user_id)) audience.delete(row.id);
  return audience;
}

/** On agent_employees: somebody else's own Claude or Codex. What it did for an answer is its owner's alone. */
function othersPersonalAgentSql(viewerId: SQL): SQL {
  return sql`(${isPersonalAgentSql(sql`agent_employees.heartbeat_overrides`)} AND agent_employees.created_by IS DISTINCT FROM ${viewerId})`;
}

/**
 * The viewers of one workspace who may receive this message's run details, by
 * the same rule as `agentRunDetailAudience`, asked for everyone of one role
 * together: the rule's conditions depend on the role, so each role present
 * has its own statements.
 */
export async function agentRunDetailViewers(viewers: readonly MessageDetailViewer[], row: DetailMessage): Promise<Set<string>> {
  const byRole = new Map<string, MessageDetailViewer[]>();
  for (const viewer of viewers) {
    const key = JSON.stringify([viewer.org_id, viewer.role ?? null]);
    byRole.set(key, [...(byRole.get(key) ?? []), viewer]);
  }
  const allowed = new Set<string>();
  for (const group of byRole.values()) {
    for (const [viewerId, messageIds] of await runDetailAudiences(group, [row])) if (messageIds.has(row.id)) allowed.add(viewerId);
  }
  return allowed;
}

/**
 * The rule itself: for each of `viewers`, who share a workspace and a role,
 * the ids of `rows` whose run details they may receive. Every statement
 * answers for all of them at once, one row per viewer and thing they may see;
 * for a single viewer it names them directly. Viewers with no role in the
 * workspace receive none.
 */
async function runDetailAudiences(viewers: readonly MessageDetailViewer[], rows: readonly DetailMessage[]): Promise<Map<string, Set<string>>> {
  const audiences = new Map(viewers.map((viewer) => [viewer.id, new Set<string>()]));
  const candidates = rows.filter((row) => hasAgentRunDetails(row.metadata));
  if (candidates.length === 0 || !viewers[0]?.role) return audiences;
  const { org_id: orgId, role } = viewers[0], group = { org_id: orgId, role };
  const reader: string | SQL = viewers.length === 1 ? viewers[0]!.id : sql.raw('run_viewer.user_id');
  const readers = viewers.length === 1 ? sql`` : sql` CROSS JOIN unnest(${sql.param([...audiences.keys()])}::text[]) AS run_viewer(user_id)`;
  const reading = { userId: reader, orgId };
  /** What `query` finds, as id sets by viewer. It selects `viewer_id` and `id`. */
  const byViewer = async (query: SQL): Promise<Map<string, Set<string>>> => {
    const found = new Map(viewers.map((viewer) => [viewer.id, new Set<string>()]));
    for (const row of (await db.execute(query)).rows as Array<{ viewer_id: string; id: string | null }>) if (row.id) found.get(row.viewer_id)?.add(row.id);
    return found;
  };
  const idList = (ids: Iterable<string>) => sql.join([...ids].map((id) => sql`${id}`), sql`, `);

  // Owners/admins read a run's details where they can read its room now
  // (W2-FIX-006); anywhere else only by the rules below, like everyone.
  if (role === 'owner' || role === 'admin') {
    const roomIds = [...new Set(candidates.map((row) => row.space_id).filter((id): id is string => typeof id === 'string' && id.length > 0))];
    // An alias: readableSpaceSql reads `spaces` itself.
    const readableRooms = roomIds.length === 0 ? new Map<string, Set<string>>() : await byViewer(sql`SELECT ${reader}::text AS viewer_id, run_room.id FROM spaces run_room${readers}
      WHERE run_room.org_id = ${orgId}
        AND run_room.id IN (${idList(roomIds)})
        AND ${readableSpaceSql(reader, sql.raw('run_room.id'), sql.raw('run_room.org_id'))}`);
    // A result row follows its action's audience below, never the room alone;
    // a row an action is anchored to also needs that action's content
    // (contentVisibleByReader): its details can carry the action's content.
    const inRoom = new Map(viewers.map((viewer) => [viewer.id, candidates.filter((row) =>
      row.space_id && readableRooms.get(viewer.id)?.has(row.space_id) && resultActionId(row.metadata) === null)]));
    const shownRows = new Set([...inRoom.values()].flat().map((row) => row.id));
    const anchors = shownRows.size === 0 ? [] : await db.select({ id: agentActions.id, message_id: agentActions.message_id }).from(agentActions)
      .where(and(eq(agentActions.org_id, orgId), inArray(agentActions.message_id, [...shownRows])));
    const told = await contentVisibleByReader(group, [...audiences.keys()], anchors.map((row) => row.id));
    for (const [viewerId, inTheirRoom] of inRoom) {
      const hidden = new Set(anchors.filter((row) => !told.get(viewerId)!.has(row.id)).map((row) => row.message_id));
      for (const row of inTheirRoom) if (!hidden.has(row.id)) audiences.get(viewerId)!.add(row.id);
    }
    if ([...audiences.values()].every((granted) => granted.size === candidates.length)) return audiences;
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
  const namedActions = new Set([...resultRows.values()].filter((id): id is string => typeof id === 'string'));
  if (namedActions.size > 0) {
    const visible = await byViewer(sql`SELECT ${reader}::text AS viewer_id, ${agentActions.id} AS id FROM ${agentActions}${readers}
      WHERE ${agentActions.org_id} = ${orgId} AND ${agentActions.id} IN (${idList(namedActions)})
        AND (${visibleModuleActionSql(role, reading)})`);
    // A result row carries the action's content: D-003's content rule too.
    const told = await contentVisibleByReader(group, [...audiences.keys()], [...visible.values()].flatMap((ids) => [...ids]));
    for (const [viewerId, granted] of audiences) {
      const shown = (id: unknown) => typeof id === 'string' && visible.get(viewerId)!.has(id) && told.get(viewerId)!.has(id);
      for (const [messageId, actionId] of resultRows) if (shown(actionId)) granted.add(messageId);
    }
  }
  const resolved = (granted: ReadonlySet<string>, row: DetailMessage) => resultRows.has(row.id) || granted.has(row.id);

  // Any other run row: its author (a requester's own tool-result row).
  for (const [viewerId, granted] of audiences) {
    for (const row of candidates) if (!resolved(granted, row) && row.user_id === viewerId) granted.add(row.id);
  }

  // The requester: the author of the message this reply answers (or whose
  // clarification draft it holds), in the same space.
  const unresolved = (row: DetailMessage) => [...audiences.values()].some((granted) => !resolved(granted, row));
  const replyTargets = new Map<string, DetailMessage[]>();
  for (const row of candidates) {
    if (!unresolved(row) || !isRecord(row.metadata)) continue;
    const pending = isRecord(row.metadata.defty_pending) ? row.metadata.defty_pending.request_message_id : undefined;
    for (const target of new Set([row.metadata.reply_to_message_id, pending])) {
      if (typeof target === 'string') replyTargets.set(target, [...(replyTargets.get(target) ?? []), row]);
    }
  }
  if (replyTargets.size > 0) {
    // ...while they can still read the room they asked in (W2-FIX-006).
    const asked = (await db.execute(sql`SELECT ${messages.id} AS id, ${messages.space_id} AS space_id, ${messages.user_id} AS user_id FROM ${messages}
      WHERE ${messages.id} IN (${idList(replyTargets.keys())}) AND ${messages.org_id} = ${orgId}
        AND ${messages.user_id} = ANY(${sql.param([...audiences.keys()])}::text[])
        AND ${readableSpaceSql(sql`${messages.user_id}`, messages.space_id, messages.org_id)}`)).rows as Array<{ id: string; space_id: string; user_id: string }>;
    for (const request of asked) {
      const granted = audiences.get(request.user_id)!;
      for (const row of replyTargets.get(request.id) ?? []) {
        if (!resolved(granted, row) && (!row.space_id || row.space_id === request.space_id)) granted.add(row.id);
      }
    }
  }

  // The audience of a Defty action anchored to the message, under the shared rule.
  const remaining = candidates.filter(unresolved);
  if (remaining.length > 0) {
    const { rows: anchored } = await db.execute(sql`SELECT ${reader}::text AS viewer_id, ${agentActions.id} AS id, ${agentActions.message_id} AS message_id FROM ${agentActions}${readers}
      WHERE ${agentActions.org_id} = ${orgId} AND ${agentActions.message_id} IN (${idList(remaining.map((row) => row.id))})
        AND (${agentActions.agent_employee_id} IS NULL OR ${canonicalDeftyActionSql()})
        AND (${visibleModuleActionSql(role, reading)})`) as unknown as { rows: Array<{ viewer_id: string; id: string; message_id: string }> };
    const told = await contentVisibleByReader(group, [...audiences.keys()], anchored.map((row) => row.id));
    for (const [viewerId, granted] of audiences) {
      const shown = new Set(anchored.filter((row) => row.viewer_id === viewerId && told.get(viewerId)!.has(row.id)).map((row) => row.message_id));
      for (const row of remaining) if (!resolved(granted, row) && shown.has(row.id)) granted.add(row.id);
    }
  }
  return audiences;
}

/** At most this many documents are named in one projection (a page of messages). */
const MAX_PROJECTED_DOCUMENTS = 200;

/** The documents a message's run details cite (`citations` of type `document`). */
function documentCitationIds(metadata: unknown): string[] {
  if (!isRecord(metadata) || !Array.isArray(metadata.citations)) return [];
  return metadata.citations.flatMap((citation: unknown) => (isRecord(citation) && citation.type === 'document'
    && typeof citation.id === 'string' && citation.id.length > 0 && citation.id.length <= 255 ? [citation.id] : []));
}

/** The statement openableDocumentTitles runs: which of `ids` the viewer can open, with their titles. Exported for its planning test. */
export function openableDocumentTitlesQuery(viewerId: string, orgId: string, ids: readonly string[]) {
  return db.select({ id: documents.id, title: documents.title }).from(documents)
    .where(and(inArray(documents.id, [...ids]), visibleDocumentCondition(viewerId, orgId)));
}

/** The current title of each of `ids` the viewer can open now, through the one access check. */
async function openableDocumentTitles(viewer: MessageDetailViewer, ids: readonly string[]): Promise<Map<string, string>> {
  const unique = [...new Set(ids)].slice(0, MAX_PROJECTED_DOCUMENTS);
  if (unique.length === 0) return new Map();
  const rows = await openableDocumentTitlesQuery(viewer.id, viewer.org_id, unique);
  return new Map(rows.map((row) => [row.id, row.title.trim() || 'Untitled']));
}

/**
 * The metadata's document citations as this viewer may see them (rule C4):
 * each document they can open now (`titles`, from openableDocumentTitles)
 * with its current title and link, and none of the others. Other citations
 * are kept as they are.
 */
function withViewerDocumentCitations<T>(metadata: T, titles: ReadonlyMap<string, string>): T {
  if (!isRecord(metadata) || !Array.isArray(metadata.citations)) return metadata;
  if (!metadata.citations.some((citation: unknown) => isRecord(citation) && citation.type === 'document')) return metadata;
  const citations = metadata.citations.flatMap((citation: unknown) => {
    if (!isRecord(citation) || citation.type !== 'document') return [citation];
    const title = typeof citation.id === 'string' ? titles.get(citation.id) : undefined;
    return title === undefined ? [] : [{ type: 'document', id: citation.id, title, url: `/d/${citation.id}` }];
  });
  return { ...metadata, citations } as T;
}

/** Project a batch of message rows for one viewer. */
export async function projectMessagesForViewer<T extends DetailMessage>(viewer: MessageDetailViewer, rows: readonly T[]): Promise<T[]> {
  rows = await withForwardedAnswers(viewer.org_id, rows);
  const audience = await agentRunDetailAudience(viewer, rows);
  const titles = await openableDocumentTitles(viewer, rows.filter((row) => audience.has(row.id)).flatMap((row) => documentCitationIds(row.metadata)));
  return rows.map((row) => {
    const withDetails = audience.has(row.id);
    const metadata = projectAgentMessageMetadata(row.metadata, withDetails);
    return { ...row, metadata: withDetails ? withViewerDocumentCitations(metadata, titles) : metadata };
  });
}

/**
 * Emit a new message to the sockets viewing its space. A message without run
 * details goes out as one room broadcast; otherwise each socket receives the
 * projection for its own user, resolved by the same audience rule as reads.
 * An emitter that cannot list sockets receives the projection without details.
 */
function socketUser(rooms: Set<string>, orgId: string): string | undefined {
  const prefix = `org-user:${orgId}:`;
  return [...rooms].find((name) => name.startsWith(prefix))?.slice(prefix.length);
}

type ListedSocket = { rooms: Set<string>; emit(event: string, payload: unknown): unknown };
type RoomEmitter = { emit(event: string, payload: unknown): unknown; except?(room: string): { emit(event: string, payload: unknown): unknown } };
type SpaceEmitter = {
  to(room: string): RoomEmitter;
  in?(room: string): { fetchSockets(): Promise<ListedSocket[]> };
};

/** The same message with the sender's photo as its short address; null when it has no uploaded photo. */
function withAvatarAddress<T extends DetailMessage & Record<string, unknown>>(orgId: string, message: T): T | null {
  const stored = message.user_avatar;
  if (typeof stored !== 'string') return null;
  const address = avatarAddress(orgId, message.user_id, stored);
  return address === stored ? null : { ...message, user_avatar: address };
}

/** One room broadcast: the short photo address to the sockets that asked for it, the stored photo to the others. */
function emitToRoom(io: SpaceEmitter, orgId: string, room: string, event: string, message: DetailMessage & Record<string, unknown>): void {
  const short = withAvatarAddress(orgId, message);
  const stored = io.to(room);
  if (!short || !stored.except) {
    stored.emit(event, message);
    return;
  }
  stored.except(AVATAR_ADDRESS_SOCKETS).emit(event, message);
  io.to(room).except!(AVATAR_STORED_SOCKETS).emit(event, short);
}

/** All message broadcasts reload the live row rather than replaying a retained body. */
export async function emitCurrentMessageToSpaceViewers(
  io: SpaceEmitter | null | undefined, spaceId: string, event: string, payload: unknown,
): Promise<void> {
  if (!io || !payload || typeof payload !== 'object' || !('id' in payload) || typeof payload.id !== 'string') return;
  const [current] = await db.select({ message: messages, user_kind: users.kind }).from(messages)
    .innerJoin(users, eq(users.id, messages.user_id))
    .where(and(
      eq(messages.id, payload.id), eq(messages.space_id, spaceId), eq(messages.is_deleted, false),
    )).limit(1);
  if (!current) return;
  const snapshot = { ...current.message, user_kind: current.user_kind };
  await emitMessageToSpaceViewers(io, {
    orgId: current.message.org_id, spaceId, event, message: { ...payload, ...snapshot }, preloaded: snapshot,
  });
}

export async function emitMessageToSpaceViewers(io: SpaceEmitter, input: {
  orgId: string; spaceId: string; event: string; message: DetailMessage & Record<string, unknown>;
  preloaded?: DetailMessage & Record<string, unknown>;
}): Promise<void> {
  // The sender's kind comes from the stored sender, so a live message says who
  // wrote it (a person, an agent or a channel webhook) the way a read does.
  const liveSnapshot = async () => {
    const [current] = await db.select({ message: messages, user_kind: users.kind }).from(messages)
      .innerJoin(users, eq(users.id, messages.user_id))
      .where(and(
        eq(messages.id, input.message.id), eq(messages.org_id, input.orgId),
        eq(messages.space_id, input.spaceId), eq(messages.is_deleted, false),
      )).limit(1);
    return current ? { ...current.message, user_kind: current.user_kind } : undefined;
  };
  const source = input.preloaded ?? await liveSnapshot();
  if (!source) return;
  if (input.event === 'message:new') sendUnreadSignals(source as unknown as typeof messages.$inferSelect);
  input = { ...input, message: { ...input.message, ...source } };
  // Per-viewer metadata resolution below can itself outlive a delete or edit.
  const unchanged = async () => {
    const current = await liveSnapshot();
    return current && current.content === source.content && JSON.stringify(current.metadata) === JSON.stringify(source.metadata);
  };
  const room = `space:${input.spaceId}`;
  [input.message] = await withForwardedAnswers(input.orgId, [input.message]) as [typeof input.message];
  const full = { ...input.message, metadata: projectAgentMessageMetadata(input.message.metadata, true) };
  if (!hasAgentRunDetails(full.metadata)) {
    emitToRoom(io, input.orgId, room, input.event, full);
    return;
  }
  const redacted = { ...input.message, metadata: projectAgentMessageMetadata(input.message.metadata, false) };
  if (!io.in) {
    emitToRoom(io, input.orgId, room, input.event, redacted);
    return;
  }
  // Access changes (space removal, org removal, role change) bump the realtime
  // generation; if one happened while delivery was resolved, nobody gets details.
  const generation = captureRealtimeAccessGeneration();
  let resolved: { allowed: Map<string, typeof full>; current: ListedSocket[] } | null = null;
  try {
    const sockets = await io.in(room).fetchSockets();
    const userIds = [...new Set(sockets.map((socket) => socketUser(socket.rooms, input.orgId)).filter((id): id is string => Boolean(id)))];
    const members = userIds.length ? await db.select({
      user_id: orgMembers.user_id, role: orgMembers.role,
      withheld: sql<boolean>`EXISTS (SELECT 1 FROM agent_employees WHERE agent_employees.org_id = ${input.orgId}
        AND agent_employees.user_id = ${input.message.user_id} AND ${othersPersonalAgentSql(sql.raw('org_members.user_id'))})`,
    }).from(orgMembers).where(and(
      eq(orgMembers.org_id, input.orgId), inArray(orgMembers.user_id, userIds), eq(orgMembers.is_active, true),
    )) : [];
    // Each viewer with details gets their own copy when it cites documents:
    // only those they can open, by their current title (rule C4).
    const citedDocuments = documentCitationIds(full.metadata);
    const allowed = new Map<string, typeof full>();
    const viewers = members.filter((member) => !member.withheld).map((member) => ({ id: member.user_id, org_id: input.orgId, role: member.role }));
    const audience = await agentRunDetailViewers(viewers, input.message);
    for (const viewer of viewers) {
      if (!audience.has(viewer.id)) continue;
      allowed.set(viewer.id, citedDocuments.length === 0 ? full
        : { ...full, metadata: withViewerDocumentCitations(full.metadata, await openableDocumentTitles(viewer, citedDocuments)) });
    }
    // Deliver to the sockets in the room now, not the ones listed before the
    // queries: a socket that left the room gets nothing, a new one gets the
    // projection without details.
    const current = await io.in(room).fetchSockets();
    resolved = { allowed, current };
  } catch (error) {
    // Resolution failed before any socket was sent to: the space still gets
    // the message, without details, and the caller's later emits still run.
    console.warn('[agent-message-run-details] per-viewer delivery unavailable; sending without details');
    if (await unchanged()) emitToRoom(io, input.orgId, room, input.event, redacted);
    return;
  }
  const { allowed, current } = resolved;
  if (!(await unchanged())) return;
  if (!isRealtimeAccessGenerationCurrent(generation)) {
    emitToRoom(io, input.orgId, room, input.event, redacted);
    return;
  }
  // Every copy below has the same sender, so the photo's address is worked out once.
  const stored = input.message.user_avatar;
  const address = typeof stored === 'string' && current.some((socket) => socket.rooms.has(AVATAR_ADDRESS_SOCKETS))
    ? avatarAddress(input.orgId, input.message.user_id, stored) : stored;
  for (const socket of current) {
    const userId = socketUser(socket.rooms, input.orgId);
    const message = (userId && allowed.get(userId)) || redacted;
    socket.emit(input.event, address !== stored && socket.rooms.has(AVATAR_ADDRESS_SOCKETS) ? { ...message, user_avatar: address } : message);
  }
}
