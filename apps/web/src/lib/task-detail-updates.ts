import { mayBeSaved, sendTaskChange } from './task-change';

/** `unsure`: it may be saved all the same. */
export class SubtaskNotSaved extends Error {
  constructor(message: string, readonly unsure: boolean) { super(message); }
}

export async function saveSubtaskStatus(
  request: () => Promise<Response>,
  wanted?: string,
): Promise<string | undefined> {
  const answer = await sendTaskChange(request);
  if (!answer.ok) {
    if (answer.unchanged && wanted) return wanted;
    if (answer.outdated) return undefined;
    throw new SubtaskNotSaved(answer.code === 'PROJECT_DELETED' ? answer.reason : `Subtask status was not saved. ${answer.reason}`, mayBeSaved(answer));
  }
  const saved: unknown = answer.data;
  if (!saved || typeof saved !== 'object' || !('status' in saved) || typeof saved.status !== 'string') {
    throw new Error('Subtask status could not be confirmed. Refresh before trying again.');
  }
  return saved.status;
}

export function additionalAssigneeSummary(
  action: string | undefined,
  oldValue: string | null,
  newValue: string | null,
  people: ReadonlyArray<{ id: string; name: string }>,
): string | null {
  if (action !== 'added_an_assignee' && action !== 'removed_an_assignee') return null;
  const added = action === 'added_an_assignee';
  const id = added ? newValue : oldValue;
  const name = people.find(person => person.id === id)?.name || 'someone else';
  return `${added ? 'added' : 'removed'} ${name} as an additional assignee`;
}

export function taskActivitySummary(action: string | undefined, field: string | null | undefined): string | null {
  // An agent's comment names the comment, and a task made from a template the template: by id.
  if (field && action !== 'commented' && action !== 'created') return null;
  if (action === 'parent_deleted') return 'deleted the task this was a subtask of';
  return action === 'created' ? 'created this task' : (action ?? 'updated this task').replaceAll('_', ' ');
}

export function hasUnsavedDescription(pending: string | undefined, saving: boolean): boolean {
  return pending !== undefined || saving;
}

export type TaskCommentIdentity = { taskId: string; sessionScope: string | null };
export function taskCommentIdentity(previous: TaskCommentIdentity | null, taskId: string, sessionScope: string | null): TaskCommentIdentity {
  return previous?.taskId === taskId && previous.sessionScope === sessionScope ? previous : { taskId, sessionScope };
}
export async function loadScopedTaskComments<T>(identity: TaskCommentIdentity, current: () => TaskCommentIdentity | null, request: () => Promise<Response>, commit: (rows: T[]) => void): Promise<'loaded' | 'stale' | 'error'> {
  try {
    if (current() !== identity) return 'stale';
    const response = await request();
    if (current() !== identity) return 'stale';
    if (!response.ok) return 'error';
    const rows: unknown = await response.json();
    if (current() !== identity) return 'stale';
    if (!Array.isArray(rows)) return 'error';
    commit(rows as T[]);
    return 'loaded';
  } catch { return current() === identity ? 'error' : 'stale'; }
}

export function taskCommentsNeedRefresh(previousIdentity: TaskCommentIdentity | null, previousTab: string | null, identity: TaskCommentIdentity, tab: string): boolean {
  return previousIdentity !== identity || (tab === 'comments' && previousTab !== 'comments');
}
