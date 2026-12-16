import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { db, type DbTransaction } from './db.js';
import { saveAgentMentions, type AgentMentionResult } from './native-mentions.js';
import { tasks, taskActivity, projects, taskRelationships, messages, orgMembers, users, agentEmployees, spaces, spaceMembers, projectSpaces, taskAssignees } from '@deft/db/schema';
import { McpWriteError } from './mcp-intent.js';
import { visibleProjectSql } from './project-visibility.js';
import { isGuestRole, type PeopleViewer } from './people-visibility-sql.js';
import { readableSpaceSql } from './space-visibility.js';
import { reserveTaskNumberRange } from './task-numbering.js';
import { resolveAssigneeWithMatches } from './resolve-assignee.js';
import { currentAgentChannelEventAuthoritySql } from './agent-channel-authority.js';
import { isTaskPriority, taskPriorityError, type TaskPriority } from './task-priority.js';

const MAX_SUBTASKS_PER_DRAFT = 20;

export type TaskBundleSubtaskInput = {
  title?: string;
  description?: string;
  assignee_id?: string;
  assignee_name?: string;
  priority?: string;
  due_date?: string;
  start_date?: string;
  estimation?: string;
  depends_on?: number[];
};

export type CreatedTaskSummary = {
  id: string;
  task_id: string;
  project_id: string;
  number: number;
  identifier: string;
  title: string;
  description: string | null;
  status: string;
  priority: string;
  assignee_id: string | null;
  due_date: Date | null;
  start_date: Date | null;
  estimation: string | null;
  source_message_id: string | null;
  created_at: Date;
  parent_task_id: string | null;
};

export type TaskBundleCreateParams = {
  orgId: string;
  projectId: string;
  projectPrefix: string;
  projectName?: string | null;
  createdBy: string;
  title: string;
  description?: string | null;
  priority?: TaskPriority | string | null;
  assigneeId?: string | null;
  dueDate?: Date | string | null;
  startDate?: Date | string | null;
  estimation?: string | null;
  sourceMessageId?: string | null;
  sourceChannelEventId?: string | null;
  actionId?: string | null;
  actingAgentEmployeeId?: string | null;
  subtasks?: TaskBundleSubtaskInput[] | null;
};

export type TaskBundleCreateResult = AgentMentionResult & {
  parent: CreatedTaskSummary;
  subtasks: CreatedTaskSummary[];
  allTasks: CreatedTaskSummary[];
  /**
   * True when `actionId` had already committed a bundle and that bundle was
   * returned instead of creating a new one. The earlier attempt may have
   * stopped before its post-commit side effects, so callers repeat them and
   * make them idempotent per action (assignee dispatch is deduplicated).
   */
  reused: boolean;
};

type NormalizedSubtask = {
  title: string;
  description: string | null;
  assigneeId: string | null;
  priority: TaskPriority;
  dueDate: Date | null;
  startDate: Date | null;
  estimation: string | null;
  dependsOn: number[];
};

