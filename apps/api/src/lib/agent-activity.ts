import { and, desc, eq, inArray, sql, type SQL } from 'drizzle-orm';
import {
  agentActions,
  agentChannelEvents,
  agentCooperativeLog,
  agentEmployees,
  agentMcpCallAudit,
  agentSessionTurns,
} from '@deft/db/schema';
import { db } from './db.js';
import { summarizeAgentChannelLifecycle } from './agent-channel-lifecycle.js';
import { channelEventTextAudienceSql } from './agent-channel.js';
import { currentEmployeeMessageAuthoritySql, currentEmployeeSpaceAuthoritySql, currentUserSpaceAuthoritySql } from './agent-channel-authority.js';
import { loadActionRequesterIds } from './agent-action-requester.js';
import { isCanonicalDeftyEmployee } from './defty-identity.js';
import { projectIdsOpenToNewTasks, readableDocumentTitles, readableTaskNames } from './item-names.js';
import { toPlainText } from './plain-text.js';
import { readableSpaceSql } from './space-membership.js';
import { taskAliasColumns, visibleTaskSql } from './task-visibility.js';
import { withContentVisible } from './action-content.js';
import { REDACTED_ACTION_ERROR, visibleModuleActionSql } from './module-action-visibility.js';
import { visibleCaptureActionSql } from './agent-action-visibility.js';

export type AgentActivityItem = {
  id: string;
  kind: 'delivery' | 'action' | 'tool_call' | 'session' | 'record';
  label: string;
  status: 'queued' | 'running' | 'approval_pending' | 'completed' | 'failed' | 'cancelled';
  /** The task or document an action was on, by name, when this reader can open it now. */
  subject?: string;
  detail: string | null;
  occurred_at: Date;
  target_url: string | null;
  error: string | null;
  /** A server-generated, room-free code (an enum value), kept when the text is withheld. */
  error_code?: string | null;
  /** True when free text existed but was withheld from this reader (W2-FIX-006). */
  details_hidden?: true;
  timing?: ReturnType<typeof summarizeAgentChannelLifecycle>;
};

const hiddenFlag = (withheld: boolean): { details_hidden?: true } => (withheld ? { details_hidden: true } : {});

/**
 * Who may read a session turn's content (input messages, tool calls, reply,
 * error) besides owners/admins: for a Defty turn, its requester (the author
 * of the triggering message, the one link to the request that the server
 * itself records) for as long as the requester can still read the space the
 * request was made in; for an employee turn, the employee source rule (current
 * employee access to the source and the reader's access to it). A turn whose
 * requester or source cannot be established matches nobody.
 */
export function sessionTurnContentAudienceSql(params: { orgId: string; employeeId: string; readerId: string; defty: boolean }): SQL {
  const org = sql`${params.orgId}`;
  const reader = sql`${params.readerId}`;
  const trigger = sql`${agentSessionTurns.triggering_message_id}`;
  const turnSpace = sql`${agentSessionTurns.space_id}`;
  return params.defty
    ? sql`${agentSessionTurns.triggering_message_id} IS NOT NULL AND (
        EXISTS (SELECT 1 FROM messages turn_request
          WHERE turn_request.id = ${trigger} AND turn_request.org_id = ${org}
            AND turn_request.user_id = ${reader} AND turn_request.is_deleted = false
            AND (${turnSpace} IS NULL OR turn_request.space_id = ${turnSpace})
            AND ${readableSpaceSql(params.readerId, sql`turn_request.space_id`, org)}))`
    : sql`CASE
        WHEN ${agentSessionTurns.triggering_message_id} IS NOT NULL THEN
          ${currentEmployeeMessageAuthoritySql(org, sql`${params.employeeId}`, trigger)}
          AND EXISTS (SELECT 1 FROM messages turn_source
            WHERE turn_source.id = ${trigger} AND turn_source.org_id = ${org} AND turn_source.is_deleted = false
              AND ${currentUserSpaceAuthoritySql(org, reader, sql`turn_source.space_id`)})
        WHEN ${agentSessionTurns.space_id} IS NOT NULL THEN
          ${currentEmployeeSpaceAuthoritySql(org, sql`${params.employeeId}`, turnSpace)}
          AND ${currentUserSpaceAuthoritySql(org, reader, turnSpace)}
        ELSE false END`;
}

