// Defty answers to an audience (FIX158).
//
// Defty reads with the access of the person who asked, but its answer is
// posted in the conversation, where everyone who can read that conversation
// reads it. So in a conversation others can read, Defty uses only records
// every reader can see.
//
// - In an open public room the audience is the people in the workspace,
//   including guests only when they belong to the room. Other agents do
//   not limit the answer, even if they have joined or have no owner.
//   Private and archived rooms count their active agent members and their
//   project limits. Defty's own user never counts. Each tool still checks
//   the caller's own access.
// - A conversation is shared when it has a reader other than the asker. A
//   1:1 DM with Defty is not shared, and nothing changes there. A
//   conversation id that is no conversation of the workspace is shared with
//   nobody known, so every record is held back (fail closed).
// - In a shared conversation Defty's read tools run with two checks: the
//   asker's own access, as before, and "every reader can see this" under the
//   same visibility rules (tasks, rooms and messages, documents, wiki pages,
//   and an agent reader's own project scope). Only the tools in
//   SHARED_CONVERSATION_TOOLS run there; every other tool is refused, so a
//   tool nobody checked fails closed. The refusal goes back to the model as
//   a tool error (sharedConversationToolUnavailable) and the turn goes on;
//   Defty posts SHARED_CONVERSATION_REFUSAL only when nothing was read (169).
// - Documents (the drives branch; notes and canvases are documents there):
//   a document is shown only when every reader can open it, by the one
//   document access check (document-access-sql.ts). The document tools hold
//   their results to these same readers (document-audience.ts
//   holdDocumentToolResponse), which also tells the asker privately what was
//   left out. edit_document runs in a shared conversation only on a document
//   every reader can open (agent-document-write-tools.ts runDocumentEditCall).
// - When a check held something back, Defty's reply ends with LEFT_OUT_LINE.
// - The readers are worked out once per turn. Someone who joins after the
//   answer can read it, the same as a person's message quoting a record.
import { and, eq, sql, type SQL, type SQLWrapper } from 'drizzle-orm';
import { agentEmployees, tasks, projects, teams, wikiPages } from '@deft/db/schema';
import { db } from './db.js';
import { agentOwnerSql } from './agent-owner-rule.js';
import { DEFTY_EMAIL, isCanonicalDeftyEmployee } from './defty-identity.js';
import { guestTeamSql } from './guest-names.js';
import { taskAliasColumns, visibleTaskSql, type TaskVisibilityColumns } from './task-visibility.js';
import { documentViewersQuery, visibleDocumentIdSql } from './document-access-sql.js';
import { readsProjectUpdatesSql, visibleProjectSql, type ProjectVisibilityColumns } from './project-visibility.js';
import { visibleWikiPageCondition, wikiPageNotRoutedSql } from './wiki-visibility.js';
import { andSpreadsheetsHiddenSql } from './sheets-enabled.js';
import { fullWorkspaceViewSql, sharedSpacePeopleSql } from './people-visibility-sql.js';

export const SHARED_CONVERSATION_READ_UNAVAILABLE = 'SHARED_CONVERSATION_READ_UNAVAILABLE';
/**
 * What a refused tool returns in a shared conversation (#642). The runner
 * posts it as Defty's whole reply when the turn read nothing (169).
 */
export const SHARED_CONVERSATION_REFUSAL = 'Other people can read this conversation, and this lookup could show things not all of them can see. Ask me in a direct message.';
/**
 * What edit_document returns in a shared conversation on a document not
 * every reader can open (M9 carry-forward 5): its own words, with the same
 * code, SHARED_CONVERSATION_READ_UNAVAILABLE. Like a refused read's (#642),
 * the runner posts it as Defty's whole reply.
 */
export const SHARED_CONVERSATION_EDIT_REFUSAL = 'Other people can read this conversation, and not all of them can open this document. Ask me in a direct message to edit it.';
/**
 * What the model is told when a tool is refused in a shared conversation
 * (169). The refusal is a tool error, not the end of the turn: the model can
 * still answer with the tools every reader's answer may use, `usable`. The
 * refused tool did not run, so nothing of it reaches the model. Its words
 * differ from SHARED_CONVERSATION_REFUSAL, the reply posted when nothing was
 * read at all.
 */
export function sharedConversationToolUnavailable(toolName: string, usable: readonly string[]): string {
  return `${toolName} isn't available in this conversation: other people can read it, and this tool could show things not all of them can see. `
    + `Nothing was read. Tools you can use here: ${usable.length ? usable.join(', ') : 'none'}. `
    + 'Answer with those. If they cannot answer the question, say so and that the person can ask in a direct message.';
}

