// What an approval says about itself on every list, card and notification: how
// carefully it must be read before it is approved, whether it runs in a
// connected tool, where it will land, and who proposed it.
//
// These are facts for the screen. They decide no permission: who may approve,
// and what may run without asking, stay with the approve and reject routes
// and lib/agent-approval.ts.
//
// Every route reads them here, from the stored action by its id
// (`approvalReviewFacts`), so the same action says the same thing everywhere,
// whichever columns a route selects and whatever it hides from its reader.
import { and, eq, inArray, or, sql } from 'drizzle-orm';
import { agentActions, agentEmployees, mcpConnections, mcpToolOverrides, orgMembers, projects, tasks, users } from '@deft/db/schema';
import { documents, drives } from '@deft/db/documents';
import { db } from './db.js';
import { agentOwnerLeftSql } from './agent-management.js';
import { postingOnlyColumnSql } from './agent-posting-only.js';
import { authorizeNativeActionTarget, memberSpaces, proposedForAnotherSpace } from './agent-action-visibility.js';
import { loadActionRequesters, requesterActionColumns } from './agent-action-requester.js';
import { ONE_SNAPSHOT } from './agent-action-rule-scope.js';
import { activeGuests, placeKey, placesGuestsRead, type PostingPlace } from './approval-guest-readers.js';
import { parseProjectTaskIdentifier } from './agent-actions.js';
import { TOOL_APPROVAL_TIERS, isDestructiveAction, wasHeldAsDestructive, type ToolAnnotations } from './agent-approval.js';
import { canonicalDeftyEmployeeCondition, DEFTY_EMAIL, isCanonicalDeftyEmployee } from './defty-identity.js';
import { visibleDocumentCondition, visibleDriveCondition } from './document-access-sql.js';
import { documentTextHiddenFrom, noteToWikiParamsWithoutTitle } from './document-draft-params.js';
import { EXTERNAL_DECISION_ACTION } from './external-decisions.js';
import { actionRowVersion, readActionContentAnswers, type ActionContentAnswers } from './action-content.js';
import { canonicalMcpToolName, mcpToolNameForms } from './mcp-tool-identity.js';
import { hasHumanMcpBulkProvenance } from './module-record-bulk-create.js';
import { canSeePerson, peopleViewer, visiblePersonIds } from './people-visibility.js';
import { recordActionFacts, type RecordActionFacts } from './approval-record-facts.js';
import { toPlainText } from './plain-text.js';
import { visibleProjectSql } from './project-visibility.js';
import { normalizeAssigneeLookup, resolveAssigneeWithMatches } from './resolve-assignee.js';
import { readableSpaceSql } from './space-visibility.js';
import { visibleTaskCondition } from './task-visibility.js';
import { guestReadersOfWaiting } from './wiki-guest-readers.js';

/** `card`: decided on the card. `open`: read in full first. `confirm`: read in full, then confirmed. */
export type ApprovalReviewLevel = 'card' | 'open' | 'confirm';
export type ApprovalProposer = 'user' | 'employee' | 'defty' | 'unknown';

/**
 * Where the action posts, sends or creates. `id` is empty and `name` null
 * when the place could not be found, or this reader may not open it. A room
 * has `direct` when it is a conversation between people, not a channel, so it
 * is written without `#`. `starts_with` is how the thread begins, for a reader
 * of its room. `place` is anywhere else something is made: a drive, a document, an app, Knowledge, a repository.
 * `guests`, only while the action waits: a guest of the workspace will read what it posts there. Not said to a guest.
 */
export type ApprovalTarget = (
  | { kind: 'space'; id: string; name: string | null; direct?: true }
  | { kind: 'thread'; id: string; name: string | null; room_name: string | null; direct?: true; starts_with?: string }
  /** `record`: the title of the app record that is changed or archived there. */
  | { kind: 'person' | 'project' | 'place'; id: string; name: string | null; record?: string }
) & { guests?: true };

export type ApprovalReviewFacts = {
  review_level: ApprovalReviewLevel;
  connected_tool: boolean;
  /** This reader is not shown all the action holds: a draft kept for the person who asked, or a comment on a document they cannot open. */
  content_withheld: boolean;
  /** Null when the action posts, sends and creates nothing, or when its content is hidden from this reader. */
  target: ApprovalTarget | null;
  proposer: ApprovalProposer;
  employee_state?: 'paused' | 'stopped' | 'removed' | 'owner_left' | 'posting_only';
  /**
   * Who asked for it, for the line "Only Nadia can read this draft." The one
   * rule of who asked (lib/agent-action-requester.ts), so also for a task Defty
   * found in a chat and for what a connected agent was asked to do. Null when
   * nobody asked the agent, or this reader may not see that person.
   */
  requested_by_name: string | null;
  /** Only when nobody asked for it: an agent made it by itself, and `requested_by_name` is only who reviews it. */
  asked?: false;
  /** On a new, changed or archived record of an app: what its ids are called, and the values it changes. */
  record_facts?: RecordActionFacts['record_facts'];
  /** True when this reader is the person who asked, by the same rule. */
  requested_by_viewer: boolean;
  /**
   * Only on a waiting change to a page of the whole workspace that guests of one room read, or will read: that room,
   * null when this reader may not open it, and whether its guests still read the page once the change is made.
   */
  guest_readers?: { room_name: string | null; reads: boolean };
  /**
   * Only on a decision about something outside Deft: whether this reader may
   * confirm what the agent reported, by the rule of its verify route
   * (routes/work-records.ts).
   */
  viewer_can_verify?: boolean;
};

type Params = Record<string, unknown>;
const record = (value: unknown): Params =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Params : {};
const text = (value: unknown): string | null => typeof value === 'string' && value.trim() ? value.trim() : null;

// ── How carefully it must be read ──

/**
 * A tool of a connection, which acts outside Deft. The tools a connected
 * agent uses inside Deft (`task_create`, `message_post`) are not.
 */
export function isConnectedToolAction(row: { action: string; mcp_connection_id?: string | null }): boolean {
  return Boolean(row.mcp_connection_id) || row.action.startsWith('mcp__');
}

/**
 * What a connection's kept tool list says about the tool: its hints, null when
 * it is listed without any, and undefined when it is not listed.
 */