/**
 * W2-FIX-005 (release 162, D-003 for turns): whether `readerId` with `role`
 * reads a session turn's content. Every reader but an owner/admin: the
 * audience above. An owner/admin also reads a Defty turn whose room (and the
 * triggering message's room) they can read now; a Defty turn with no room
 * fails closed, like a Defty action that names no room. An employee turn
 * follows the employee source rule for them too, and one with no source
 * fails closed (W2-FIX-006): its text may come from anywhere.
 */
export function sessionTurnContentVisibleSql(params: { orgId: string; employeeId: string; readerId: string; defty: boolean; role?: string }): SQL {
  const audience = sessionTurnContentAudienceSql(params);
  if (params.role !== 'owner' && params.role !== 'admin') return audience;
  const org = sql`${params.orgId}`;
  if (!params.defty) return audience;
  return sql`((${audience}) OR (${agentSessionTurns.space_id} IS NOT NULL
    AND ${readableSpaceSql(params.readerId, sql`${agentSessionTurns.space_id}`, org)}
    AND (${agentSessionTurns.triggering_message_id} IS NULL OR EXISTS (SELECT 1 FROM messages turn_trigger
      WHERE turn_trigger.id = ${agentSessionTurns.triggering_message_id} AND turn_trigger.org_id = ${org}
        AND ${readableSpaceSql(params.readerId, sql`turn_trigger.space_id`, org)}))))`;
}

function actionStatus(row: typeof agentActions.$inferSelect): AgentActivityItem['status'] {
  if (row.error || row.approval_status === 'rejected' || row.approval_status === 'expired') return 'failed';
  if (row.executed_at) return 'completed';
  if (row.approval_status === 'pending') return 'approval_pending';
  return 'running';
}

const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};

/**
 * The task or document each action was on, by name: what it made or changed, else what it asks to change. A task that
 * was not made has only the title it was asked for with: it is read by the person who asked, and by those who may add
 * tasks to the project it names now, unless the task was to be restricted.
 */
async function actionSubjects(
  reader: { id: string; org_id: string }, actions: ReadonlyArray<typeof agentActions.$inferSelect>,
): Promise<Map<string, string>> {
  const on = actions.map((action) => {
    const sources = [record(action.result), record(record(action.result).result), record(action.params)];
    const first = (...keys: string[]) => sources.flatMap((source) => keys.map((key) => source[key]))
      .find((value): value is string => typeof value === 'string' && value.length > 0) ?? null;
    if (action.action === 'create_task' || action.action === 'task_create') {
      const task = first('task_id', 'id');
      const params = record(action.params);
      const restricted = [params, record(params.metadata)].some((source) => source.visibility === 'restricted');
      // The project a task goes to is the resolved one, where there is one.
      const named = [params.resolved_project_id, params.project_id].find((id): id is string => typeof id === 'string' && id.trim().length > 0);
      return { id: action.id, task, document: null, asked: task ? null : toPlainText(first('title')), project: restricted ? null : named?.trim() ?? null };
    }
    return { id: action.id, task: first('task_id', 'resolved_task_id'), document: first('document_id'), asked: null, project: null };
  });
  const wanted = new Set(on.filter((item) => item.asked).map((item) => item.id));
  const [taskNames, documentTitles, projects, requesters] = await Promise.all([
    readableTaskNames(reader, on.map((item) => item.task)), readableDocumentTitles(reader, on.map((item) => item.document)),
    projectIdsOpenToNewTasks(reader, on.map((item) => item.asked ? item.project : null)),
    loadActionRequesterIds(actions.filter((action) => wanted.has(action.id)))]);
  return new Map(on.flatMap(({ id, task, document, asked, project }) => {
    const mayKnow = requesters.get(id) === reader.id || (project !== null && projects.has(project));
    const name = taskNames.get(task ?? '') ?? documentTitles.get(document ?? '') ?? (mayKnow ? asked : null);
    return name ? [[id, name] as const] : [];
  }));
}