/** The lookups that answer about a project's tasks. */
export const PROJECT_LOOKUPS: ReadonlySet<string> = new Set([
  'search_tasks', 'list_my_tasks', 'get_task_detail', 'get_task_dependencies', 'get_project_progress', 'list_projects',
]);

export function sharedProjectRefusal(): string {
  return 'I can only use what everyone here can see. For more, ask me in a direct message.';
}

/** The line Defty's reply ends with when a check held something back. */
export const LEFT_OUT_LINE = 'Some items were left out because not everyone here can see them.';

/**
 * The document read tools (document-audience.ts): each result is held by the
 * documents rule, shown only when every reader can open the document (and a
 * drive named only when every reader can see it). The old note and canvas
 * tools read documents too. list_drive is one of them: it is held the same
 * way (#629 merge, recorded in the merge report).
 */
export const DOCUMENT_HELD_READS: ReadonlySet<string> = new Set([
  'search_documents', 'read_document', 'list_drive', 'search_notes', 'read_note', 'read_canvas',
]);

/**
 * The read tools that run in a shared conversation, each held to the
 * readers: task reads (one gate, agent-context.ts taskReadConditions),
 * projects, messages, documents (and the note and canvas tools, which read
 * documents), wiki. Plus two of Defty's housekeeping writes, whose results
 * carry only what the model gave them. Every other tool is refused there.
 */
export const AUDIENCE_HELD_READS: ReadonlySet<string> = new Set([
  'search_tasks', 'list_my_tasks', 'get_task_detail', 'get_task_dependencies', 'get_project_progress', 'list_projects',
  'search_messages', ...DOCUMENT_HELD_READS, 'wiki_search', 'wiki_read',
]);
// wiki_suggest_update is not one of them: it names the page it looked up by slug.
// Defty's document writes don't run through executeToolCall: create_document
// is a proposal with a one-click card from chat (the runner's pending-action
// path, like create_task), and edit_document is decided by the runner
// (runDocumentEditCall), which refuses it here unless every reader can open
// the document. So neither is listed.
const SHARED_CONVERSATION_WRITES = ['remember', 'create_plan'] as const;
export const SHARED_CONVERSATION_TOOLS: ReadonlySet<string> = new Set([...AUDIENCE_HELD_READS, ...SHARED_CONVERSATION_WRITES]);

export type DeftyAudience = Readonly<{
  orgId: string;
  conversationId: string;
  askerId: string;
  /** True when someone other than the asker can read the conversation. */
  shared: boolean;
  /** The readers whose access limits the answer, sorted. */
  readerIds: readonly string[];
  /** Readers whose view is narrower than an owner's, admin's or member's: guests and agents. */
  narrowReaderIds: readonly string[];
  /** For each agent reader limited to some projects, those projects. */
  agentProjectScopes: ReadonlyArray<readonly string[]>;
}>;

type Executor = Pick<typeof db, 'execute'>;

const textArray = (values: readonly string[]) => sql`${sql.param([...values])}::text[]`;
const READER = sql.raw('audience_reader.user_id');
const PROJECT_TABLE_COLUMNS: ProjectVisibilityColumns = { id: projects.id, orgId: projects.org_id, leadId: projects.lead_id };

type ReaderRow = {
  user_id: string | null; kind: string | null; email: string | null; role: string | null;
  project_scopes: unknown; active_employee: boolean | null;
};
/** What is read about each `reader.user_id` of a place `conv`, and the joins it needs. */
const READER_FIELDS = sql.raw(`reader.user_id, reader_user.kind, reader_user.email, reader_member.role,
      (SELECT coalesce(json_agg(reader_employee.project_ids), '[]'::json) FROM agent_employees reader_employee
        WHERE reader_employee.user_id = reader.user_id AND reader_employee.org_id = conv.org_id
          AND reader_employee.is_active = true AND reader_employee.is_deleted = false) AS project_scopes,
      EXISTS (SELECT 1 FROM agent_employees reader_employee
        WHERE reader_employee.user_id = reader.user_id AND reader_employee.org_id = conv.org_id
          AND reader_employee.is_active = true AND reader_employee.is_deleted = false) AS active_employee`);
const READER_JOINS = sql.raw(`LEFT JOIN users reader_user ON reader_user.id = reader.user_id
    LEFT JOIN org_members reader_member ON reader_member.org_id = conv.org_id
      AND reader_member.user_id = reader.user_id AND reader_member.is_active = true`);