export function cachedToolAnnotations(toolsCache: unknown, action: string): ToolAnnotations {
  if (!Array.isArray(toolsCache)) return undefined;
  const entries = toolsCache.map(record);
  const tool = entries.find((entry) => entry.name === action)
    ?? entries.find((entry) => entry.originalName === action);
  if (!tool) return undefined;
  return tool.annotations !== null && typeof tool.annotations === 'object' ? tool.annotations as ToolAnnotations : null;
}

/**
 * How carefully a person must read the action before approving it. Worked out
 * from the stored params, never from the ones a reader is shown.
 * `toolAnnotations` is `cachedToolAnnotations` for a connected tool; undefined
 * means nobody can say what the tool does.
 */
export function approvalReviewLevel(
  row: { action: string; params?: unknown; approval_tier: string; mcp_connection_id?: string | null; before_state?: unknown },
  toolAnnotations: ToolAnnotations,
): ApprovalReviewLevel {
  if (isDestructiveAction(row.action, row.params, toolAnnotations)) return 'confirm';
  if (isConnectedToolAction(row)) {
    return toolAnnotations === undefined || wasHeldAsDestructive(row.before_state) ? 'confirm' : 'open';
  }
  // The table itself: getApprovalTier answers `full` for a tool it has no entry for.
  const ownTier = Object.hasOwn(TOOL_APPROVAL_TIERS, row.action) ? TOOL_APPROVAL_TIERS[row.action] : undefined;
  if (row.approval_tier === 'full') return ownTier === 'full' ? 'card' : 'open';
  return ownTier === undefined ? 'confirm' : 'card';
}

// ── Who proposed it ──

/**
 * The sources only Defty writes an action with, when no agent employee is on
 * the row. A source that is not here is never called Defty. Every `source`
 * written in this package has a pinned answer in
 * test/approval-review-facts.test.ts.
 */
export const DEFTY_ACTION_SOURCES: readonly string[] = Object.freeze([
  'native', 'plan', 'mention', 'defty_capture', 'action_compiler', 'document_edit_exception', 'memory_capture',
  'deterministic_guardrail', 'deterministic_create_task_fallback', 'deterministic_status_update_fallback',
  'deterministic_referential_status_update_fallback', 'deterministic_post_message_fallback',
  // Defty's reading of a file attached to a message to it.
  'deterministic_csv_import', 'deterministic_workspace_plan_import',
  // Defty trying a failed step of an approved plan again (agent-plans.ts, its only caller).
  'background',
]);

type EmployeeIdentity = { slug?: string | null; runtime_kind?: string | null; is_byoa?: boolean | null };

/**
 * Who proposed an action that has no agent employee, and that is not a
 * person's own bulk create (`hasHumanMcpBulkProvenance`). Never a person: an
 * action a person sent through their own credential and one an agent sent with
 * it look the same on the row. The card and every signed receipt of an
 * approved, rejected or interrupted action read this one answer.
 */
export function proposerWithoutEmployee(source: string | null): 'defty' | 'unknown' {
  return source !== null && DEFTY_ACTION_SOURCES.includes(source) ? 'defty' : 'unknown';
}

/** A label for a pending proposal, never permission to run the action. */
export function approvalEmployeeStateSql(orgId: string) {
  return sql<ApprovalReviewFacts['employee_state'] | null>`CASE
    WHEN ${agentActions.approval_status} <> 'pending' OR ${agentActions.agent_employee_id} IS NULL THEN NULL
    WHEN ${canonicalDeftyEmployeeCondition()} THEN NULL
    WHEN ${agentEmployees.is_deleted} THEN 'removed'
    WHEN (NOT ${agentEmployees.is_active} OR ${agentEmployees.unhealthy}) AND ${agentOwnerLeftSql(orgId)} THEN 'owner_left'
    WHEN ${agentEmployees.unhealthy} THEN 'stopped'
    WHEN NOT ${agentEmployees.is_active} THEN 'paused'
    WHEN ${postingOnlyColumnSql(sql`${agentEmployees.disabled_tools}`)} THEN 'posting_only'
  END`;
}

/** Who proposed the action, as far as the row proves it. */
export function approvalProposer(row: {
  action: string; source: string | null; agent_employee_id: string | null; params: unknown; employee?: EmployeeIdentity | null;
}): ApprovalProposer {
  if (hasHumanMcpBulkProvenance(row)) return 'user';
  if (row.agent_employee_id) return isCanonicalDeftyEmployee(row.employee) ? 'defty' : 'employee';
  return proposerWithoutEmployee(row.source);
}

/**
 * True when the action's text was written for the person who asked and
 * `viewerId` is someone else. A comment on a document the reader cannot open
 * is withheld too (`approvalReviewFacts`).
 */
export function approvalContentWithheld(row: { action: string; params?: unknown; user_id?: string | null }, viewerId: string): boolean {
  return documentTextHiddenFrom(row, viewerId)
    || (row.user_id !== viewerId && (row.action === 'edit_document' || noteToWikiParamsWithoutTitle(row.action, row.params) !== row.params));
}

// ── Where it will land ──

/** The place an action names, before anything is looked up. `unknown`: it makes something, and does not say where. */
export type ApprovalTargetRef =
  /** `person`: whom the agent meant, true only when the room is a conversation with them. */
  | { kind: 'space'; id: string; person?: string }
  /** Named, not identified: the executor's own lookup finds it. */
  | { kind: 'space_name'; name: string }
  | { kind: 'thread'; message_id: string; space_id: string | null }
  | { kind: 'person'; id: string }
  | { kind: 'project'; id: string }
  /** The project of a task. */
  | { kind: 'task'; identifier: string }
  /** A drive, the drive of a page, or (neither) the drive of the person who asked. */
  | { kind: 'drive'; id: string | null; parent_document_id: string | null }
  | { kind: 'document'; id: string }
  | { kind: 'app'; id: string; name: string | null }
  | { kind: 'place'; id: string; name: string }
  | { kind: 'unknown'; of: ApprovalTarget['kind'] };

type TargetRow = {
  action: string; params: unknown; user_id?: string | null; mcp_connection_id?: string | null;
  result?: unknown; after_state?: unknown; executed_at?: Date | null;
};