export type ActivityReader = { orgId: string; employeeId: string; viewer: { id: string; role?: string } };

/**
 * Ids of the channel events whose text the reader may receive: the event's
 * source audience (`channelEventTextAudienceSql`), for every reader, owners
 * and admins included (W2-FIX-006). An event with no source room or task
 * fails closed: its text is agent-written and may come from anywhere.
 */
export async function readableEventTextIds(params: ActivityReader, eventIds: string[]): Promise<Set<string>> {
  if (eventIds.length === 0) return new Set();
  const rows = await db.select({ id: agentChannelEvents.id }).from(agentChannelEvents).where(and(
    inArray(agentChannelEvents.id, eventIds),
    eq(agentChannelEvents.org_id, params.orgId),
    eq(agentChannelEvents.agent_employee_id, params.employeeId),
    channelEventTextAudienceSql(agentChannelEvents.id, sql`${params.viewer.id}`),
  ));
  return new Set(rows.map((row) => row.id));
}

/** The references a cooperative record's metadata may carry, by kind. */
const RECORD_REFERENCE_KEYS = {
  event: ['channel_event_id', 'bound_channel_event_id'],
  task: ['task_id'],
  room: ['space_id'],
  message: ['message_id', 'source_message_id'],
  turn: ['session_turn_id'],
} as const;
type ReferenceKind = keyof typeof RECORD_REFERENCE_KEYS;
const KNOWN_REFERENCE_KEYS = new Set<string>(Object.values(RECORD_REFERENCE_KEYS).flat());

type RecordReferences = Record<ReferenceKind, string[]> & { unknown: boolean };

function recordReferences(record: { session_turn_id: string | null; metadata: unknown }): RecordReferences {
  const refs: RecordReferences = { event: [], task: [], room: [], message: [], turn: [], unknown: false };
  if (record.session_turn_id) refs.turn.push(record.session_turn_id);
  const metadata = record.metadata;
  if (metadata && typeof metadata === 'object' && !Array.isArray(metadata)) {
    for (const [key, value] of Object.entries(metadata as Record<string, unknown>)) {
      if (!key.endsWith('_id')) continue;
      // A reference this rule does not know fails closed.
      if (!KNOWN_REFERENCE_KEYS.has(key)) {
        if (value != null && value !== '') refs.unknown = true;
        continue;
      }
      if (typeof value !== 'string' || value.length === 0) continue;
      for (const [kind, keys] of Object.entries(RECORD_REFERENCE_KEYS) as Array<[ReferenceKind, readonly string[]]>) {
        if (keys.includes(key)) refs[kind].push(value);
      }
    }
  }
  return refs;
}

type Resolution = { exists: Set<string>; readable: Set<string> };

/**
 * Cooperative records whose text the reader may receive (W2-FIX-006). A
 * record is agent-written free text, so it needs a source: it names at least
 * one turn, channel event, task, room or message of this workspace (and of
 * this employee, for turns and events) that exists; every one that exists is
 * readable to the reader (turn: `sessionTurnContentVisibleSql`; event:
 * `readableEventTextIds`; task: `visibleTaskSql`; room and message room:
 * `readableSpaceSql`); and it names no reference of an unknown kind. A
 * reference that resolves to nothing (for example a runtime request key
 * stored as `session_turn_id`) adds nothing. Who may open record text at all
 * is the caller's rule (the activity feed: owners/admins; the task read:
 * readers of the task).
 */