// On an unrestricted task, several active employees can share one user.
// Count that user unless every owner is a person already counted here.
const COUNTS_ON_OPEN_TASK = sql`(reader_user.kind IS DISTINCT FROM 'agent' OR (
  SELECT bool_and(owner_user.id IS NOT NULL)
  FROM agent_employees connected
  LEFT JOIN users owner_user ON owner_user.id = ${agentOwnerSql({
      orgId: sql`connected.org_id`, ownerId: sql`connected.created_by`, overrides: sql`connected.heartbeat_overrides`,
    })}
    AND owner_user.kind = 'human' AND NOT owner_user.is_agent AND owner_user.email <> ${DEFTY_EMAIL}
  WHERE connected.org_id = conv.org_id AND connected.user_id = reader.user_id
    AND connected.is_active AND NOT connected.is_deleted
) IS NOT TRUE)`;

/** The statement deftyConversationAudience (one conversation) and deftyConversationAudiences (several) run. Exported for its test. */
export function conversationReadersQuery(orgId: string, conversationId: string | readonly string[]): SQL {
  return sql`SELECT conv.id AS space_id, ${READER_FIELDS}
    FROM spaces conv
    LEFT JOIN LATERAL (
      SELECT conv_member.user_id FROM space_members conv_member WHERE conv_member.space_id = conv.id
      UNION
      SELECT workspace_member.user_id FROM org_members workspace_member
        WHERE conv.type = 'public' AND conv.is_archived = false
          AND workspace_member.org_id = conv.org_id AND workspace_member.is_active = true
          AND workspace_member.role <> 'guest'
    ) reader ON true
    ${READER_JOINS}
    WHERE conv.id = ${typeof conversationId === 'string' ? conversationId : sql`ANY(${textArray(conversationId)})`} AND conv.org_id = ${orgId}
      -- An agent can be both a room member and a workspace member.
      AND (conv.type IS DISTINCT FROM 'public' OR conv.is_archived IS NOT FALSE OR reader_user.kind IS DISTINCT FROM 'agent')`;
}

/** Who reads Defty's answer in `conversationId` (a conversation of `orgId`) asked by `askerId`. */
export async function deftyConversationAudience(
  orgId: string, conversationId: string, askerId: string, executor: Executor = db,
): Promise<DeftyAudience> {
  const rows = (await executor.execute(conversationReadersQuery(orgId, conversationId))).rows as unknown as ReaderRow[];
  return audienceFromReaders(orgId, conversationId, askerId, rows);
}

/** Whether somebody reads the conversation `now` who did not read it `before`, or who sees less of the workspace than then. */
export function audienceIsWider(before: DeftyAudience, now: DeftyAudience): boolean {
  const added = (was: readonly string[], is: readonly string[]) => {
    const known = new Set(was);
    return is.some((id) => !known.has(id));
  };
  // An agent that was given one project more still sees all that was read within its choice of then.
  const newScope = now.agentProjectScopes.some((scope) => !before.agentProjectScopes.some((was) => was.every((id) => scope.includes(id))));
  return added(before.readerIds, now.readerIds) || added(before.narrowReaderIds, now.narrowReaderIds) || newScope;
}

/** deftyConversationAudience for each of `conversationIds`, in their order, with one query. */
export async function deftyConversationAudiences(
  orgId: string, conversationIds: readonly string[], askerId: string, executor: Executor = db,
): Promise<DeftyAudience[]> {
  const rows = (await executor.execute(conversationReadersQuery(orgId, conversationIds))).rows as unknown as Array<ReaderRow & { space_id: string }>;
  const readers = new Map<string, ReaderRow[]>(conversationIds.map((id) => [id, []]));
  for (const row of rows) readers.get(row.space_id)?.push(row);
  return conversationIds.map((id) => audienceFromReaders(orgId, id, askerId, readers.get(id)!));
}

/** The conversation id of an audience that is not one room's. It is no room's id, so no single room passes as "this one". */
export const NOT_ONE_ROOM = '*';

/** Comment replies are visible to everyone with view access, including through
 * a drive, folder or chat share. Reuse the document access check for each reader. */
