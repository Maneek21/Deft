// The receipt of an agent's action: who approved it, when it ran, who undid
// it, and whether it can be undone now; or who dismissed it. Also the one
// check of what an undo would throw away, which the undo route runs on locked
// rows and a receipt runs without locks, so the screen offers Undo only where
// the route would accept it.
import { writableTaskCondition } from './deleted-project.js';
import { and, eq, exists, gte, inArray, isNull, like, ne, not, or, sql, type SQL } from 'drizzle-orm';
import {
  actionReceipts as signedReceipts, agentActions, agentEmployees, auditLog, crossReferences, files, messages, projects, taskActivity, taskAssignees,
  taskAttachments, taskComments, taskLabels, taskReactions, taskRelationships, tasks, taskWatchers, users, wikiCitations,
} from '@deft/db/schema';
import { taskDocumentLinks } from '@deft/db/documents';
import { approvalProposer } from './approval-review-facts.js';
import { canUndoAgentAction } from './agent-action-visibility.js';
import { db } from './db.js';
import { HIDDEN_PERSON_NAME } from './document-versions.js';
import { canSeePerson, peopleViewer, visiblePersonIds } from './people-visibility.js';
import { visibleTaskCondition } from './task-visibility.js';

// ── What can be undone ──

export type UndoKind = 'create_task' | 'update_task_status' | 'assign_task' | 'post_message';

/** Action names undo can reverse, mapped to the reversal that applies. */
const UNDO_KIND_BY_ACTION: Readonly<Record<string, UndoKind>> = {
  create_task: 'create_task',
  update_task_status: 'update_task_status',
  // Stored under their own names, but executed (and reversed) as a status change.
  close_task: 'update_task_status',
  reopen_task: 'update_task_status',
  assign_task: 'assign_task',
  post_message: 'post_message',
};

export function undoKindOf(action: string): UndoKind | undefined {
  return Object.hasOwn(UNDO_KIND_BY_ACTION, action) ? UNDO_KIND_BY_ACTION[action] : undefined;
}

/** How long the screen offers Undo. The route's own check is the same at any age. */
export const UNDO_OFFER_MS = 5 * 60_000;

type UndoCandidate = Parameters<typeof approvalProposer>[0] & {
  approval_status: string | null; executed_at: Date | null; undone_at: Date | null; error: string | null;
};
type NotUndoable = { ok: false; status: 400 | 409; code: string; message: string };

/**
 * What can be told from the action alone, for the undo route and for the
 * receipt; `checkUndo` and `canUndoAgentAction` decide the rest.
 */
export function undoKindFor(row: UndoCandidate): { ok: true; kind: UndoKind } | NotUndoable {
  const kind = undoKindOf(row.action);
  if (!kind || approvalProposer(row) !== 'defty') {
    return { ok: false, status: 400, code: 'UNDO_UNSUPPORTED', message: 'This action cannot be undone.' };
  }
  if (row.undone_at) return { ok: false, status: 400, code: 'ALREADY_UNDONE', message: 'Already undone' };
  if (row.approval_status !== 'approved' || !row.executed_at || row.error) {
    return { ok: false, status: 409, code: 'UNDO_NOT_APPLICABLE', message: 'This action did not complete, so there is nothing to undo.' };
  }
  return { ok: true, kind };
}

/** Whether the screen offers it, as far as the action alone tells. */
export function undoIsOffered(row: UndoCandidate, now: number): boolean {
  return undoKindFor(row).ok && now - row.executed_at!.getTime() < UNDO_OFFER_MS;
}

// ── What an undo would throw away ──

type Executor = Pick<typeof db, 'select'>;
type UndoRow = { id: string; org_id: string; result: unknown; before_state: unknown; after_state: unknown };
type UndoRefused = {
  ok: false; status: 409; code: 'UNDO_CONFLICT' | 'UNDO_NOT_APPLICABLE';
  /** Names nobody. For a reader, use `undoRefusalText`. */
  message: string;
  /** The agent that already has the task, and the task. */
  agent_id?: string;
  task_id?: string;
};
/** `ids`: the records the undo changes, the action's own one first. */
export type UndoCheck = { ok: true; ids: [string, ...string[]] } | UndoRefused;