export function normalizeTaskDescriptionForStorage(description: unknown): string | null {
  if (typeof description !== 'string') return null;
  const trimmed = description.trim();
  if (!trimmed) return null;
  if (/<(p|ul|ol|li|h[1-6]|blockquote|pre|div|br)\b/i.test(trimmed)) {
    return trimmed;
  }

  const blocks: string[] = [];
  let listItems: string[] = [];
  let orderedItems: string[] = [];
  let paragraphLines: string[] = [];

  const flushParagraph = () => {
    if (paragraphLines.length === 0) return;
    blocks.push(`<p>${escapeHtml(paragraphLines.join(' ').replace(/\s+/g, ' ').trim())}</p>`);
    paragraphLines = [];
  };
  const flushList = () => {
    if (listItems.length > 0) {
      blocks.push(`<ul>${listItems.map((item) => `<li>${escapeHtml(item)}</li>`).join('')}</ul>`);
      listItems = [];
    }
    if (orderedItems.length > 0) {
      blocks.push(`<ol>${orderedItems.map((item) => `<li>${escapeHtml(item)}</li>`).join('')}</ol>`);
      orderedItems = [];
    }
  };

  for (const rawLine of trimmed.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      flushParagraph();
      flushList();
      continue;
    }

    const bullet = line.match(/^[-*]\s+(.+)$/);
    if (bullet) {
      flushParagraph();
      if (orderedItems.length > 0) flushList();
      listItems.push(bullet[1]!.trim());
      continue;
    }

    const ordered = line.match(/^\d+[.)]\s+(.+)$/);
    if (ordered) {
      flushParagraph();
      if (listItems.length > 0) flushList();
      orderedItems.push(ordered[1]!.trim());
      continue;
    }

    const heading = line.match(/^#{1,4}\s+(.+)$/) ?? line.match(/^([A-Za-z][A-Za-z0-9 /&-]{2,48}):$/);
    if (heading) {
      flushParagraph();
      flushList();
      blocks.push(`<h3>${escapeHtml((heading[1] ?? line).replace(/:$/, '').trim())}</h3>`);
      continue;
    }

    flushList();
    paragraphLines.push(line);
  }

  flushParagraph();
  flushList();

  return blocks.join('');
}

export function summarizeTaskBundleParams(params: {
  title?: string;
  description?: string;
  subtasks?: TaskBundleSubtaskInput[] | null;
}) {
  const normalizedSubtasks = normalizeSubtaskInputs(params.subtasks);
  return {
    title: typeof params.title === 'string' ? params.title.trim() : '',
    description: normalizeTaskDescriptionForStorage(params.description),
    subtask_count: normalizedSubtasks.length,
    subtasks: normalizedSubtasks.map((subtask) => ({
      title: subtask.title,
      priority: subtask.priority,
      assignee_name: subtask.assignee_name ?? null,
      due_date: subtask.due_date ?? null,
    })),
  };
}

export async function lockHumanTaskActor(tx: DbTransaction, orgId: string, userId: string) {
  const [actor] = await tx.select({ role: orgMembers.role }).from(orgMembers).where(and(
    eq(orgMembers.org_id, orgId), eq(orgMembers.user_id, userId), eq(orgMembers.is_active, true),
  )).for('share');
  return actor && { orgId, userId, guest: isGuestRole(actor.role) };
}

// Batch parent and child assignees. A name match alone never grants access.
export async function humanTaskAssigneesVisible(tx: DbTransaction, viewer: PeopleViewer, ids: string[]) {
  const unique = [...new Set(ids)];
  if (!unique.length) return true;
  const found = await tx.select({ id: users.id }).from(users).where(and(
    inArray(users.id, unique),
    viewer.guest ? sql`(${users.id} = ${viewer.userId} OR EXISTS (
      SELECT 1 FROM ${spaceMembers} viewer_membership
      JOIN ${spaces} shared_space ON shared_space.id = viewer_membership.space_id
      JOIN ${spaceMembers} shared_person ON shared_person.space_id = viewer_membership.space_id
      WHERE viewer_membership.user_id = ${viewer.userId} AND shared_space.org_id = ${viewer.orgId}
        AND shared_person.user_id = ${users.id}
      ORDER BY shared_space.id LIMIT 1 FOR SHARE OF shared_space
      FOR KEY SHARE OF viewer_membership, shared_person
    ))` : undefined,
    sql`((${users.kind} <> 'agent' AND EXISTS (SELECT 1 FROM ${orgMembers}
      WHERE ${orgMembers.user_id} = ${users.id} AND ${orgMembers.org_id} = ${viewer.orgId}
        AND ${orgMembers.is_active} FOR SHARE))
      OR (${users.kind} = 'agent' AND EXISTS (SELECT 1 FROM ${agentEmployees}
        WHERE ${agentEmployees.user_id} = ${users.id} AND ${agentEmployees.org_id} = ${viewer.orgId}
          AND ${agentEmployees.is_active} AND NOT ${agentEmployees.is_deleted}
          AND NOT ${agentEmployees.unhealthy} FOR SHARE)))`,
  )).orderBy(users.id).for('share');
  return found.length === unique.length;
}