export async function documentCommentAudience(orgId: string, documentId: string, askerId: string, executor: Executor = db): Promise<DeftyAudience> {
  const rows = (await executor.execute(sql`SELECT ${READER_FIELDS}
    FROM documents conv
    CROSS JOIN (
      SELECT DISTINCT candidates.user_id FROM (${documentViewersQuery(orgId, [documentId])}) candidates
      WHERE candidates.user_id IS NOT NULL
    ) reader
    ${READER_JOINS}
    WHERE conv.id = ${documentId} AND conv.org_id = ${orgId} AND NOT conv.is_deleted`)).rows as unknown as ReaderRow[];
  return audienceFromReaders(orgId, NOT_ONE_ROOM, askerId, rows);
}

/** Who reads an answer given on the task `taskId`: everyone who can see the task (task-visibility.ts). */
export async function taskAudience(orgId: string, taskId: string, askerId: string, executor: Executor = db): Promise<DeftyAudience> {
  const rows = (await executor.execute(sql`SELECT ${READER_FIELDS}
    FROM tasks conv
    JOIN LATERAL (
      SELECT task_member.user_id FROM org_members task_member WHERE task_member.org_id = conv.org_id AND task_member.is_active = true
      UNION
      SELECT task_employee.user_id FROM agent_employees task_employee WHERE task_employee.org_id = conv.org_id
        AND task_employee.is_active = true AND task_employee.is_deleted = false
    ) reader ON true
    ${READER_JOINS}
    WHERE conv.id = ${taskId} AND conv.org_id = ${orgId} AND conv.is_deleted = false
      AND (conv.metadata->>'visibility' = 'restricted' OR ${COUNTS_ON_OPEN_TASK})
      AND ${visibleTaskSql(sql.raw('reader.user_id'), taskAliasColumns('conv'), orgId)}
      -- An employee limited to other projects does not see the task.
      AND NOT EXISTS (SELECT 1 FROM agent_employees other_projects WHERE other_projects.user_id = reader.user_id AND other_projects.org_id = conv.org_id
        AND other_projects.is_active = true AND other_projects.is_deleted = false
        AND cardinality(other_projects.project_ids) > 0 AND NOT conv.project_id = ANY(other_projects.project_ids))`)).rows as unknown as ReaderRow[];
  return audienceFromReaders(orgId, NOT_ONE_ROOM, askerId, rows);
}

function audienceFromReaders(orgId: string, conversationId: string, askerId: string, rows: readonly ReaderRow[]): DeftyAudience {
  if (rows.length === 0) {
    // Nothing of this workspace: shared with nobody known, so nothing is shown.
    return { orgId, conversationId, askerId, shared: true, readerIds: [], narrowReaderIds: [], agentProjectScopes: [] };
  }
  // A person reads while an active member of the workspace. An agent reads
  // through its employee: it is a reader while the employee is active.
  const readers = rows.filter((row) => row.user_id && row.email !== DEFTY_EMAIL && row.kind !== 'system'
    && (row.kind === 'agent' ? row.active_employee === true : Boolean(row.role)));
  const readerIds = [...new Set(readers.map((row) => row.user_id!))].sort();
  const narrowReaderIds = [...new Set(readers
    .filter((row) => row.kind !== 'human' || !['owner', 'admin', 'member'].includes(row.role ?? ''))
    .map((row) => row.user_id!))].sort();
  const agentProjectScopes: string[][] = [];
  for (const row of readers) {
    const scopes = Array.isArray(row.project_scopes) ? row.project_scopes : [];
    for (const scope of scopes) {
      // Only a non-empty project list limits an employee (employee-project-access.ts).
      const ids = Array.isArray(scope) ? scope.filter((id): id is string => typeof id === 'string' && id.length > 0) : [];
      if (ids.length > 0) agentProjectScopes.push([...new Set(ids)].sort());
    }
  }
  return {
    orgId, conversationId, askerId,
    shared: readerIds.length === 0 || readerIds.some((id) => id !== askerId),
    readerIds, narrowReaderIds, agentProjectScopes,
  };
}

/** The audience to hold reads to, or null when the conversation is not shared. */
export function sharedAudience(audience: DeftyAudience | null | undefined): DeftyAudience | null {
  return audience?.shared ? audience : null;
}

/** Whether everybody who reads the answer is a full member. False where a guest or an agent reads along, or the readers are not known. */
export function onlyMembersRead(audience: DeftyAudience | null | undefined): boolean {
  const held = sharedAudience(audience);
  return !held || (held.readerIds.length > 0 && held.narrowReaderIds.length === 0);
}