const conflict = (message: string): UndoRefused => ({ ok: false, status: 409, code: 'UNDO_CONFLICT', message });
const NOTHING_RECORDED: UndoRefused = {
  ok: false, status: 409, code: 'UNDO_NOT_APPLICABLE',
  message: 'This action did not record what it changed, so it cannot be undone.',
};

const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const idIn = (value: unknown): string | null => typeof value === 'string' && value.length > 0 ? value : null;

/**
 * Whether undoing the action would throw away anything that came after it.
 * Pass the undo's own transaction with `lock`: the rows it would change are
 * then locked before they are read, so what is checked is what is changed.
 */
export async function checkUndo(executor: Executor, kind: UndoKind, action: UndoRow, lock = false): Promise<UndoCheck> {
  const before = record(action.before_state);
  const result = record(action.result);
  const orgId = action.org_id;
  switch (kind) {
    case 'create_task':
      return checkCreatedTask(executor, orgId, action.id, result, lock);
    case 'post_message':
      return checkPost(executor, orgId, idIn(result.message_id), lock);
    case 'update_task_status': {
      const taskId = idIn(before.task_id) ?? idIn(result.task_id);
      if (!taskId || typeof before.status !== 'string') return NOTHING_RECORDED;
      const written = record(action.after_state).status;
      if (typeof written !== 'string') return conflict('This action did not record the status it set, so it cannot be undone safely.');
      // Restoring done may wait for the project counter. A child being created
      // under that counter must still be able to reference this parent.
      const [task] = await tasksById(executor, orgId, [taskId], lock, 'no key update');
      if (!task || !task.writable) return conflict('This task is no longer available.');
      const history = await fieldSince(executor, action, taskId, ['status']);
      if (history === 'unknown') return NO_HISTORY;
      return task.status === written && history === 'same'
        ? { ok: true, ids: [taskId] }
        : conflict('The task status has changed since this action. Undo would overwrite that change.');
    }
    case 'assign_task': {
      const taskId = idIn(before.task_id) ?? idIn(result.task_id);
      if (!taskId || !('assignee_id' in before)) return NOTHING_RECORDED;
      const after = record(action.after_state);
      if (!('assignee_id' in after)) return conflict('This action did not record the assignee it set, so it cannot be undone safely.');
      const written = idIn(after.assignee_id);
      const [task] = await tasksById(executor, orgId, [taskId], lock);
      const handed = await handedToAgent(executor, [{ id: taskId, assignee_id: written }]);
      if (handed) return handed;
      if (!task || !task.writable) return conflict('This task is no longer available.');
      const history = await fieldSince(executor, action, taskId, ['assignee', 'assignee_id']);
      if (history === 'unknown') return NO_HISTORY;
      return task.assignee_id === written && history === 'same'
        ? { ok: true, ids: [taskId] }
        : conflict('The task has been reassigned since this action. Undo would overwrite that change.');
    }
  }
}

const NO_HISTORY = conflict('The task did not record this change in its activity, so it cannot be undone safely.');

/**
 * Whether anyone changed these fields of the task after the action did, from
 * the task's activity list: a value that went away and came back is a change.
 * `unknown` when the action's own change is not in the list.
 */
async function fieldSince(
  executor: Executor, action: UndoRow, taskId: string, fields: string[],
): Promise<'same' | 'changed' | 'unknown'> {
  const ofTask = and(eq(taskActivity.org_id, action.org_id), eq(taskActivity.task_id, taskId), inArray(taskActivity.field, fields));
  const [own] = await executor.select({ id: taskActivity.id }).from(taskActivity)
    .where(and(ofTask, eq(taskActivity.agent_action_id, action.id))).limit(1);
  if (!own) return 'unknown';
  const [later] = await executor.select({ id: taskActivity.id }).from(taskActivity)
    // Compared in the database: a JavaScript date drops what is below a millisecond.
    .where(and(ofTask, ne(taskActivity.id, own.id), gte(taskActivity.created_at,
      sql`(SELECT own.created_at FROM ${taskActivity} own WHERE own.id = ${own.id})`))).limit(1);
  return later ? 'changed' : 'same';
}