/** The room a finished action wrote in, which a name, looked up again today, may no longer mean. */
const wroteIn = (row: TargetRow): string | null =>
  row.executed_at ? text(record(row.after_state).space_id) ?? text(record(row.result).space_id) : null;

const KNOWLEDGE: ApprovalTargetRef = { kind: 'place', id: 'knowledge', name: 'Knowledge' };
const unknown = (of: ApprovalTarget['kind']): ApprovalTargetRef => ({ kind: 'unknown', of });

/**
 * Where the action lands, read from its params the way its executor reads
 * them, so the place on the card is the place that gets the post. Null only
 * for an action that posts, sends and creates nothing in Deft.
 */
export function approvalTargetRef(row: TargetRow): ApprovalTargetRef | null {
  if (isConnectedToolAction(row)) return null;
  const params = record(row.params);
  const result = record(row.result);
  const written = wroteIn(row);
  const space = (id: unknown): ApprovalTargetRef => {
    const found = text(id);
    return found ? { kind: 'space', id: found } : unknown('space');
  };
  const named = (name: unknown): ApprovalTargetRef => {
    const found = text(name);
    return found ? { kind: 'space_name', name: found } : unknown('space');
  };
  switch (row.action) {
    case 'post_message':
      if (written) return space(written);
      // agent-action-visibility.ts and the executor: space_id, then resolved_space_id, then the name.
      return params.space_id ?? params.resolved_space_id ? space(params.space_id ?? params.resolved_space_id) : named(params.space_name);
    case 'message_post':
      return inThread(params.parent_id, written ?? params.space_id) ?? space(written ?? params.space_id);
    case 'send_message': {
      // The executor's order (agent-approval-resolver.ts): the person, then the room, and the thread in `parent_id`.
      // What else the agent named sends it nowhere.
      const target = record(params.target);
      // One that ran by itself keeps the room in `space_id`: the last place to look, when its result was not kept.
      const room = text(written ?? params.resolved_space_id ?? target.space_id ?? (row.executed_at ? params.space_id : null));
      if (!room) return unknown('space');
      const person = text(target.user_id);
      // The chat with a person is looked up when it is sent (approvedMessageChat in writes.ts): one that waits, or was not sent, has none yet.
      const recipient = person ?? text(params.user_id);
      if (recipient && text(params.resolved_space_id) && !written) return { kind: 'person', id: recipient };
      return inThread(params.parent_id, room) ?? { kind: 'space', id: room, ...(person ? { person } : {}) };
    }
    case 'post_thread_reply':
      // Only the message it answers says where a reply goes.
      return inThread(params.parent_message_id, null) ?? unknown('thread');
    case 'document_send': {
      const person = text(params.target_user_id) ?? text(params.user_id);
      if (person) return { kind: 'person', id: person };
      const room = params.resolved_space_id ?? params.space_id;
      // `parent_id` is where it is posted: also the thread it was asked for in, which names no `thread_id`.
      return inThread(params.parent_id ?? params.thread_id, room) ?? space(room);
    }
    case 'add_knowledge':
      return written ? space(written) : named(params.space_name);
    case 'write_canvas':
      return named(params.space_name);
    case 'create_task': {
      const project = text(params.resolved_project_id) ?? text(result.project_id);
      return project ? { kind: 'project', id: project } : taskOf(result.task_id) ?? unknown('project');
    }
    case 'task_create': {
      const project = text(params.project_id) ?? text(result.project_id);
      return project ? { kind: 'project', id: project } : unknown('project');
    }
    case 'comment_on_task':
      return taskOf(params.task_identifier) ?? unknown('project');
    case 'add_task_comment':
      // The older name of a task_update with a comment (mcp-approval-actions.ts).
      return taskOf(params.task_id) ?? unknown('project');
    case 'task_update':
      // A comment is posted; every other change adds nothing.
      return text(record(params.patch).comment) ? taskOf(params.task_id) ?? unknown('project') : null;
    case 'workspace_plan_import': {
      const plan = Array.isArray(params.projects) ? params.projects.map(record) : [];
      const only = plan.length === 1 ? plan[0]! : null;
      if (only && text(only.id) && only.create_project !== true) return { kind: 'project', id: text(only.id)! };
      if (only && text(only.name)) return { kind: 'place', id: text(only.id) ?? 'projects', name: text(only.name)! };
      return plan.length > 1 ? { kind: 'place', id: 'projects', name: `${plan.length} projects` } : unknown('project');
    }
    case 'wiki_create':
      return params.scope === 'space' ? space(params.source_space_id ?? params.space_id) : KNOWLEDGE;
    case 'wiki_write':
    case 'note_to_wiki':
      return KNOWLEDGE;
    case 'create_reminder':
      return row.user_id ? { kind: 'person', id: row.user_id } : unknown('person');
    case 'create_note':
      if (params.visibility === 'space') return space(params.visibility_space_id);
      if (params.visibility === 'org') return { kind: 'place', id: 'shared-notes', name: 'Shared notes' };
      return { kind: 'drive', id: null, parent_document_id: null };
    case 'create_document':
      return { kind: 'drive', id: text(params.drive_id), parent_document_id: text(params.parent_document_id) };
    case 'comment_on_document': {
      const document = text(params.document_id);
      return document ? { kind: 'document', id: document } : unknown('place');
    }
    case 'app_reminder_propose':
    case 'module_record_create':
    case 'module_record_bulk_create': {
      const app = text(params.module_id);
      return app ? { kind: 'app', id: app, name: text(params.module_name) } : unknown('place');
    }
    case 'create_github_issue': {
      const repository = text(params.repo) ?? text(params.repository);
      return repository ? { kind: 'place', id: repository, name: repository } : unknown('place');
    }
    case 'create_plan':
      return { kind: 'place', id: 'plan', name: 'A plan in this conversation' };
    case 'manage_agent_employee':
    case 'manage_mcp_connection':
    case 'manage_triggers':
      return params.action === 'create' || params.action === 'add'
        ? { kind: 'place', id: 'settings', name: 'Workspace settings' }
        : null;
    default:
      return null;
  }
}

