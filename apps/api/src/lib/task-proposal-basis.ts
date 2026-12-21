/**
 * An agent's proposed change to a task never overwrites a newer edit. When the
 * proposal is stored, the server records in the row's `before_state` (a column
 * callers never write) the task's values, at that moment, of the fields it
 * would change. When it is approved, the write compares them on the locked
 * row. If one was edited since, nothing is written: the proposal waits again,
 * now based on the task as it is, and the person is told what is different.
 * A proposal stored before this has no recorded values and is applied as is.
 */
import { createHash } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { tasks, users } from '@deft/db/schema';
import { db } from './db.js';

/** The key under `agent_actions.before_state` that holds the values. */
const BASIS_KEY = 'task_basis';
const FIELDS = ['title', 'description', 'status', 'priority', 'assignee_id', 'due_date'] as const;
type Field = (typeof FIELDS)[number];
type TaskValues = { title: string; description: string | null; status: string; priority: string; assignee_id: string | null; due_date: Date | null };
export type TaskBasis = Partial<Record<Field, string | null>>;

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);

/** A value as it is kept and compared; a description, which can be long, by its digest. */
function kept(field: Field, value: unknown): string | null {
  if (value === null || value === undefined || value === '') return null;
  if (field === 'description') return createHash('sha256').update(String(value)).digest('hex');
  if (field !== 'due_date') return String(value);
  const day = new Date(value as string | Date);
  return Number.isNaN(day.getTime()) ? null : day.toISOString();
}

const basisOf = (task: TaskValues, patch: Record<string, unknown>): TaskBasis =>
  Object.fromEntries(FIELDS.filter((field) => patch[field] !== undefined).map((field) => [field, kept(field, task[field])]));

/** What a stored `task_update` proposal keeps in `before_state`, ready to spread into the row. */
export async function taskBasisValues(
  reader: Pick<typeof db, 'select'>, action: string, params: Record<string, unknown>, orgId: string,
): Promise<{ before_state?: Record<string, TaskBasis> }> {
  if (action !== 'task_update' || typeof params.task_id !== 'string' || !isRecord(params.patch)) return {};
  const [task] = await reader.select({
    title: tasks.title, description: tasks.description, status: tasks.status, priority: tasks.priority,
    assignee_id: tasks.assignee_id, due_date: tasks.due_date,
  }).from(tasks).where(and(eq(tasks.id, params.task_id), eq(tasks.org_id, orgId))).limit(1);
  return task ? { before_state: { [BASIS_KEY]: basisOf(task, params.patch) } } : {};
}

/** The values a stored proposal was based on, or null. */
export function taskBasisIn(beforeState: unknown): TaskBasis | null {
  const basis = isRecord(beforeState) ? beforeState[BASIS_KEY] : null;
  return isRecord(basis) ? basis as TaskBasis : null;
}

/** The fields that were edited since and that this change would overwrite with something else. */
export function editedSince(basis: TaskBasis | null | undefined, task: TaskValues, patch: Record<string, unknown>): Field[] {
  if (!basis) return [];
  return FIELDS.filter((field) => {
    const now = kept(field, task[field]);
    return field in basis && patch[field] !== undefined && now !== basis[field] && now !== kept(field, patch[field]);
  });
}

type TaskEdited = { code: 'TASK_CHANGED'; message: string; before_state: Record<string, TaskBasis> };

/** The refusal for `fields`: what the person reads, and the values the proposal is based on from here on. */
export async function taskEditedRefusal(orgId: string, fields: Field[], task: TaskValues, patch: Record<string, unknown>): Promise<TaskEdited> {
  const words: string[] = [];
  for (const field of fields) {
    if (field === 'title') words.push(`the title is now “${task.title}”`);
    else if (field === 'description') words.push('the description is different');
    else if (field === 'status') words.push(`the status is now ${task.status === 'todo' ? 'to do' : task.status.replace('_', ' ')}`);
    else if (field === 'priority') words.push(`the priority is now ${task.priority.toUpperCase()}`);
    else if (field === 'due_date') {
      words.push(task.due_date
        ? `the due date is now ${task.due_date.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' })}`
        : 'there is no due date now');
    } else {
      const [person] = task.assignee_id
        ? await db.select({ name: users.name }).from(users).where(eq(users.id, task.assignee_id)).limit(1)
        : [];
      words.push(task.assignee_id ? `it is now assigned to ${person?.name ?? 'someone else'}` : 'nobody is assigned now');
    }
  }
  const list = words.length > 1 ? `${words.slice(0, -1).join(', ')} and ${words.at(-1)}` : words[0];
  return {
    code: 'TASK_CHANGED',
    message: `This task was edited after this was proposed: ${list}. Nothing was changed. Approve again to go ahead anyway.`,
    before_state: { [BASIS_KEY]: basisOf(task, patch) },
  };
}

/** The refusal in an executor's result, or null. */
export function taskEditedIn(structured: unknown): TaskEdited | null {
  return isRecord(structured) && structured.code === 'TASK_CHANGED' ? structured as TaskEdited : null;
}