/** True when no reader of the audience fails `visible`, a check on audience_reader.user_id. */
function everyReader(readerIds: readonly string[], visible: SQL): SQL {
  if (readerIds.length === 0) return sql`true`;
  return sql`NOT EXISTS (SELECT 1 FROM unnest(${textArray(readerIds)}) audience_reader(user_id) WHERE (${visible}) IS NOT TRUE)`;
}

/**
 * True for a task every reader can see (task-visibility.ts), and inside
 * every agent reader's project scope. An unrestricted task is visible to
 * every owner, admin and member, so only guests and agents are checked for
 * it; a restricted task is checked against every reader. On `tasks` itself
 * by default, or on the columns given.
 */
export function taskVisibleToAudienceSql(audience: DeftyAudience | null | undefined, task?: TaskVisibilityColumns): SQL {
  const held = sharedAudience(audience);
  if (!held) return sql`true`;
  if (held.readerIds.length === 0) return sql`false`;
  const visible = task ? visibleTaskSql(READER, task) : visibleTaskSql(READER);
  const metadata = task ? task.metadata : tasks.metadata;
  const projectId = task ? task.projectId : tasks.project_id;
  const scopes = held.agentProjectScopes.map((ids) => sql` AND ${projectId} = ANY(${textArray(ids)})`);
  return sql`((CASE WHEN coalesce(${metadata}->>'visibility', 'org') = 'restricted'
      THEN ${everyReader(held.readerIds, visible)}
      ELSE ${everyReader(held.narrowReaderIds, visible)} END)${sql.join(scopes, sql``)})`;
}

/** True for a project every reader can see (guests see connected projects; scoped agents see their project scope). */
export function projectVisibleToAudienceSql(
  audience: DeftyAudience | null | undefined,
  project: ProjectVisibilityColumns = PROJECT_TABLE_COLUMNS,
): SQL {
  // A guest reader sees only the projects connected to what they can see
  // (project-visibility.ts); every owner, admin and member sees every project.
  return projectHeldToAudienceSql(audience, project, visibleProjectSql(READER, project));
}

/** True for a project whose updates every reader may read (project-visibility.ts readsProjectUpdatesSql). */
export function projectUpdatesVisibleToAudienceSql(
  audience: DeftyAudience | null | undefined,
  project: ProjectVisibilityColumns = PROJECT_TABLE_COLUMNS,
): SQL {
  return projectHeldToAudienceSql(audience, project, readsProjectUpdatesSql(READER, project));
}

/** `allowed`: a check on audience_reader.user_id that every owner, admin and member passes. */
function projectHeldToAudienceSql(audience: DeftyAudience | null | undefined, project: ProjectVisibilityColumns, allowed: SQL): SQL {
  const held = sharedAudience(audience);
  if (!held) return sql`true`;
  if (held.readerIds.length === 0) return sql`false`;
  const scopes = held.agentProjectScopes.map((ids) => sql` AND ${project.id} = ANY(${textArray(ids)})`);
  return sql`(${everyReader(held.narrowReaderIds, allowed)}${sql.join(scopes, sql``)})`;
}

/**
 * True when `readerId` can read the room `spaceId` of `orgId` today, by the
 * rule of space-visibility.ts readableSpaceSql: they are in it, or it is a
 * public, unarchived room and they are an active member of the workspace who
 * is not a human guest, or an agent whose employee there is active (agents
 * read every public room over MCP). Every table here has its own alias, so
 * `spaceId` may be a column of an outer `spaces` (readableSpaceSql's inner
 * `spaces` would shadow it).
 */
export function roomReadableBySql(readerId: SQLWrapper | string, spaceId: SQLWrapper, orgId: SQLWrapper): SQL {
  return sql`EXISTS (SELECT 1 FROM spaces audience_room
    WHERE audience_room.id = ${spaceId} AND audience_room.org_id = ${orgId}
      AND (EXISTS (SELECT 1 FROM space_members audience_room_member
          WHERE audience_room_member.space_id = audience_room.id AND audience_room_member.user_id = ${readerId})
        OR (audience_room.type = 'public' AND audience_room.is_archived = false AND (
          EXISTS (SELECT 1 FROM org_members audience_room_reader
            JOIN users audience_room_reader_user ON audience_room_reader_user.id = audience_room_reader.user_id
            WHERE audience_room_reader.org_id = audience_room.org_id AND audience_room_reader.user_id = ${readerId}
              AND audience_room_reader.is_active = true
              AND NOT (audience_room_reader.role = 'guest' AND audience_room_reader_user.kind = 'human'))
          OR EXISTS (SELECT 1 FROM agent_employees audience_room_employee
            WHERE audience_room_employee.org_id = audience_room.org_id AND audience_room_employee.user_id = ${readerId}
              AND audience_room_employee.is_active = true AND audience_room_employee.is_deleted = false)))))`;
}