function inThread(message: unknown, room: unknown): ApprovalTargetRef | null {
  const id = text(message);
  return id ? { kind: 'thread', message_id: id, space_id: text(room) } : null;
}

function taskOf(identifier: unknown): ApprovalTargetRef | null {
  const found = text(identifier);
  return found ? { kind: 'task', identifier: found } : null;
}

// ── Reading them ──

type Viewer = { id: string; org_id: string; role?: string };

const rowsOf = <T>(result: unknown): T[] =>
  ((result as { rows?: T[] }).rows ?? (Array.isArray(result) ? result as T[] : []));
const unique = (ids: Iterable<string | null | undefined>): string[] => [...new Set([...ids].filter((id): id is string => Boolean(id)))];
const idList = (ids: readonly string[]) => sql.join(ids.map((id) => sql`${id}`), sql`, `);

/**
 * The facts of each of these actions, for this reader. Read from the stored
 * action, so a caller that selects fewer columns or has already hidden some
 * gets the same answer. The caller decides which actions the reader may see;
 * an action outside the reader's workspace is absent.
 *
 * A list that has just asked whether the reader reads the content hands its
 * `answers` on, and the rule is not asked again. An action it did not ask
 * about, or that changed since, then names no target.
 */
export async function approvalReviewFacts(
  viewer: Viewer, actionIds: readonly string[], answers?: ActionContentAnswers,
): Promise<Map<string, ApprovalReviewFacts>> {
  const ids = unique(actionIds);
  if (ids.length === 0) return new Map();
  const named = and(inArray(agentActions.id, ids), eq(agentActions.org_id, viewer.org_id))!;
  const read = async (reader: Pick<typeof db, 'select'>) => reader.select({
    ...requesterActionColumns,
    action: agentActions.action,
    result: agentActions.result,
    before_state: agentActions.before_state,
    after_state: agentActions.after_state,
    executed_at: agentActions.executed_at,
    approval_status: agentActions.approval_status,
    approval_tier: agentActions.approval_tier,
    approved_by_user_id: agentActions.approved_by_user_id,
    mcp_connection_id: agentActions.mcp_connection_id,
    employee: { slug: agentEmployees.slug, runtime_kind: agentEmployees.runtime_kind, is_byoa: agentEmployees.is_byoa },
    employee_user_id: agentEmployees.user_id,
    employee_state: approvalEmployeeStateSql(viewer.org_id),
    row_version: actionRowVersion(),
  })
    .from(agentActions)
    .leftJoin(agentEmployees, and(eq(agentEmployees.id, agentActions.agent_employee_id), eq(agentEmployees.org_id, agentActions.org_id)))
    .where(named);
  const [stored, known] = answers ? [await read(db), answers] : await db.transaction(
    async (tx) => [await read(tx), await readActionContentAnswers(tx, viewer, ids)] as const, ONE_SNAPSHOT);
  const rows = stored.map((row) => {
    const answer = known.get(row.id);
    return { ...row, content_visible: answer?.version === row.row_version && answer.visible };
  });

  // Facts can also be requested directly, outside a reviewer-filtered list.
  // Check only the pending cards that would disclose employee diagnostics.
  const stateIds = rows.filter(row => row.employee_state && approvalProposer(row) === 'employee').map(row => row.id);
  const reviewers = stateIds.length
    ? await (await import('./agent-approval-resolver.js')).viewerReviewAuthority(viewer, stateIds)
    : null;
  const annotations = await connectedToolAnnotations(viewer.org_id, rows);
  const commentedOn = (row: { action: string; params: unknown }) =>
    row.action === 'comment_on_document' ? text(record(row.params).document_id) : null;
  const openDocuments = await documentsFor(viewer, unique(rows.map(commentedOn)));
  const targets = await approvalTargets(viewer, rows.filter((row) => row.content_visible !== false), openDocuments);
  const guestReaders = await guestReadersOfWaiting(viewer.org_id, rows.filter((row) => row.approval_status === 'pending' && row.content_visible !== false));
  const guestRooms = await roomsFor(viewer, [...guestReaders.values()].map((entry) => entry.space_id));
  const guestsOf = (id: string) => {
    const entry = guestReaders.get(id);
    return entry ? { guest_readers: { room_name: guestRooms.get(entry.space_id)?.name ?? null, reads: entry.reads } } : {};
  };
  const askedBy = await loadActionRequesters(rows);
  const asker = (row: { id: string; user_id: string; employee_user_id: string | null }) => {
    const id = askedBy.get(row.id)?.id ?? row.user_id;
    return id === row.employee_user_id ? null : id;
  };
  const recordFacts = await recordFactsFor(viewer, rows.filter((row) => row.content_visible !== false));
  const askers = await peopleFor(viewer, unique(rows.map(asker)));
  return new Map(rows.map((row) => [row.id, {
    review_level: approvalReviewLevel(row, annotations(row)),
    connected_tool: isConnectedToolAction(row),
    content_withheld: approvalContentWithheld(row, viewer.id)
      || (row.action === 'comment_on_document' && !openDocuments.has(commentedOn(row) ?? '')),
    target: recordFacts.get(row.id)?.target ?? targets.get(row.id) ?? null,
    ...(recordFacts.has(row.id) ? { record_facts: recordFacts.get(row.id)!.record_facts } : {}),
    ...guestsOf(row.id),
    proposer: approvalProposer(row),
    ...(row.employee_state && reviewers?.get(row.id)?.viewer_can_reject ? { employee_state: row.employee_state } : {}),
    requested_by_name: askers.get(asker(row) ?? '') ?? null,
    // An employee's own row: only a request that the server recorded says that somebody asked.
    ...(row.agent_employee_id && row.user_id === row.employee_user_id && !askedBy.get(row.id)?.asker ? { asked: false as const } : {}),
    requested_by_viewer: asker(row) === viewer.id,
    ...(row.action === EXTERNAL_DECISION_ACTION ? {
      viewer_can_verify: viewer.role === 'owner' || viewer.role === 'admin' || row.approved_by_user_id === viewer.id,
    } : {}),
  }]));
}