async function checkCreatedTask(
  executor: Executor, orgId: string, actionId: string, result: Record<string, unknown>, lock: boolean,
): Promise<UndoCheck> {
  const taskId = idIn(result.task_id);
  if (!taskId) return NOTHING_RECORDED;
  const recorded = (Array.isArray(result.subtasks) ? result.subtasks : [])
    .map((subtask) => idIn(record(subtask).id ?? record(subtask).task_id))
    .filter((id): id is string => id !== null && id !== taskId);
  const made = await tasksById(executor, orgId, [taskId, ...recorded], lock);
  const task = made.find((row) => row.id === taskId);
  if (!task || !task.writable) return conflict('This task is no longer available.');
  // Only what would go with it: a recorded id that is no part of this task is not this action's to speak of.
  const handed = await handedToAgent(executor, made.filter((row) => row.id === taskId || row.parent_task_id === taskId));
  if (handed) return handed;

  // Undo takes the task with every part it was made with, so a part somebody already deleted is theirs to keep deleted.
  if (made.some((row) => !row.writable)) return conflict('A subtask is no longer available.');

  const ids = made.map((row) => row.id);
  const [comment] = await executor.select({ id: taskComments.id }).from(taskComments)
    .where(and(inArray(taskComments.task_id, ids), eq(taskComments.org_id, orgId), eq(taskComments.is_deleted, false))).limit(1);
  if (comment) return conflict('Someone has commented on this task since. Undo would remove the comment.');
  const children = await executor.select({ id: tasks.id }).from(tasks)
    .where(and(inArray(tasks.parent_task_id, ids), eq(tasks.org_id, orgId), eq(tasks.is_deleted, false)));
  if (children.some((child) => !ids.includes(child.id))) {
    return conflict('A subtask has been added to this task since. Undo would leave it without its task.');
  }
  // Labels, people, files and links are kept beside the task and do not move
  // its times. The action adds none, only links between its own tasks, which
  // carry the time of the transaction that made them all, and the one app
  // record it was asked to link, which its result names.
  const ownRecord = idIn(record(result.linked_record).edge_id);
  const ownLink = and(
    inArray(taskRelationships.source_task_id, ids), inArray(taskRelationships.target_task_id, ids), eq(taskRelationships.created_at, tasks.created_at),
  )!;
  const [added] = await executor.select({ id: tasks.id }).from(tasks).where(and(inArray(tasks.id, ids), eq(tasks.org_id, orgId), or(
    exists(executor.select({ one: sql`1` }).from(taskLabels).where(eq(taskLabels.task_id, tasks.id))),
    exists(executor.select({ one: sql`1` }).from(taskAssignees).where(eq(taskAssignees.task_id, tasks.id))),
    exists(executor.select({ one: sql`1` }).from(taskWatchers).where(eq(taskWatchers.task_id, tasks.id))),
    exists(executor.select({ one: sql`1` }).from(taskAttachments).where(eq(taskAttachments.task_id, tasks.id))),
    // A file from before a task kept its list of files names the task itself.
    exists(executor.select({ one: sql`1` }).from(files).where(and(eq(files.task_id, tasks.id), eq(files.org_id, orgId)))),
    exists(executor.select({ one: sql`1` }).from(crossReferences).where(and(
      eq(crossReferences.target_type, 'task'), eq(crossReferences.target_id, tasks.id), eq(crossReferences.org_id, orgId),
      ownRecord ? ne(crossReferences.id, ownRecord) : undefined,
    ))),
    exists(executor.select({ one: sql`1` }).from(taskReactions).where(eq(taskReactions.task_id, tasks.id))),
    exists(executor.select({ one: sql`1` }).from(taskDocumentLinks).where(eq(taskDocumentLinks.task_id, tasks.id))),
    exists(executor.select({ one: sql`1` }).from(wikiCitations).where(and(eq(wikiCitations.source_type, 'task'), eq(wikiCitations.source_id, tasks.id)))),
    exists(executor.select({ one: sql`1` }).from(taskRelationships).where(and(
      or(eq(taskRelationships.source_task_id, tasks.id), eq(taskRelationships.target_task_id, tasks.id)), not(ownLink),
    ))),
  ))).limit(1);
  if (added) return conflict('Something has been added to this task since: a label, a person, a file or a link. Undo would throw it away.');
  // A new task has both times equal. A person's change moves one of them, also
  // a change that writes no activity (repeat, dates, order). Defty's own tools
  // leave the times alone and write the activity.
  const [later] = await executor.select({ id: taskActivity.id }).from(taskActivity).where(and(
    eq(taskActivity.org_id, orgId), inArray(taskActivity.task_id, ids), ne(taskActivity.action, 'created'),
    sql`${taskActivity.agent_action_id} IS DISTINCT FROM ${actionId}`,
  )).limit(1);
  if (later || made.some((row) => row.changed)) return conflict('This task has changed since it was made. Undo would throw that work away.');
  // Only subtasks still under this task go with it: an id that is not one is never touched.
  return { ok: true, ids: [taskId, ...made.filter((row) => row.parent_task_id === taskId).map((row) => row.id)] };
}