function validateBundle(params: TaskBundleCreateParams) {
  const title = params.title.trim();
  if (!title) throw new Error('task_create requires title');
  const priorityError = taskPriorityError(params.priority);
  if (priorityError) throw new Error(`task_create: ${priorityError}`);
  validateTaskBundleSubtasks(params.subtasks);
  return title;
}

// These fixed messages are safe for a caller even when a statement fails.
export class HumanTaskBundleRefusal extends Error {
  constructor(message: 'Workspace membership required' | 'task_create: project not found'
    | 'Source message not found or not visible' | 'task_create: invalid assignee') {
    super(message);
  }
}

// Project and space rows protect the lead and tenant. The unique (space_id,
// user_id) key protects membership without blocking read-marker updates.
// Bulk can already hold a task while waiting for this project. Choose one
// candidate without locks, then lock its current row before its co-assignment.
// Neither step may wait. A lost witness fails closed before numbering.
function lockedGuestProjectAccess(userId: string, orgId: string) {
  return sql`(COALESCE(${projects.lead_id} = ${userId}, false) OR EXISTS (
    SELECT 1 FROM ${projectSpaces} link
    JOIN ${spaceMembers} membership ON membership.space_id = link.space_id
    JOIN ${spaces} room ON room.id = link.space_id
    WHERE link.project_id = ${projects.id} AND membership.user_id = ${userId} AND room.org_id = ${orgId}
    ORDER BY link.space_id LIMIT 1 FOR SHARE OF link, room FOR KEY SHARE OF membership
  ) OR EXISTS (
    WITH chosen AS MATERIALIZED (
      SELECT candidate.id FROM ${tasks} candidate
      WHERE candidate.project_id = ${projects.id} AND candidate.org_id = ${orgId} AND NOT candidate.is_deleted
        AND (candidate.assignee_id = ${userId} OR candidate.created_by = ${userId}
          OR coalesce(candidate.metadata->'visible_user_ids', '[]'::jsonb) ? ${userId}
          OR EXISTS (SELECT 1 FROM ${taskAssignees} assignment
            WHERE assignment.task_id = candidate.id AND assignment.user_id = ${userId}))
      ORDER BY candidate.id LIMIT 1
    ), locked_task AS MATERIALIZED (
      SELECT named_task.id, named_task.assignee_id, named_task.created_by, named_task.metadata
      FROM ${tasks} named_task JOIN chosen ON chosen.id = named_task.id
      WHERE named_task.project_id = ${projects.id} AND named_task.org_id = ${orgId} AND NOT named_task.is_deleted
      FOR SHARE OF named_task NOWAIT
    )
    SELECT 1 FROM locked_task
    WHERE locked_task.assignee_id = ${userId} OR locked_task.created_by = ${userId}
      OR coalesce(locked_task.metadata->'visible_user_ids', '[]'::jsonb) ? ${userId}
      OR EXISTS (SELECT 1 FROM ${taskAssignees} co_assignee
        WHERE co_assignee.task_id = locked_task.id AND co_assignee.user_id = ${userId}
        FOR SHARE OF co_assignee NOWAIT)
  ))`;
}

type HumanBundle = Omit<TaskBundleCreateParams, 'actingAgentEmployeeId' | 'actionId' | 'sourceChannelEventId'>;

/** Resolve names before opening the receipt transaction. The returned effect
 * takes only the caller's transaction and repeats permission checks. */