export async function readableRecordIds(
  params: ActivityReader,
  records: Array<{ id: string; session_turn_id: string | null; metadata: unknown }>,
): Promise<Set<string>> {
  if (records.length === 0) return new Set();
  const refs = new Map(records.map((record) => [record.id, recordReferences(record)]));
  const all = (kind: ReferenceKind) => [...new Set([...refs.values()].flatMap((ref) => ref[kind]))];
  const org = params.orgId;
  const reader = params.viewer.id;
  const idsOf = (rows: Array<{ id: string }>) => new Set(rows.map((row) => row.id));
  const list = (ids: string[]) => sql.join(ids.map((id) => sql`${id}`), sql`, `);
  const resolve = async (ids: string[], query: (ids: SQL) => SQL): Promise<Resolution> => {
    if (ids.length === 0) return { exists: new Set(), readable: new Set() };
    const rows = (await db.execute(query(list(ids)))).rows as Array<{ id: string; readable: boolean }>;
    return { exists: idsOf(rows), readable: idsOf(rows.filter((row) => row.readable === true)) };
  };

  const turnIds = all('turn');
  let turns: Resolution = { exists: new Set(), readable: new Set() };
  if (turnIds.length > 0) {
    const [employee] = await db
      .select({ slug: agentEmployees.slug, runtime_kind: agentEmployees.runtime_kind, is_byoa: agentEmployees.is_byoa })
      .from(agentEmployees)
      .where(and(eq(agentEmployees.id, params.employeeId), eq(agentEmployees.org_id, org)))
      .limit(1);
    const ofEmployee = and(inArray(agentSessionTurns.id, turnIds), eq(agentSessionTurns.org_id, org), eq(agentSessionTurns.employee_id, params.employeeId));
    const existing = await db.select({ id: agentSessionTurns.id }).from(agentSessionTurns).where(ofEmployee);
    const readable = !employee || existing.length === 0 ? [] : await db.select({ id: agentSessionTurns.id }).from(agentSessionTurns).where(and(
      ofEmployee,
      sessionTurnContentVisibleSql({ orgId: org, employeeId: params.employeeId, readerId: reader, defty: isCanonicalDeftyEmployee(employee), role: params.viewer.role }),
    ));
    turns = { exists: idsOf(existing), readable: idsOf(readable) };
  }
  const eventIds = all('event');
  const events: Resolution = {
    exists: eventIds.length === 0 ? new Set() : idsOf(await db.select({ id: agentChannelEvents.id }).from(agentChannelEvents).where(and(
      inArray(agentChannelEvents.id, eventIds), eq(agentChannelEvents.org_id, org), eq(agentChannelEvents.agent_employee_id, params.employeeId)))),
    readable: await readableEventTextIds(params, eventIds),
  };
  const tasksRead = await resolve(all('task'), (ids) => sql`SELECT record_task.id,
      ${visibleTaskSql(reader, taskAliasColumns('record_task'))} AS readable
    FROM tasks record_task WHERE record_task.org_id = ${org} AND record_task.id IN (${ids})`);
  const roomsRead = await resolve(all('room'), (ids) => sql`SELECT record_room.id,
      ${readableSpaceSql(reader, sql.raw('record_room.id'), sql.raw('record_room.org_id'))} AS readable
    FROM spaces record_room WHERE record_room.org_id = ${org} AND record_room.id IN (${ids})`);
  const messagesRead = await resolve(all('message'), (ids) => sql`SELECT record_message.id,
      ${readableSpaceSql(reader, sql.raw('record_message.space_id'), sql.raw('record_message.org_id'))} AS readable
    FROM messages record_message WHERE record_message.org_id = ${org} AND record_message.id IN (${ids})`);

  const checks: Array<[ReferenceKind, Resolution]> = [
    ['turn', turns], ['event', events], ['task', tasksRead], ['room', roomsRead], ['message', messagesRead],
  ];
  return new Set(records.filter((record) => {
    const ref = refs.get(record.id)!;
    if (ref.unknown) return false;
    let sources = 0;
    for (const [kind, known] of checks) {
      for (const id of ref[kind]) {
        if (!known.exists.has(id)) continue;
        sources += 1;
        if (!known.readable.has(id)) return false;
      }
    }
    return sources > 0;
  }).map((record) => record.id));
}

/**
 * Every org member who may open the feed sees every entry's kind, label,
 * status and time. Free text a run produced (event outcome details and
 * errors, tool-call and session errors, cooperative summaries) and the link
 * to the source go only to owners/admins and to readers of that entry's
 * source: the action audience for action rows (module-action-visibility.ts,
 * which also scopes which action rows are listed), the channel event's source
 * under the employee source rule, and the session turn's content audience.
 * Owners/admins also read the text of tool calls and of entries with no
 * source; never the text of an entry from a room, task or turn they cannot
 * read (W2-FIX-006): cooperative records follow every turn and event they name.
 */