async function checkPost(executor: Executor, orgId: string, messageId: string | null, lock: boolean): Promise<UndoCheck> {
  if (!messageId) return NOTHING_RECORDED;
  const query = executor.select({ is_deleted: messages.is_deleted, edited_at: messages.edited_at }).from(messages)
    .where(and(eq(messages.id, messageId), eq(messages.org_id, orgId)));
  const [message] = await (lock ? query.for('update') : query);
  if (!message || message.is_deleted) return conflict('The message was already deleted.');
  if (message.edited_at) return conflict('This post has been edited since. Undo would throw the edit away.');
  const [reply] = await executor.select({ id: messages.id }).from(messages)
    .where(and(eq(messages.parent_id, messageId), eq(messages.org_id, orgId), eq(messages.is_deleted, false))).limit(1);
  if (reply) return conflict('Someone has replied to this post. Undo would remove what they answered.');
  return { ok: true, ids: [messageId] };
}

/** In id order, so two undos that lock the same tasks wait for each other rather than deadlock. */
async function tasksById(executor: Executor, orgId: string, taskIds: readonly string[], lock: boolean, mode: 'update' | 'no key update' = 'update') {
  const asked = and(inArray(tasks.id, [...taskIds]), eq(tasks.org_id, orgId));
  // Held first and read after: a statement that waited for a row still sees the project as it was before the wait.
  if (lock) await executor.select({ id: tasks.id }).from(tasks).where(asked).orderBy(tasks.id).for(mode);
  return executor.select({
    id: tasks.id,
    parent_task_id: tasks.parent_task_id,
    status: tasks.status,
    assignee_id: tasks.assignee_id,
    writable: writableTaskCondition(),
    // In the database: a JavaScript date drops what is below a millisecond.
    changed: sql<boolean>`${tasks.updated_at} IS DISTINCT FROM ${tasks.created_at}`,
  }).from(tasks).where(asked).orderBy(tasks.id);
}

/**
 * The refusal when one of these tasks is with an agent that is sent the tasks
 * it is given (lib/dispatch-agent-task.ts). The agent may have started, and
 * Deft cannot take back what it did.
 */
async function handedToAgent(
  executor: Executor, given: ReadonlyArray<{ id: string; assignee_id: string | null }>,
): Promise<UndoRefused | null> {
  const ids = given.flatMap((task) => task.assignee_id ? [task.assignee_id] : []);
  if (ids.length === 0) return null;
  const [agent] = await executor.select({ id: users.id }).from(users)
    .where(and(inArray(users.id, ids), eq(users.is_agent, true), sql`${users.agent_employee_id} IS NOT NULL`)).limit(1);
  if (!agent) return null;
  return { ...conflict('Already handed to an agent.'), agent_id: agent.id, task_id: given.find((task) => task.assignee_id === agent.id)!.id };
}