/** True for a room (of `orgId`) every reader can read. The conversation itself always is. */
export function roomReadableByAudienceSql(audience: DeftyAudience | null | undefined, spaceId: SQLWrapper, orgId: SQLWrapper): SQL {
  const held = sharedAudience(audience);
  if (!held) return sql`true`;
  if (held.readerIds.length === 0) return sql`false`;
  return sql`(CASE WHEN ${spaceId} = ${held.conversationId} THEN true
    ELSE ${everyReader(held.readerIds, roomReadableBySql(READER, spaceId, orgId))} END)`;
}

/**
 * True for a document every reader can open (the drives branch: notes and
 * canvases are documents, so this replaces the old note rule). The one
 * document access check (document-access-sql.ts visibleDocumentIdSql) is
 * asked for each reader; it already holds an agent reader to its own grants.
 * `documentId` may be a column of the statement.
 */
export function documentVisibleToAudienceSql(audience: DeftyAudience | null | undefined, documentId: SQLWrapper): SQL {
  const held = sharedAudience(audience);
  if (!held) return sql`true`;
  if (held.readerIds.length === 0) return sql`false`;
  const visible = visibleDocumentIdSql(READER, held.orgId, sql`${documentId}`);
  const openUnfrozen = sql`EXISTS (SELECT 1 FROM documents audience_open_doc
    JOIN drives audience_open_drive ON audience_open_drive.id = audience_open_doc.drive_id
      AND audience_open_drive.org_id = audience_open_doc.org_id
    WHERE audience_open_doc.id = ${documentId} AND audience_open_doc.org_id = ${held.orgId}
      AND audience_open_doc.is_deleted = false AND audience_open_drive.is_deleted = false
      AND audience_open_drive.kind = 'open' AND audience_open_drive.frozen_at IS NULL${andSpreadsheetsHiddenSql(sql.raw('audience_open_doc.kind'))})`;
  return sql`(CASE WHEN ${openUnfrozen}
    THEN ${everyReader(held.narrowReaderIds, visible)}
    ELSE ${everyReader(held.readerIds, visible)} END)`;
}

/** Which of the documents `documentIds` (of the audience's workspace) every reader can open. */
export async function documentsVisibleToAudience(audience: DeftyAudience | null | undefined, documentIds: readonly string[]): Promise<Set<string>> {
  const ids = [...new Set(documentIds)];
  const held = sharedAudience(audience);
  if (!held) return new Set(ids);
  if (ids.length === 0) return new Set();
  const rows = (await db.execute(sql`SELECT audience_document.id FROM documents audience_document
    WHERE audience_document.org_id = ${held.orgId} AND audience_document.id = ANY(${textArray(ids)})
      AND audience_document.is_deleted = false
      AND ${documentVisibleToAudienceSql(held, sql.raw('audience_document.id'))}`)).rows as Array<{ id: string }>;
  return new Set(rows.map((row) => row.id));
}

/** True for a wiki page every reader can see (wiki-visibility.ts). */
export function wikiPageVisibleToAudienceSql(audience: DeftyAudience | null | undefined): SQL {
  const held = sharedAudience(audience);
  if (!held) return sql`true`;
  if (held.readerIds.length === 0) return sql`false`;
  const visible = visibleWikiPageCondition(READER, held.orgId) ?? sql`false`;
  return sql`(CASE WHEN ${wikiPages.scope} = 'org' AND ${wikiPageNotRoutedSql(wikiPages.created_via)}
    THEN ${everyReader(held.narrowReaderIds, visible)}
    ELSE ${everyReader(held.readerIds, visible)} END)`;
}

/** True when every reader sees the workspace as an owner, admin or member does (no guest reads). */
export function fullWorkspaceViewForAudienceSql(audience: DeftyAudience | null | undefined): SQL {
  const held = sharedAudience(audience);
  if (!held) return sql`true`;
  if (held.readerIds.length === 0) return sql`false`;
  return everyReader(held.readerIds, fullWorkspaceViewSql(READER, sql`${held.orgId}`));
}

/** True when every reader may read the workspace's legacy org-scope agent_memory (no guest reads it). */
export function orgAgentMemoryVisibleToAudienceSql(audience: DeftyAudience | null | undefined): SQL {
  return fullWorkspaceViewForAudienceSql(audience);
}