/** Each row with its facts, for a route about to answer. */
export async function withApprovalReviewFacts<T extends { id: string }>(
  viewer: Viewer, rows: readonly T[], answers?: ActionContentAnswers,
): Promise<Array<T & Partial<ApprovalReviewFacts>>> {
  const facts = await approvalReviewFacts(viewer, rows.map((row) => row.id), answers);
  return rows.map((row) => ({ ...row, ...facts.get(row.id) }));
}

/**
 * Each connection's kept tool list, read once for the whole list of actions.
 * A switched-off tool is on that list, but no agent has it: it reads as one that is not listed.
 */
async function connectedToolAnnotations(
  orgId: string, rows: ReadonlyArray<{ action: string; mcp_connection_id: string | null }>,
): Promise<(row: { action: string; mcp_connection_id: string | null }) => ToolAnnotations> {
  const ids = unique(rows.map((row) => row.mcp_connection_id));
  const caches = ids.length === 0 ? [] : await db
    .select({ id: mcpConnections.id, tools_cache: mcpConnections.tools_cache })
    .from(mcpConnections)
    .where(and(inArray(mcpConnections.id, ids), eq(mcpConnections.org_id, orgId)));
  const switchedOff = ids.length === 0 ? [] : await db
    .select({ id: mcpToolOverrides.mcp_connection_id, tool_name: mcpToolOverrides.tool_name })
    .from(mcpToolOverrides)
    .where(and(
      inArray(mcpToolOverrides.mcp_connection_id, ids), eq(mcpToolOverrides.org_id, orgId), eq(mcpToolOverrides.is_disabled, true),
    ));
  const off = new Set(switchedOff.map((row) => `${row.id} ${canonicalMcpToolName(row.tool_name)}`));
  const byId = new Map(caches.map((connection) => [connection.id, connection.tools_cache]));
  return (row) => row.mcp_connection_id && !mcpToolNameForms(row.action).some((name) => off.has(`${row.mcp_connection_id} ${name}`))
    ? cachedToolAnnotations(byId.get(row.mcp_connection_id), row.action) : undefined;
}

type LoadedRow = TargetRow & { id: string; user_id: string; employee_user_id: string | null; approval_status: string; before_state?: unknown };

async function approvalTargets(
  viewer: Viewer, rows: readonly LoadedRow[], documentTitles: ReadonlyMap<string, string>,
): Promise<Map<string, ApprovalTarget>> {
  const refs = new Map<string, { row: LoadedRow; ref: ApprovalTargetRef }>();
  const roomsOf = onceEach(memberSpaces);
  for (const row of rows) {
    let ref = approvalTargetRef(row);
    if (!ref) continue;
    // A name is looked up while the action waits. Afterwards it may mean another room.
    if (ref.kind === 'space_name') ref = row.approval_status === 'pending' ? await namedRoom(viewer.org_id, row, roomsOf) : unknown('space');
    refs.set(row.id, { row, ref });
  }
  if (refs.size === 0) return new Map();
  const all = [...refs.values()].map(({ ref }) => ref);
  const of = <K extends ApprovalTargetRef['kind']>(kind: K) =>
    all.filter((ref): ref is Extract<ApprovalTargetRef, { kind: K }> => ref.kind === kind);

  const threads = await threadPlaces(viewer.org_id, of('thread').map((ref) => ref.message_id));
  const rooms = await roomsFor(viewer, [
    ...of('space').map((ref) => ref.id),
    ...of('thread').flatMap((ref) => [ref.space_id, threads.get(ref.message_id)?.space_id ?? null]),
  ]);
  const withOnly = await conversationsWithOnly(viewer.org_id, of('space').flatMap((ref) => ref.person ? [ref.id] : []));
  const taskProjects = await projectsOfTasks(viewer, of('task').map((ref) => ref.identifier));
  const projectNames = await projectsFor(viewer, [...of('project').map((ref) => ref.id), ...[...taskProjects.values()].map((task) => task.project_id)]);
  const driveRefs = [...refs.values()].flatMap(({ row, ref }) => ref.kind === 'drive' ? [{ ...ref, asker: row.user_id }] : []);
  const driveNames = await drivesFor(viewer, driveRefs);
  const appNames = await appsFor(viewer.org_id, of('app').map((ref) => ref.id));
  const people = await peopleFor(viewer, [
    ...of('person').map((ref) => ref.id), ...of('space').flatMap((ref) => ref.person ? [ref.person] : []), ...driveRefs.map((ref) => ref.asker),
  ]);
  const waitingComments = await waitingCommentTitles(viewer, [...refs.values()].flatMap(({ row, ref }) =>
    ref.kind === 'document' && row.approval_status === 'pending' ? [row.id] : []));
  // What this reader cannot open or see is told by neither its name nor its id.
  const told = (id: string, name: string | null | undefined) => name ? { id, name } : { id: '', name: null };

  const answer = ({ row, ref }: { row: LoadedRow; ref: ApprovalTargetRef }): ApprovalTarget => {
    switch (ref.kind) {
      case 'space': {
        // A message to a person is told by the person, also when the conversation is not this reader's to open.
        if (ref.person && withOnly(ref.id, row) === ref.person) return { kind: 'person', ...told(ref.person, people.get(ref.person)) };
        const room = rooms.get(ref.id);
        const person = room?.person(row) ?? null;
        if (person) return { kind: 'person', ...person };
        return { kind: 'space', id: room ? ref.id : '', name: room?.name ?? null, ...(room?.direct ? { direct: true as const } : {}) };
      }
      case 'thread': {
        // send_message and document_send post in their own room, under the thread they name.
        const place = threads.get(ref.message_id);
        const room = rooms.get(ref.space_id ?? place?.space_id ?? '');
        const name = room ? room.person(row)?.name ?? room.name : null;
        // The message may be in another room than the one that gets the post.
        const open = place && rooms.has(place.space_id) ? place : null;
        return {
          kind: 'thread', id: open?.root_id ?? '', name, room_name: name,
          ...(room?.direct ? { direct: true as const } : {}), ...(open?.starts_with ? { starts_with: open.starts_with } : {}),
        };
      }
      case 'person':
        return { kind: 'person', ...told(ref.id, people.get(ref.id)) };
      case 'project':
        return { kind: 'project', ...told(ref.id, projectNames.get(ref.id)) };
      case 'task': {
        const project = taskProjects.get(ref.identifier)?.project_id ?? '';
        return { kind: 'project', ...told(project, projectNames.get(project)) };
      }
      case 'drive': {
        const own = !ref.id && !ref.parent_document_id;
        if (!own) return { kind: 'place', ...driveNames(ref) };
        const asker = people.get(row.user_id);
        return { kind: 'place', id: 'my-drive', name: row.user_id === viewer.id ? 'My drive' : asker ? `${asker}’s drive` : null };
      }
      case 'document':
        // While the comment waits, only to someone who may review it; afterwards to everyone who can open the document.
        return { kind: 'place', ...told(ref.id, row.approval_status === 'pending' ? waitingComments.get(row.id) : documentTitles.get(ref.id)) };
      case 'app':
        return { kind: 'place', id: ref.id, name: appNames.get(ref.id) ?? ref.name };
      case 'place':
        return { kind: 'place', id: ref.id, name: ref.name };
      case 'unknown':
        return ref.of === 'thread' ? { kind: 'thread', id: '', name: null, room_name: null } : { kind: ref.of, id: '', name: null };
      case 'space_name':
        return { kind: 'space', id: '', name: null };
    }
  };
  // Where what it posts will be read, while it can still be stopped.
  const posts = async ({ row, ref }: { row: LoadedRow; ref: ApprovalTargetRef }, guests: ReadonlyMap<string, string>): Promise<PostingPlace[]> => {
    if (ref.kind === 'thread') {
      const room = ref.space_id ?? threads.get(ref.message_id)?.space_id;
      return room ? [{ kind: 'space', id: room }] : [];
    }
    if (ref.kind === 'task') {
      const task = taskProjects.get(ref.identifier);
      // The task is given to somebody else before its comment is posted.
      const patch = row.action === 'task_update' ? record(record(row.params).patch) : {};
      const given = 'assignee_id' in patch ? { assignee: await guestNamed(viewer.org_id, row, text(patch.assignee_id), guests) } : {};
      return task ? [{ kind: 'task', id: task.id, ...given }] : [];
    }
    if (row.action === PLAN_IMPORT) return planProjects(row).flatMap((project) => project.create_project !== true && text(project.id) ? [{ kind: 'project', id: text(project.id)! }] : []);
    return ref.kind === 'space' || ref.kind === 'document' || ref.kind === 'project' ? [{ kind: ref.kind, id: ref.id }] : [];
  };
  const targets = new Map([...refs].map(([id, entry]) => [id, answer(entry)]));
  // Nothing is said about a place this reader is not told, and a person is named already.
  const waiting = [...refs].filter(([id, { row }]) => row.approval_status === 'pending' && targets.get(id)!.name && targets.get(id)!.kind !== 'person');
  const guests = waiting.length > 0 ? await activeGuests(viewer.org_id) : new Map<string, string>();
  // To a guest nothing is said of guests.
  if (guests.size === 0 || guests.has(viewer.id)) return targets;
  const placed: Array<{ id: string; row: LoadedRow; places: PostingPlace[] }> = [];
  // eslint-disable-next-line no-await-in-loop -- few of them name a guest
  for (const [id, entry] of waiting) placed.push({ id, row: entry.row, places: await posts(entry, guests) });
  const read = await placesGuestsRead(viewer.org_id, placed.flatMap(({ places }) => places));
  for (const { id, row, places } of placed) {
    // eslint-disable-next-line no-await-in-loop -- as above
    if (places.some((place) => read.has(placeKey(place))) || await makesTaskForGuest(viewer.org_id, row, guests)) targets.set(id, { ...targets.get(id)!, guests: true });
  }
  return targets;
}