export async function loadAgentActivity(params: { orgId: string; employeeId: string; viewer: { id: string; role?: string }; limit?: number }) {
  const perSource = Math.min(Math.max(params.limit ?? 50, 1), 100);
  const [events, actions, calls, sessions, records] = await Promise.all([
    db.select().from(agentChannelEvents).where(and(
      eq(agentChannelEvents.org_id, params.orgId),
      eq(agentChannelEvents.agent_employee_id, params.employeeId),
    )).orderBy(desc(agentChannelEvents.created_at)).limit(perSource),
    db.select().from(agentActions).where(and(
      eq(agentActions.org_id, params.orgId),
      eq(agentActions.agent_employee_id, params.employeeId),
      visibleCaptureActionSql({ id: params.viewer.id, org_id: params.orgId }),
      visibleModuleActionSql(params.viewer.role, { userId: params.viewer.id, orgId: params.orgId }),
    )).orderBy(desc(agentActions.created_at)).limit(perSource)
      .then((rows) => withContentVisible({ ...params.viewer, org_id: params.orgId }, rows)),
    db.select().from(agentMcpCallAudit).where(and(
      eq(agentMcpCallAudit.org_id, params.orgId),
      eq(agentMcpCallAudit.employee_id, params.employeeId),
    )).orderBy(desc(agentMcpCallAudit.created_at)).limit(perSource),
    db.select().from(agentSessionTurns).where(and(
      eq(agentSessionTurns.org_id, params.orgId),
      eq(agentSessionTurns.employee_id, params.employeeId),
    )).orderBy(desc(agentSessionTurns.created_at)).limit(perSource),
    db.select().from(agentCooperativeLog).where(and(
      eq(agentCooperativeLog.org_id, params.orgId),
      eq(agentCooperativeLog.employee_id, params.employeeId),
    )).orderBy(desc(agentCooperativeLog.created_at)).limit(perSource),
  ]);

  // An action's own content rule first, then the task or document itself.
  const subjects = await actionSubjects({ id: params.viewer.id, org_id: params.orgId }, actions.filter((action) => action.content_visible !== false));

  const canSeeAll = params.viewer.role === 'owner' || params.viewer.role === 'admin';
  let textTurns = new Set<string>();
  // Channel event text (W2-FIX-006): the event's source audience for every
  // reader; an owner/admin also reads the text of an event with no source
  // (no room, no task). Never, for anyone, the text of an event from a room
  // or task they cannot read.
  const eventIds = events.map((event) => event.id);
  const textEvents = await readableEventTextIds(params, eventIds);
  // Session turn text: one rule for every reader, owners/admins included (W2-FIX-005).
  if (sessions.length > 0) {
    const [employee] = await db
      .select({ slug: agentEmployees.slug, runtime_kind: agentEmployees.runtime_kind, is_byoa: agentEmployees.is_byoa })
      .from(agentEmployees)
      .where(and(eq(agentEmployees.id, params.employeeId), eq(agentEmployees.org_id, params.orgId)))
      .limit(1);
    const turnRows = !employee ? [] : await db.select({ id: agentSessionTurns.id }).from(agentSessionTurns).where(and(
      inArray(agentSessionTurns.id, sessions.map((session) => session.id)),
      eq(agentSessionTurns.org_id, params.orgId),
      eq(agentSessionTurns.employee_id, params.employeeId),
      sessionTurnContentVisibleSql({
        orgId: params.orgId,
        employeeId: params.employeeId,
        readerId: params.viewer.id,
        defty: isCanonicalDeftyEmployee(employee),
        role: params.viewer.role,
      }),
    ));
    textTurns = new Set(turnRows.map((row) => row.id));
  }

  // Cooperative record text (W2-FIX-006): owners/admins only, as before, and
  // only when every turn and channel event the record names has text they
  // may read; a record that names none keeps its text for them.
  const textRecords = canSeeAll ? await readableRecordIds(params, records) : new Set<string>();

  const items: AgentActivityItem[] = [
    ...events.map((event): AgentActivityItem => {
      const withText = textEvents.has(event.id);
      const lifecycle = summarizeAgentChannelLifecycle(event);
      const status = lifecycle.phase === 'queued' || lifecycle.phase === 'approval_pending'
        ? lifecycle.phase
        : lifecycle.phase === 'cancelled'
          ? 'cancelled'
          : lifecycle.phase === 'failed'
          ? 'failed'
          : lifecycle.phase === 'completed'
            ? 'completed'
            : 'running';
      const query = event.space_id
        ? `?space=${encodeURIComponent(event.space_id)}${event.thread_id ? `&thread=${encodeURIComponent(event.thread_id)}` : ''}`
        : '';
      return {
        id: `delivery:${event.id}`,
        kind: 'delivery',
        label: event.kind,
        status,
        detail: [
          event.source_kind ? `From ${event.source_kind}` : null,
          event.work_outcome && event.work_outcome !== 'completed'
            ? `Outcome: ${event.work_outcome.replaceAll('_', ' ')}`
            : null,
          withText ? event.outcome_detail ?? null : null,
        ].filter(Boolean).join(' · ') || null,
        occurred_at: event.updated_at,
        target_url: withText && event.space_id ? `/chat${query}` : null,
        error: withText ? event.error : null,
        error_code: event.work_outcome ?? null,
        ...hiddenFlag(!withText && Boolean(event.outcome_detail || event.error)),
        timing: lifecycle,
      };
    }),
    ...actions.map((action): AgentActivityItem => ({
      id: `action:${action.id}`,
      kind: 'action',
      label: action.action.replaceAll('_', ' '),
      ...(subjects.has(action.id) ? { subject: subjects.get(action.id)! } : {}),
      status: actionStatus(action),
      detail: action.source ? `Source: ${action.source}` : null,
      occurred_at: action.executed_at ?? action.updated_at,
      target_url: action.conversation_id
        ? `/chat?space=${encodeURIComponent(action.conversation_id)}${action.message_id ? `&message=${encodeURIComponent(action.message_id)}` : ''}`
        : null,
      // D-003: the error text follows the action content rule.
      error: action.content_visible === false && action.error ? REDACTED_ACTION_ERROR : action.error,
      ...hiddenFlag(action.content_visible === false && Boolean(action.error)),
    })),
    ...calls.map((call): AgentActivityItem => ({
      id: `tool:${call.id}`,
      kind: 'tool_call',
      label: call.tool_name,
      status: call.success ? 'completed' : 'failed',
      detail: 'MCP tool call',
      occurred_at: call.created_at,
      target_url: null,
      // W2-FIX-006: a tool-call error names no source and can echo its arguments: nobody.
      error: null,
      ...hiddenFlag(Boolean(call.error)),
    })),
    ...sessions.map((session): AgentActivityItem => {
      const withText = textTurns.has(session.id);
      return {
        id: `session:${session.id}`,
        kind: 'session',
        label: session.trigger_kind,
        status: session.result === 'success' ? 'completed' : 'failed',
        detail: `${session.model_name ?? 'Agent runtime'} - ${session.latency_ms}ms`,
        occurred_at: session.created_at,
        target_url: withText && session.space_id ? `/chat?space=${encodeURIComponent(session.space_id)}` : null,
        error: withText ? session.error : null,
        error_code: session.result === 'success' ? null : session.result,
        ...hiddenFlag(!withText && Boolean(session.error)),
      };
    }),
    ...records.map((record): AgentActivityItem => ({
      id: `record:${record.id}`,
      kind: 'record',
      label: record.kind.replaceAll('_', ' '),
      status: record.kind === 'action_attempt' ? 'running' : 'completed',
      detail: textRecords.has(record.id) ? record.summary : null,
      occurred_at: record.created_at,
      target_url: null,
      error: null,
      ...hiddenFlag(!textRecords.has(record.id) && Boolean(record.summary)),
    })),
  ];

  return items
    .sort((a, b) => b.occurred_at.getTime() - a.occurred_at.getTime())
    .slice(0, perSource);
}