/** The refusal in words for this reader: an agent of this workspace is named only to someone who can see it and open its task, while that task is there. */
export async function undoRefusalText(viewer: Viewer, refused: { message: string; agent_id?: string; task_id?: string }): Promise<string> {
  if (!refused.agent_id || !refused.task_id) return refused.message;
  const [agent] = await db.select({ name: users.name }).from(users)
    .innerJoin(agentEmployees, and(eq(agentEmployees.user_id, users.id), eq(agentEmployees.org_id, viewer.org_id)))
    .where(eq(users.id, refused.agent_id)).limit(1);
  const [task] = await db.select({ id: tasks.id }).from(tasks).innerJoin(projects, eq(projects.id, tasks.project_id))
    .where(and(eq(tasks.id, refused.task_id), eq(tasks.org_id, viewer.org_id), eq(tasks.is_deleted, false), eq(projects.is_deleted, false), visibleTaskCondition(viewer.id))).limit(1);
  const visible = await visiblePersonIds(await peopleViewer(viewer.org_id, viewer.id));
  const name = task && canSeePerson(visible, refused.agent_id) ? agent?.name?.trim() : null;
  return name ? `Already handed to ${name}.` : refused.message;
}

// ── The receipt ──

/** What was done, or that it was dismissed. Null in an answer when the action failed: its row says why. */
export type ActionReceipt = {
  /** Null when it ran without approval, or nobody was recorded. */
  approved_by_name: string | null;
  /** True only when nothing says that anyone approved it. */
  ran_without_approval: boolean;
  executed_at: string | null;
  undone_at: string | null;
  /** Null also for an undo from before its name was kept. */
  undone_by_name: string | null;
  can_undo: boolean;
  /** When the screen stops offering Undo. Null unless `can_undo`. */
  undo_until: string | null;
  /** The agent the task went to, which may have started on it: "an agent" to a reader who cannot see it or open the task. Null when none did. */
  handed_to_name: string | null;
  /** Of a proposal that a person dismissed: nothing was done. Null for one Deft withdrew itself. */
  dismissed_by_name: string | null;
  dismissed_at: string | null;
};

type Viewer = { id: string; org_id: string; role?: string };

/**
 * Who dismissed the rejected action `alias` and when, as one row or none:
 * their decision on it, or its signed receipt where that is all there is (a
 * suggested edit rejected in its document). The reason they gave stays out.
 */
export function dismissalSql(alias: string): SQL {
  const action = (name: string) => sql.raw(`${alias}.${name}`);
  return sql`(SELECT decided.user_id, decided.at FROM (
      SELECT reviewer.user_id, reviewer.decided_at AS at FROM agent_action_approvers reviewer
      WHERE reviewer.action_id = ${action('id')} AND reviewer.org_id = ${action('org_id')}
        AND reviewer.decision = 'rejected' AND reviewer.decided_at IS NOT NULL
      UNION ALL
      SELECT signed.approver_id, signed.signed_at FROM action_receipts signed
      WHERE signed.action_id = ${action('id')} AND signed.org_id = ${action('org_id')}
        AND signed.decision = 'rejected' AND signed.approver_id IS NOT NULL
    ) decided ORDER BY decided.at LIMIT 1)`;
}

/**
 * The receipt of each of these actions, for this reader, read from the stored
 * action by its id. The caller decides which actions the reader may see; an
 * action outside the reader's workspace is absent. So is one that failed: a
 * receipt says that something was done, or that somebody dismissed it.
 */