const PLAN_IMPORT = 'workspace_plan_import';
const recordsIn = (value: unknown) => Array.isArray(value) ? value.map(record) : [];
const planProjects = (row: LoadedRow) => recordsIn(record(row.params).projects);

/** A guest reads each task that names them, in whatever project: one they get, or asked for. */
async function makesTaskForGuest(orgId: string, row: LoadedRow, guests: ReadonlyMap<string, string>): Promise<boolean> {
  if (!['create_task', 'task_create', PLAN_IMPORT].includes(row.action)) return false;
  if (guests.has(row.user_id)) return true;
  const params = record(row.params);
  const named = (task: Record<string, unknown>) => text(task.assignee_id) ?? text(task.assignee_name);
  // As its executor reads them: a create_task names its own assignee by name only.
  const given = row.action === PLAN_IMPORT ? planProjects(row).flatMap((project) => recordsIn(project.tasks)).map(named)
    : [row.action === 'create_task' ? text(params.assignee_name) : named(params), ...recordsIn(params.subtasks).map(named)];
  for (const person of unique(given)) {
    // eslint-disable-next-line no-await-in-loop
    if (await guestNamed(orgId, row, person, guests)) return true;
  }
  return false;
}

/** The guest this id, name or address means, found as the executor finds them; null for anybody else. */
async function guestNamed(orgId: string, row: LoadedRow, person: string | null, guests: ReadonlyMap<string, string>): Promise<string | null> {
  if (!person || guests.has(person)) return person;
  // Whom a name means takes a look at everyone, so only a name that fits a guest is asked for.
  const sought = normalizeAssigneeLookup(person);
  if (!person.includes('@') && ![...guests.values()].some((name) => normalizeAssigneeLookup(name).includes(sought))) return null;
  const found = await resolveAssigneeWithMatches(person, orgId, {
    visibleTo: row.action === 'create_task' ? row.user_id : row.employee_user_id ?? row.user_id, matchEmail: row.action === 'task_update', lookup: true,
  });
  return found.ok && guests.has(found.value.id) ? found.value.id : null;
}

/** The document of each comment that still waits, by its action: what the comment's own preview tells this reader. */
async function waitingCommentTitles(viewer: Viewer, actionIds: readonly string[]): Promise<Map<string, string>> {
  if (actionIds.length === 0) return new Map();
  const { pendingCommentPreview } = await import('./document-comments.js');
  const previews = await Promise.all(actionIds.map((id) => pendingCommentPreview(viewer.id, viewer.org_id, id)));
  return new Map(previews.flatMap((preview, index) => preview ? [[actionIds[index]!, preview.document.title] as const] : []));
}