export async function prepareHumanTaskBundle(input: HumanBundle, options: {exactAssigneeIds?: boolean} = {}) {
  const params: TaskBundleCreateParams = { ...input, actingAgentEmployeeId: undefined, actionId: null, sourceChannelEventId: null };
  const title = validateBundle(params);
  const subtasks = await normalizeSubtasksForOrg(params.subtasks, params.orgId, params.priority, params.createdBy, options.exactAssigneeIds);
  const assignees = [params.assigneeId, ...subtasks.map(row => row.assigneeId)]
    .filter((id): id is string => id != null);
  return async (tx: DbTransaction): Promise<TaskBundleCreateResult & {projectName: string}> => {
    const viewer = await lockHumanTaskActor(tx, params.orgId, params.createdBy);
    if (!viewer) throw new HumanTaskBundleRefusal('Workspace membership required');
    const [project] = await tx.select({ id: projects.id, prefix: projects.prefix, name: projects.name }).from(projects).where(and(
      eq(projects.org_id, params.orgId), eq(projects.id, params.projectId), eq(projects.is_deleted, false),
      eq(projects.is_archived, false), visibleProjectSql(params.createdBy),
    )).for('no key update');
    if (!project) throw new HumanTaskBundleRefusal('task_create: project not found');
    if (params.sourceMessageId != null) {
      const [source] = await tx.select({ id: messages.id }).from(messages)
        .innerJoin(spaces, and(eq(spaces.id, messages.space_id), eq(spaces.org_id, messages.org_id)))
        .where(and(eq(messages.org_id, params.orgId), eq(messages.id, params.sourceMessageId),
          eq(messages.is_deleted, false), readableSpaceSql(params.createdBy, messages.space_id, messages.org_id),
          sql`(EXISTS (SELECT 1 FROM ${spaceMembers}
            WHERE ${spaceMembers.space_id} = ${messages.space_id}
              AND ${spaceMembers.user_id} = ${params.createdBy} FOR KEY SHARE)
            OR (${!viewer.guest} AND ${spaces.type} = 'public' AND NOT ${spaces.is_archived}))`,
        )).for('share');
      if (!source) throw new HumanTaskBundleRefusal('Source message not found or not visible');
    }
    if (!await humanTaskAssigneesVisible(tx, viewer, assignees)) throw new HumanTaskBundleRefusal('task_create: invalid assignee');
    if (viewer.guest) {
      // Recheck after waiting for the project lock, before the new task itself
      // could make the project visible to its creator.
      try {
        const [visible] = await tx.select({ id: projects.id }).from(projects).where(and(
          eq(projects.org_id, params.orgId), eq(projects.id, params.projectId),
          lockedGuestProjectAccess(params.createdBy, params.orgId)));
        if (!visible) throw new HumanTaskBundleRefusal('task_create: project not found');
      } catch (error) {
        // Let the transaction owner roll back. Never turn a failed statement
        // into an authorization result or include driver details in the reply.
        const source = error instanceof Error ? error.cause ?? error : error;
        if (source && typeof source === 'object' && 'code' in source && source.code === '55P03') {
          throw new McpWriteError('INTENT_BUSY');
        }
        throw error;
      }
    }
    return {...summarizeCreatedTaskBundle(await writeBundle(tx, params, title, subtasks), project.prefix), projectName:project.name};
  };
}

export async function createTaskBundle(params: TaskBundleCreateParams): Promise<TaskBundleCreateResult> {
  const title = validateBundle(params);
  const [project] = await db
    .select({ id: projects.id, prefix: projects.prefix, name: projects.name })
    .from(projects)
    .where(and(eq(projects.id, params.projectId), eq(projects.org_id, params.orgId)))
    .limit(1);
  if (!project) throw new Error('task_create: project not found');

  const subtasks = await normalizeSubtasksForOrg(params.subtasks, params.orgId, params.priority, params.createdBy);
  const created = await db.transaction(tx => writeBundle(tx, params, title, subtasks));
  return summarizeCreatedTaskBundle(created, project.prefix);
}