/** True for a person every reader may see (people-visibility-sql.ts: a guest sees who shares a space with them). */
export function personVisibleToAudienceSql(audience: DeftyAudience | null | undefined, personId: SQLWrapper): SQL {
  const held = sharedAudience(audience);
  if (!held) return sql`true`;
  if (held.readerIds.length === 0) return sql`false`;
  return everyReader(held.narrowReaderIds, sql`${personId} = ${READER} OR ${fullWorkspaceViewSql(READER, sql`${held.orgId}`)}
    OR ${personId} IN (${sharedSpacePeopleSql({ orgId: held.orgId, userId: READER })})`);
}

/**
 * True for a team every reader can see: an org-visible one, or one they lead,
 * belong to or administer. A guest reads an org-visible one only when it is of
 * their own rooms (guest-names.ts).
 */
export function teamVisibleToAudienceSql(audience: DeftyAudience | null | undefined): SQL {
  const held = sharedAudience(audience);
  if (!held) return sql`true`;
  if (held.readerIds.length === 0) return sql`false`;
  return sql`((${teams.visibility} = 'org' AND ${everyReader(held.narrowReaderIds,
    sql`${fullWorkspaceViewSql(READER, sql`${held.orgId}`)} OR ${guestTeamSql(READER)}`)})
    OR ${everyReader(held.readerIds, sql`${teams.lead_user_id} = ${READER}
    OR EXISTS (SELECT 1 FROM team_members audience_team_member
      WHERE audience_team_member.team_id = ${teams.id} AND audience_team_member.user_id = ${READER})
    OR EXISTS (SELECT 1 FROM org_members audience_team_admin WHERE audience_team_admin.org_id = ${held.orgId}
      AND audience_team_admin.user_id = ${READER} AND audience_team_admin.is_active = true AND audience_team_admin.role IN ('owner', 'admin'))`)})`;
}

/** Whether every reader can read the room `spaceId`. */
export async function roomReadableByAudience(audience: DeftyAudience | null | undefined, spaceId: string): Promise<boolean> {
  const held = sharedAudience(audience);
  if (!held) return true;
  const rows = (await db.execute(sql`SELECT ${roomReadableByAudienceSql(held, sql`${spaceId}`, sql`${held.orgId}`)} AS readable`)).rows as Array<{ readable: boolean }>;
  return rows[0]?.readable === true;
}

/**
 * The projects `text` names, of those its asker can see: by name, or by the
 * short code its task numbers start with. `asked` is how the text has it, and
 * `shown` whether every reader can see the project. Short codes like PR
 * need a task number or the word "project" next to them. A common word
 * like Launch needs that context or its exact capitalization mid-sentence.
 */