/** The same read once for the same arguments. */
function onceEach<A extends unknown[], T>(read: (...args: A) => Promise<T>): (...args: A) => Promise<T> {
  const answers = new Map<string, Promise<T>>();
  return (...args) => {
    const key = JSON.stringify(args);
    const known = answers.get(key) ?? read(...args);
    answers.set(key, known);
    return known;
  };
}

/** The room a name means to the executor: the one lookup it uses, for the person it acts for. */
async function namedRoom(orgId: string, row: LoadedRow, roomsOf: typeof memberSpaces): Promise<ApprovalTargetRef> {
  const found = await authorizeNativeActionTarget(row.action, record(row.params), orgId, row.user_id, roomsOf);
  const id = 'params' in found ? text(found.params.resolved_space_id) : null;
  return id && !proposedForAnotherSpace(row.before_state, id) ? { kind: 'space', id } : unknown('space');
}

/** How a message begins, in its plain words: whole when it is short, else cut after a word. */
export function firstWords(content: string | null, limit = 60): string | null {
  // A mention is stored as `<@id|Name>`, which reads as a tag to the plain-text reader.
  const words = toPlainText(content?.replace(/(?:<|&lt;)[@#][^|&<>\s]{1,80}\|([^<>\n]{1,200}?)(?:>|&gt;)/g, '@$1'));
  if (words.length <= limit) return words || null;
  const cut = words.lastIndexOf(' ', limit);
  return `${words.slice(0, cut > limit / 2 ? cut : limit).trimEnd()}…`;
}

/** Each message's room, and the first message of the thread it is in (lib/thread-root.ts, for many), with how it begins while it is there. */
async function threadPlaces(orgId: string, messageIds: readonly string[]): Promise<Map<string, { root_id: string; space_id: string; starts_with: string | null }>> {
  const ids = unique(messageIds);
  if (ids.length === 0) return new Map();
  const found = rowsOf<{ start_id: string; id: string; space_id: string; content: string | null }>(await db.execute(sql`
    WITH RECURSIVE up AS (
      SELECT id AS start_id, id, parent_id, space_id, 0 AS depth FROM messages
      WHERE id IN (${idList(ids)}) AND org_id = ${orgId} AND is_deleted = false
      UNION ALL
      SELECT up.start_id, m.id, m.parent_id, m.space_id, up.depth + 1 FROM up JOIN messages m ON m.id = up.parent_id
      WHERE m.org_id = ${orgId} AND m.space_id = up.space_id AND up.depth < 50
    )
    SELECT DISTINCT ON (up.start_id) up.start_id, up.id, up.space_id, CASE WHEN root.is_deleted THEN NULL ELSE root.content END AS content
    FROM up JOIN messages root ON root.id = up.id ORDER BY up.start_id, up.depth DESC`));
  return new Map(found.map((place) => [place.start_id, { root_id: place.id, space_id: place.space_id, starts_with: firstWords(place.content) }]));
}

type NamedRoom = { name: string | null; direct: boolean; person: (row: LoadedRow) => { id: string; name: string | null } | null };
const CONVERSATION_TYPES: ReadonlySet<string> = new Set(['dm', 'group_dm', 'agent_conversation']);

/**
 * The rooms this reader can read now. A conversation between people is named
 * after the people in it, and one person left beside the agent that posts is
 * that person.
 */
async function roomsFor(viewer: Viewer, spaceIds: ReadonlyArray<string | null>): Promise<Map<string, NamedRoom>> {
  const ids = unique(spaceIds);
  if (ids.length === 0) return new Map();
  // Aliased: readableSpaceSql reads `spaces` itself, so an unaliased id would compare with its own.
  const found = rowsOf<{ id: string; name: string; type: string }>(await db.execute(sql`
    SELECT room.id, room.name, room.type FROM spaces room
    WHERE room.id IN (${idList(ids)}) AND room.org_id = ${viewer.org_id}
      AND ${readableSpaceSql(viewer.id, sql.raw('room.id'), sql.raw('room.org_id'))}`));
  const conversations = found.filter((room) => CONVERSATION_TYPES.has(room.type)).map((room) => room.id);
  const members = conversations.length === 0 ? [] : rowsOf<{ space_id: string; id: string; name: string | null; email: string | null }>(
    await db.execute(sql`SELECT sm.space_id, u.id, u.name, u.email FROM space_members sm JOIN users u ON u.id = sm.user_id
      WHERE sm.space_id IN (${idList(conversations)}) ORDER BY u.name, u.id`));
  return new Map(found.map((room): [string, NamedRoom] => {
    if (!CONVERSATION_TYPES.has(room.type)) return [room.id, { name: room.name, direct: false, person: () => null }];
    const inRoom = members.filter((member) => member.space_id === room.id);
    const others = (row: LoadedRow) => inRoom.filter((member) =>
      member.id !== row.employee_user_id && member.email !== DEFTY_EMAIL);
    const everyone = inRoom.filter((member) => member.email !== DEFTY_EMAIL);
    return [room.id, {
      name: everyone.map((member) => member.name?.trim()).filter(Boolean).join(', ') || null,
      direct: true,
      person: (row: LoadedRow) => {
        const left = others(row);
        return left.length === 1 ? { id: left[0]!.id, name: left[0]!.name?.trim() || null } : null;
      },
    }];
  }));
}

/** The one person an agent's conversation is with, whoever reads this: null for a channel and for a group. */
async function conversationsWithOnly(orgId: string, spaceIds: readonly string[]): Promise<(spaceId: string, row: LoadedRow) => string | null> {
  const ids = unique(spaceIds);
  const members = ids.length === 0 ? [] : rowsOf<{ space_id: string; user_id: string }>(await db.execute(sql`
    SELECT sm.space_id, sm.user_id FROM space_members sm JOIN spaces room ON room.id = sm.space_id
    WHERE sm.space_id IN (${idList(ids)}) AND room.org_id = ${orgId} AND room.type IN ('dm', 'agent_conversation')`));
  return (spaceId, row) => {
    const others = members.filter((member) => member.space_id === spaceId && member.user_id !== row.employee_user_id);
    return others.length === 1 ? others[0]!.user_id : null;
  };
}

async function projectsFor(viewer: Viewer, projectIds: readonly string[]): Promise<Map<string, string>> {
  const ids = unique(projectIds);
  if (ids.length === 0) return new Map();
  const found = await db.select({ id: projects.id, name: projects.name }).from(projects)
    .where(and(inArray(projects.id, ids), eq(projects.org_id, viewer.org_id), eq(projects.is_deleted, false), visibleProjectSql(viewer.id)));
  return new Map(found.map((project) => [project.id, project.name]));
}

/** The project of each task this reader can open, by the task's id or its name (`WEB-12`). */
async function projectsOfTasks(viewer: Viewer, identifiers: readonly string[]): Promise<Map<string, { id: string; project_id: string }>> {
  const wanted = unique(identifiers);
  if (wanted.length === 0) return new Map();
  const parsed = wanted.map((identifier) => ({ identifier, named: parseProjectTaskIdentifier(identifier) }));
  const found = await db.select({ id: tasks.id, number: tasks.number, project_id: projects.id, prefix: projects.prefix })
    .from(tasks)
    .innerJoin(projects, and(eq(projects.id, tasks.project_id), eq(projects.org_id, tasks.org_id)))
    .where(and(eq(tasks.org_id, viewer.org_id), eq(tasks.is_deleted, false), eq(projects.is_deleted, false), visibleTaskCondition(viewer.id), or(...parsed.map(({ identifier, named }) => named
      ? and(eq(projects.prefix, named.prefix), eq(tasks.number, named.number))
      : eq(tasks.id, identifier)))));
  return new Map(parsed.flatMap(({ identifier, named }) => {
    const task = found.find((row) => named ? row.prefix === named.prefix && row.number === named.number : row.id === identifier);
    return task ? [[identifier, { id: task.id, project_id: task.project_id }] as const] : [];
  }));
}

/** Drives by their own id, or by a page in them, where this reader can open the drive. */
async function drivesFor(viewer: Viewer, refs: ReadonlyArray<{ id: string | null; parent_document_id: string | null }>) {
  const parents = unique(refs.filter((ref) => !ref.id).map((ref) => ref.parent_document_id));
  const pages = parents.length === 0 ? [] : await db.select({ id: documents.id, drive_id: documents.drive_id }).from(documents)
    .where(and(inArray(documents.id, parents), eq(documents.org_id, viewer.org_id), visibleDocumentCondition(viewer.id, viewer.org_id)));
  const driveOf = new Map(pages.map((page) => [page.id, page.drive_id]));
  const ids = unique([...refs.map((ref) => ref.id), ...driveOf.values()]);
  const found = ids.length === 0 ? [] : await db
    .select({ id: drives.id, name: drives.name, kind: drives.kind, owner_user_id: drives.owner_user_id }).from(drives)
    .where(and(inArray(drives.id, ids), eq(drives.org_id, viewer.org_id), visibleDriveCondition(viewer.id, viewer.org_id)));
  const names = new Map(found.map((drive) => [drive.id, drive.owner_user_id === viewer.id ? 'My drive' : drive.name]));
  return (ref: { id: string | null; parent_document_id: string | null }): { id: string; name: string | null } => {
    const id = ref.id ?? (ref.parent_document_id ? driveOf.get(ref.parent_document_id) : undefined) ?? '';
    const name = names.get(id);
    return name ? { id, name } : { id: '', name: null };
  };
}

async function documentsFor(viewer: Viewer, documentIds: readonly string[]): Promise<Map<string, string>> {
  const ids = unique(documentIds);
  if (ids.length === 0) return new Map();
  const found = await db.select({ id: documents.id, title: documents.title }).from(documents)
    .where(and(inArray(documents.id, ids), eq(documents.org_id, viewer.org_id), visibleDocumentCondition(viewer.id, viewer.org_id)));
  return new Map(found.map((document) => [document.id, document.title.trim() || 'Untitled']));
}

/** An app's name, from the version in use. */
async function appsFor(orgId: string, moduleIds: readonly string[]): Promise<Map<string, string>> {
  const ids = unique(moduleIds);
  if (ids.length === 0) return new Map();
  const found = rowsOf<{ module_id: string; name: string | null }>(await db.execute(sql`
    SELECT mi.module_id, mv.manifest->>'name' AS name FROM module_installations mi
    JOIN module_versions mv ON mv.installation_id = mi.id AND mv.org_id = mi.org_id AND mv.is_active = true
    WHERE mi.org_id = ${orgId} AND mi.is_deleted = false AND mi.module_id IN (${idList(ids)})`));
  return new Map(found.flatMap((app) => app.name ? [[app.module_id, app.name] as const] : []));
}

/** The facts of changes to app records. The reader's role is read here: it decides whether they may read an app. */
async function recordFactsFor(viewer: Viewer, rows: ReadonlyArray<Parameters<typeof recordActionFacts>[1][number]>): Promise<Map<string, RecordActionFacts>> {
  if (!rows.some((row) => row.action.startsWith('module_record_'))) return new Map();
  const [member] = await db.select({ role: orgMembers.role }).from(orgMembers)
    .where(and(eq(orgMembers.org_id, viewer.org_id), eq(orgMembers.user_id, viewer.id), eq(orgMembers.is_active, true))).limit(1);
  return recordActionFacts({ id: viewer.id, org_id: viewer.org_id, role: member?.role ?? null }, rows, (ids) => peopleFor(viewer, ids));
}

/** People this reader may see in the workspace. */
async function peopleFor(viewer: Viewer, userIds: readonly string[]): Promise<Map<string, string>> {
  const ids = unique(userIds);
  if (ids.length === 0) return new Map();
  const visible = await visiblePersonIds(await peopleViewer(viewer.org_id, viewer.id));
  const found = await db.select({ id: users.id, name: users.name }).from(users)
    .where(and(inArray(users.id, ids), sql`EXISTS (SELECT 1 FROM org_members om
      WHERE om.user_id = ${users.id} AND om.org_id = ${viewer.org_id})`));
  return new Map(found.flatMap((person) => canSeePerson(visible, person.id) && person.name?.trim() ? [[person.id, person.name.trim()] as const] : []));
}