async function writeBundle(tx: DbTransaction, params: TaskBundleCreateParams, title: string, subtasks: NormalizedSubtask[]) {
  const count = 1 + subtasks.length;
  // One agent action creates at most one bundle. A retry of an action
  // whose bundle already committed (a failure after commit, approved
  // again) returns that bundle instead of
  // creating a duplicate. The lock serialises concurrent retries.
  if (params.actionId) {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(
      ${`task-bundle:${params.orgId}:${params.actionId}`}, 0
    ))`);
    const existing = await loadCommittedTaskBundleRows(tx, params.orgId, params.actionId);
    if (existing) return { ...existing, reused: true };

    // The project may have been archived since approval began. A new bundle
    // needs an active project through commit. Recovery above creates no tasks.
    const [active] = await tx.select({ id: projects.id }).from(projects)
      .where(and(eq(projects.id, params.projectId), eq(projects.org_id, params.orgId),
        eq(projects.is_archived, false), eq(projects.is_deleted, false)))
      .limit(1).for('no key update');
    if (!active) throw new Error('Project not found');
  }
  const range = await reserveTaskNumberRange({
    projectId: params.projectId,
    orgId: params.orgId,
    count,
    executor: tx as any,
  });

  const [parent] = await tx
    .insert(tasks)
    .values({
      org_id: params.orgId,
      project_id: params.projectId,
      number: range.firstNumber,
      title,
      description: normalizeTaskDescriptionForStorage(params.description),
      status: 'backlog',
      priority: normalizePriority(params.priority, 'p2'),
      assignee_id: params.assigneeId ?? null,
      created_by: params.createdBy,
      due_date: normalizeDate(params.dueDate),
      start_date: normalizeDate(params.startDate),
      estimation: normalizeOptionalString(params.estimation),
      source_message_id: params.sourceMessageId ?? null,
    })
    .returning();

  if (!parent) throw new Error('task_create: failed to create parent task');

  const childRows: Array<typeof tasks.$inferSelect> = [];
  for (let index = 0; index < subtasks.length; index += 1) {
    const subtask = subtasks[index]!;
    const [child] = await tx
      .insert(tasks)
      .values({
        org_id: params.orgId,
        project_id: params.projectId,
        parent_task_id: parent.id,
        number: range.firstNumber + index + 1,
        title: subtask.title,
        description: subtask.description,
        status: 'backlog',
        priority: subtask.priority,
        assignee_id: subtask.assigneeId,
        created_by: params.createdBy,
        due_date: subtask.dueDate,
        start_date: subtask.startDate,
        estimation: subtask.estimation,
        source_message_id: params.sourceMessageId ?? null,
      })
      .returning();
    if (!child) throw new Error('task_create: failed to create child task');
    childRows.push(child);
  }

  const relationshipRows = subtasks.flatMap((subtask, index) =>
    subtask.dependsOn.map((dependencyIndex) => ({
      source_task_id: childRows[dependencyIndex - 1]!.id,
      target_task_id: childRows[index]!.id,
      type: 'blocks' as const,
    })),
  );
  if (relationshipRows.length > 0) {
    await tx.insert(taskRelationships).values(relationshipRows);
  }

  const activityRows = [parent, ...childRows].map((task) => ({
    org_id: params.orgId,
    task_id: task.id,
    user_id: params.createdBy,
    action: 'created',
    agent_action_id: params.actionId ?? null,
    acting_agent_employee_id: params.actingAgentEmployeeId ?? null,
  }));
  await tx.insert(taskActivity).values(activityRows);

  // This final write observes current authority after all awaited preflight and
  // bundle work. Denial rolls back the whole bundle and its number reservation.
  if (params.sourceChannelEventId) {
    const [authorized] = await tx.update(tasks).set({ updated_at: sql`${tasks.updated_at}` }).where(and(
      eq(tasks.id, parent.id), eq(tasks.org_id, params.orgId),
      sql`exists (select 1 from agent_channel_events source_event
        where source_event.id = ${params.sourceChannelEventId} and source_event.org_id = ${params.orgId}
          and source_event.agent_employee_id = ${params.actingAgentEmployeeId ?? null}
          and ${currentAgentChannelEventAuthoritySql(sql`source_event.id`)})`,
    )).returning({ id: tasks.id });
    if (!authorized) throw new Error('task_create: source is no longer accessible');
  }

  // Personal MCP callers omit actingAgentEmployeeId. Agent actions pass
  // null for a requester-only save. Neither can supply an employee sender.
  const notices = params.actingAgentEmployeeId === undefined ? {} : await saveAgentMentions(
    tx, params.orgId, params.actingAgentEmployeeId,
    [parent, ...childRows].map(task => ({ kind: 'task', id: task.id, previous: null, content: task.description })),
  );
  return { parent, children: childRows, reused: false, notices };
}

export function summarizeCreatedTaskBundle(
  created: { parent: TaskRow; children: TaskRow[]; reused: boolean; notices?: AgentMentionResult },
  prefix: string,
): TaskBundleCreateResult {
  const parentSummary = toCreatedTaskSummary(created.parent, prefix);
  const subtaskSummaries = created.children.map((task) => toCreatedTaskSummary(task, prefix));
  return {
    parent: parentSummary,
    subtasks: subtaskSummaries,
    allTasks: [parentSummary, ...subtaskSummaries],
    ...('notices' in created ? created.notices : {}),
    reused: created.reused,
  };
}

type TaskRow = typeof tasks.$inferSelect;
type TaskBundleExecutor = Pick<typeof db, 'select'>;

/**
 * The bundle an agent action committed, found through the `created` activity
 * rows the bundle transaction writes with `agent_action_id`. Org-scoped.
 */
export async function loadCommittedTaskBundleRows(
  executor: TaskBundleExecutor,
  orgId: string,
  actionId: string,
): Promise<{ parent: TaskRow; children: TaskRow[] } | null> {
  const rows = await executor
    .select({ task: tasks })
    .from(tasks)
    .innerJoin(taskActivity, and(
      eq(taskActivity.task_id, tasks.id),
      eq(taskActivity.org_id, orgId),
      eq(taskActivity.agent_action_id, actionId),
      eq(taskActivity.action, 'created'),
    ))
    .where(eq(tasks.org_id, orgId))
    .orderBy(asc(tasks.number));
  const created = [...new Map(rows.map(({ task }) => [task.id, task])).values()];
  const parent = created.find((task) => !created.some((other) => other.id === task.parent_task_id));
  if (!parent) return null;
  return { parent, children: created.filter((task) => task.parent_task_id === parent.id) };
}

function normalizeSubtaskInputs(subtasks: TaskBundleSubtaskInput[] | null | undefined) {
  if (!Array.isArray(subtasks)) return [];
  return subtasks
    .slice(0, MAX_SUBTASKS_PER_DRAFT)
    .map((subtask) => {
      const record = (subtask && typeof subtask === 'object' ? subtask : {}) as Partial<TaskBundleSubtaskInput>;
      return {
        ...record,
        title: typeof record.title === 'string' ? record.title.trim() : '',
        assignee_name: normalizeOptionalString(record.assignee_name) ?? undefined,
        due_date: normalizeOptionalString(record.due_date) ?? undefined,
      };
    })
    .filter((subtask) => subtask.title.length > 0);
}

export function validateTaskBundleSubtasks(subtasks: unknown): void {
  if (subtasks === undefined || subtasks === null) return;
  if (!Array.isArray(subtasks)) throw new Error('task_create: subtasks must be a list');
  if (subtasks.length > MAX_SUBTASKS_PER_DRAFT) {
    throw new Error(`task_create: no more than ${MAX_SUBTASKS_PER_DRAFT} subtasks are allowed`);
  }
  for (let index = 0; index < subtasks.length; index += 1) {
    const subtask = subtasks[index];
    if (!subtask || typeof subtask !== 'object' || Array.isArray(subtask)) {
      throw new Error(`task_create: subtask ${index + 1} must be an object`);
    }
    const record = subtask as Record<string, unknown>;
    if (typeof record.title !== 'string' || !record.title.trim()) {
      throw new Error(`task_create: subtask ${index + 1} requires a title`);
    }
    if (record.subtasks !== undefined) {
      throw new Error('task_create: nested subtasks are not supported');
    }
    const priorityError = taskPriorityError(record.priority);
    if (priorityError) throw new Error(`task_create: subtask ${index + 1} ${priorityError}`);
    if (record.depends_on !== undefined) {
      if (!Array.isArray(record.depends_on) || record.depends_on.some((value) => !Number.isInteger(value))) {
        throw new Error(`task_create: subtask ${index + 1} depends_on must contain subtask numbers`);
      }
      if (record.depends_on.some((value) => Number(value) < 1 || Number(value) > index)) {
        throw new Error(`task_create: subtask ${index + 1} may depend only on an earlier subtask`);
      }
    }
  }
}

async function normalizeSubtasksForOrg(
  subtasks: TaskBundleSubtaskInput[] | null | undefined,
  orgId: string,
  inheritedPriority?: string | null,
  /** The creator: a guest names only people who share a space with them. */
  createdBy?: string,
  exactAssigneeIds = false,
): Promise<NormalizedSubtask[]> {
  const normalized = normalizeSubtaskInputs(subtasks);
  const result: NormalizedSubtask[] = [];
  for (const subtask of normalized) {
    let assigneeId: string | null = null;
    const assigneeLookup = normalizeOptionalString(subtask.assignee_id) ?? normalizeOptionalString(subtask.assignee_name);
    if (exactAssigneeIds) {
      assigneeId = normalizeOptionalString(subtask.assignee_id);
      if (assigneeLookup && !assigneeId) throw new Error('task_create: invalid assignee');
    } else if (assigneeLookup) {
      const resolved = await resolveAssigneeWithMatches(assigneeLookup, orgId, { visibleTo: createdBy });
      if (!resolved.ok) {
        if (resolved.ambiguous) {
          throw new Error(
            `task_create: ambiguous subtask assignee "${assigneeLookup}". Matches: ${resolved.matches
              .map((match) => match.name)
              .join(', ')}`,
          );
        }
        throw new Error(`task_create: subtask assignee "${assigneeLookup}" not found`);
      }
      assigneeId = resolved.value.id;
    }
    result.push({
      title: subtask.title,
      description: normalizeTaskDescriptionForStorage(subtask.description),
      assigneeId,
      priority: normalizePriority(subtask.priority, normalizePriority(inheritedPriority, 'p2')),
      dueDate: normalizeDate(subtask.due_date),
      startDate: normalizeDate(subtask.start_date),
      estimation: normalizeOptionalString(subtask.estimation),
      dependsOn: Array.isArray(subtask.depends_on) ? [...new Set(subtask.depends_on)] : [],
    });
  }
  return result;
}

export function normalizePriority(value: unknown, fallback: TaskPriority = 'p2'): TaskPriority {
  return isTaskPriority(value) ? value : fallback;
}

export function normalizeDate(value: unknown): Date | null {
  if (!value) return null;
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value : null;
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const parsed = new Date(trimmed);
  return Number.isFinite(parsed.getTime()) ? parsed : null;
}

function normalizeOptionalString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function toCreatedTaskSummary(task: typeof tasks.$inferSelect, prefix: string): CreatedTaskSummary {
  return {
    id: task.id,
    task_id: task.id,
    project_id: task.project_id,
    number: task.number,
    identifier: `${prefix}-${task.number}`,
    title: task.title,
    description: task.description,
    status: task.status,
    priority: task.priority,
    assignee_id: task.assignee_id,
    due_date: task.due_date,
    start_date: task.start_date,
    estimation: task.estimation,
    source_message_id: task.source_message_id,
    created_at: task.created_at,
    parent_task_id: task.parent_task_id,
  };
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