export async function projectsNamedIn(audience: DeftyAudience, text: string): Promise<Array<{ asked: string; shown: boolean }>> {
  const rows = (await db.execute(sql`SELECT ${projects.name} AS name, ${projects.prefix} AS prefix, ${projectVisibleToAudienceSql(audience)} AS shown
    FROM ${projects}
    WHERE ${projects.org_id} = ${audience.orgId} AND ${projects.is_deleted} = false
      AND (position(lower(${projects.name}) IN lower(${text}::text)) > 0 OR position(lower(${projects.prefix}) IN lower(${text}::text)) > 0)
      AND ${visibleProjectSql(audience.askerId, PROJECT_TABLE_COLUMNS)}`)).rows as Array<{ name: string; prefix: string; shown: boolean }>;
  const escaped = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const terms = rows.flatMap((row, project) => [
    { project, words: row.name.trim(), prefix: false }, { project, words: row.prefix, prefix: true },
  ]).filter((term) => term.words).sort((a, b) => b.words.length - a.words.length);
  const named = new Map<number, string>();
  let left = text;
  // The longest first, and what it matched is taken out: "Launch week" does not also name "Launch".
  for (const { project, words, prefix } of terms) {
    const plainWord = /^[\p{L}\p{M}]+$/u.test(words);
    const match = new RegExp(`(?<![\\p{L}\\p{N}])${escaped(words)}(?![\\p{L}\\p{N}])`, 'giu');
    left = left.replace(match, (asked: string, offset: number) => {
      const before = text.slice(0, offset);
      const after = text.slice(offset + asked.length);
      const besideProject = /\bproject(?:\s+|\s*:\s*)$/iu.test(before) || /^\s+project\b/iu.test(after);
      if (!besideProject) {
        if (prefix && !/^-\d+(?![\p{L}\p{N}])/u.test(after)) return asked;
        if (!prefix && plainWord) {
          const startsSentence = /(?:^|[.!?\n])[\s“‘"'([{]*$/u.test(before);
          if (startsSentence || asked !== words || !/\p{Lu}/u.test(words)) return asked;
        }
      }
      if (!named.has(project)) named.set(project, asked);
      return ' '.repeat(asked.length);
    });
  }
  return [...named].map(([project, asked]) => ({ asked, shown: rows[project]!.shown === true }));
}

/** Whether every reader can see the project `projectId`. */
export async function projectVisibleToAudience(audience: DeftyAudience | null | undefined, projectId: string): Promise<boolean> {
  const held = sharedAudience(audience);
  if (!held) return true;
  const rows = (await db.execute(sql`SELECT ${projects.id} AS id FROM ${projects}
    WHERE ${projects.org_id} = ${held.orgId} AND ${projects.id} = ${projectId} AND ${projectVisibleToAudienceSql(held)}
    LIMIT 1`)).rows as Array<{ id: string }>;
  return rows.length > 0;
}

/** Which of the people `personIds` every reader may see. */
export async function peopleVisibleToAudience(audience: DeftyAudience | null | undefined, personIds: readonly string[]): Promise<Set<string>> {
  const ids = [...new Set(personIds)];
  const held = sharedAudience(audience);
  if (!held) return new Set(ids);
  if (ids.length === 0) return new Set();
  const rows = (await db.execute(sql`SELECT audience_person.id FROM unnest(${textArray(ids)}) audience_person(id)
    WHERE ${personVisibleToAudienceSql(held, sql.raw('audience_person.id'))}`)).rows as Array<{ id: string }>;
  return new Set(rows.map((row) => row.id));
}

/** Which of the wiki pages `pageIds` every reader can see. */
export async function wikiPagesVisibleToAudience(audience: DeftyAudience | null | undefined, pageIds: readonly string[]): Promise<Set<string>> {
  const ids = [...new Set(pageIds)];
  const held = sharedAudience(audience);
  if (!held) return new Set(ids);
  if (ids.length === 0) return new Set();
  const rows = (await db.execute(sql`SELECT ${wikiPages.id} AS id FROM ${wikiPages}
    WHERE ${wikiPages.org_id} = ${held.orgId} AND ${wikiPages.id} = ANY(${textArray(ids)}) AND ${wikiPageVisibleToAudienceSql(held)}`)).rows as Array<{ id: string }>;
  return new Set(rows.map((row) => row.id));
}

/** Which of the tasks `taskIds` (of the audience's workspace) every reader can see. */
export async function tasksVisibleToAudience(audience: DeftyAudience | null | undefined, taskIds: readonly string[]): Promise<Set<string>> {
  const ids = [...new Set(taskIds)];
  const held = sharedAudience(audience);
  if (!held) return new Set(ids);
  if (ids.length === 0) return new Set();
  const rows = (await db.execute(sql`SELECT ${tasks.id} AS id FROM ${tasks}
    WHERE ${tasks.org_id} = ${held.orgId} AND ${tasks.id} = ANY(${textArray(ids)}) AND ${taskVisibleToAudienceSql(held)}`)).rows as Array<{ id: string }>;
  return new Set(rows.map((row) => row.id));
}

/**
 * True when a run with `agentEmployeeId` is Defty: no employee, or Defty's
 * own system employee (defty-identity.ts). A BYOA employee reads as itself.
 */
export async function answersAsDefty(orgId: string, agentEmployeeId?: string | null): Promise<boolean> {
  if (!agentEmployeeId) return true;
  const [employee] = await db.select({ slug: agentEmployees.slug, runtime_kind: agentEmployees.runtime_kind, is_byoa: agentEmployees.is_byoa })
    .from(agentEmployees)
    .where(and(eq(agentEmployees.id, agentEmployeeId), eq(agentEmployees.org_id, orgId)))
    .limit(1);
  return isCanonicalDeftyEmployee(employee);
}

/** Defty's reply text, with LEFT_OUT_LINE when something was held back. */
export function withLeftOutLine(text: string, withheld: boolean | undefined): string {
  if (!withheld || text.includes(LEFT_OUT_LINE)) return text;
  const trimmed = text.trimEnd();
  return trimmed ? `${trimmed}\n\n_${LEFT_OUT_LINE}_` : LEFT_OUT_LINE;
}