export async function agentActionReceipts(viewer: Viewer, actionIds: readonly string[]): Promise<Map<string, ActionReceipt>> {
  const ids = [...new Set(actionIds)];
  if (ids.length === 0) return new Map();
  const rows = await db.select({
    action: agentActions,
    employee: { slug: agentEmployees.slug, runtime_kind: agentEmployees.runtime_kind, is_byoa: agentEmployees.is_byoa },
    dismissed_by: sql<string | null>`dismissal.user_id`,
    dismissed_at: sql<Date | null>`dismissal.at`.mapWith(agentActions.executed_at),
  })
    .from(agentActions)
    .leftJoin(agentEmployees, and(eq(agentEmployees.id, agentActions.agent_employee_id), eq(agentEmployees.org_id, agentActions.org_id)))
    .leftJoin(sql`LATERAL ${dismissalSql('agent_actions')} dismissal`, eq(agentActions.approval_status, 'rejected'))
    // The error of a rejected action is the reason somebody gave, not a failure.
    .where(and(inArray(agentActions.id, ids), eq(agentActions.org_id, viewer.org_id), or(isNull(agentActions.error), eq(agentActions.approval_status, 'rejected'))));
  const actions = rows.map(({ action, ...row }) => ({ ...action, ...row }));

  const { approvers, approved } = await approversOf(viewer.org_id, actions);
  const undoers = await undoersOf(viewer.org_id, actions);
  const agents = await agentsHanded(viewer, actions);
  const nameOf = await namesFor(viewer, [...approvers.values(), ...undoers.values(), ...[...agents.values()].map(({ agent }) => agent),
    ...actions.flatMap(({ dismissed_by }) => dismissed_by ?? [])]);
  const now = Date.now();
  const undoable = new Set<string>();
  // Few: only what Defty did in the last five minutes is looked at.
  for (const action of actions) {
    const kind = undoKindOf(action.action);
    if (kind && undoIsOffered(action, now)
      && await canUndoAgentAction(viewer, { ...action, action: kind })
      && (await checkUndo(db, kind, action)).ok) undoable.add(action.id);
  }
  return new Map(actions.map((action): [string, ActionReceipt] => {
    const canUndo = undoable.has(action.id);
    const handed = agents.get(action.id);
    const agent = nameOf(handed?.agent);
    return [action.id, {
      approved_by_name: nameOf(approvers.get(action.id)),
      ran_without_approval: action.approval_status === 'approved' && action.executed_at !== null && !approved.has(action.id),
      // Some rejected actions carry the time they were closed there. A decision on something outside Deft
      // is run when its agent reports back, hours after the yes that its receipt names.
      executed_at: action.approval_status === 'rejected' ? null
        : (action.action === 'external_decision' && action.executed_at ? action.approved_at ?? action.executed_at : action.executed_at)?.toISOString() ?? null,
      undone_at: action.undone_at?.toISOString() ?? null,
      undone_by_name: nameOf(undoers.get(action.id)),
      can_undo: canUndo,
      undo_until: canUndo ? new Date(action.executed_at!.getTime() + UNDO_OFFER_MS).toISOString() : null,
      handed_to_name: handed && (!handed.open || agent === HIDDEN_PERSON_NAME) ? 'an agent' : agent,
      dismissed_by_name: nameOf(action.dismissed_by ?? undefined),
      dismissed_at: action.dismissed_at?.toISOString() ?? null,
    }];
  }));
}

/** Each row with its receipt, for a route about to answer. */
export async function withActionReceipts<T extends { id: string }>(
  viewer: Viewer, rows: readonly T[],
): Promise<Array<T & { receipt: ActionReceipt | null }>> {
  const receipts = await agentActionReceipts(viewer, rows.map((row) => row.id));
  return rows.map((row) => ({ ...row, receipt: receipts.get(row.id) ?? null }));
}

/**
 * Who approved each action: the person on the row, else on its signed receipt.
 * `approved` also holds an action signed as approved by nobody named, such as
 * a step of a plan from before its approver was kept.
 */
async function approversOf(
  orgId: string, actions: ReadonlyArray<{ id: string; approval_status: string | null; approved_by_user_id: string | null }>,
): Promise<{ approvers: Map<string, string>; approved: Set<string> }> {
  const settled = actions.filter((action) => action.approval_status === 'approved');
  const approvers = new Map(settled.flatMap((action) => action.approved_by_user_id ? [[action.id, action.approved_by_user_id] as const] : []));
  const approved = new Set(approvers.keys());
  const left = settled.filter((action) => !approvers.has(action.id)).map((action) => action.id);
  if (left.length === 0) return { approvers, approved };
  const signed = await db.select({ action_id: signedReceipts.action_id, approver_id: signedReceipts.approver_id }).from(signedReceipts)
    .where(and(inArray(signedReceipts.action_id, left), eq(signedReceipts.org_id, orgId), eq(signedReceipts.decision, 'approved')));
  for (const receipt of signed) {
    approved.add(receipt.action_id);
    if (receipt.approver_id) approvers.set(receipt.action_id, receipt.approver_id);
  }
  return { approvers, approved };
}

/** Who undid each action, from the audit entry written with the undo: the action itself keeps only when. */
async function undoersOf(
  orgId: string, actions: ReadonlyArray<{ id: string; undone_at: Date | null; result: unknown; before_state: unknown }>,
): Promise<Map<string, string>> {
  const undone = actions.filter((action) => action.undone_at !== null);
  const entities = [...new Set(undone.flatMap((action) =>
    [record(action.before_state).task_id, record(action.result).task_id, record(action.result).message_id].map(idIn)))]
    .filter((id): id is string => id !== null);
  if (entities.length === 0) return new Map();
  const actionId = sql<string>`${auditLog.metadata}->>'action_id'`;
  const entries = await db.select({ action_id: actionId, actor_id: auditLog.actor_id }).from(auditLog)
    .where(and(
      // By the thing that was undone, which is indexed.
      inArray(auditLog.entity_type, ['task', 'message']),
      inArray(auditLog.entity_id, entities),
      eq(auditLog.org_id, orgId),
      eq(auditLog.actor_type, 'user'),
      like(auditLog.action, 'undo\\_%'),
      inArray(actionId, undone.map((action) => action.id)),
    ));
  return new Map(entries.map((entry) => [entry.action_id, entry.actor_id]));
}

/**
 * The agent of this workspace that each action gave its task to, as the action
 * recorded it: who has the task today is somebody else's doing. `open`: the
 * task is still there and this reader can open it, so the agent may be named
 * to them.
 */
async function agentsHanded(viewer: Viewer, actions: ReadonlyArray<{
  id: string; action: string; result: unknown; before_state: unknown; after_state: unknown; executed_at: Date | null; approval_status: string | null;
}>): Promise<Map<string, { agent: string; open: boolean }>> {
  const given = actions.flatMap((action) => {
    const kind = undoKindOf(action.action);
    if (action.approval_status !== 'approved' || action.executed_at === null || (kind !== 'assign_task' && kind !== 'create_task')) return [];
    const after = record(action.after_state);
    const task = idIn(record(action.before_state).task_id) ?? idIn(record(action.result).task_id);
    // A task made with its parts can give one of them to an agent; the task itself comes first.
    const parts = kind === 'create_task' && Array.isArray(after.subtasks) ? after.subtasks.map(record) : [];
    return [{ task, agent: idIn(after.assignee_id) }, ...parts.map((part) => ({ task: idIn(part.id), agent: idIn(part.assignee_id) }))]
      .flatMap((one) => one.task && one.agent ? [{ id: action.id, task: one.task, agent: one.agent }] : []);
  });
  if (given.length === 0) return new Map();
  const open = new Set((await db.select({ id: tasks.id }).from(tasks).innerJoin(projects, eq(projects.id, tasks.project_id))
    .where(and(
      inArray(tasks.id, [...new Set(given.map((entry) => entry.task))]), eq(tasks.org_id, viewer.org_id),
      eq(tasks.is_deleted, false), eq(projects.is_deleted, false), visibleTaskCondition(viewer.id),
    ))).map((task) => task.id));
  const handed = given.map((entry) => [entry.id, { agent: entry.agent, open: open.has(entry.task) }] as const);
  const agents = new Set((await db.select({ id: users.id }).from(users)
    .innerJoin(agentEmployees, and(eq(agentEmployees.user_id, users.id), eq(agentEmployees.org_id, viewer.org_id)))
    .where(and(inArray(users.id, [...new Set(handed.map(([, { agent }]) => agent))]), eq(users.is_agent, true), sql`${users.agent_employee_id} IS NOT NULL`)))
    .map((row) => row.id));
  const first = new Map<string, { agent: string; open: boolean }>();
  for (const [id, given] of handed) if (agents.has(given.agent) && !first.has(id)) first.set(id, given);
  return first;
}

/** A person's name as this reader may read it. */
async function namesFor(viewer: Viewer, personIds: readonly string[]): Promise<(id: string | undefined) => string | null> {
  const ids = [...new Set(personIds)];
  if (ids.length === 0) return () => null;
  const visible = await visiblePersonIds(await peopleViewer(viewer.org_id, viewer.id));
  const people = await db.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, ids));
  const names = new Map(people.map((person) => [person.id, person.name?.trim()]));
  return (id) => id === undefined ? null : canSeePerson(visible, id) ? names.get(id) || 'Someone' : HIDDEN_PERSON_NAME;
}
