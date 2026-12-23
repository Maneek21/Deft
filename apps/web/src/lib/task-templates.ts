import { api } from '@/lib/api';
import { formatDueDate } from './due-date';
import { read, type Answer } from './settings-request';

export type TemplateSubtask = {
  title: string;
  /** HTML that carries text only, or plain text in an older template. */
  description?: string | null;
  status?: string;
  priority?: string;
  labels?: string[];
  estimation?: string | null;
  due_offset_days?: number | null;
};
export type TemplateTask = TemplateSubtask & { subtasks?: TemplateSubtask[] };
export type TaskTemplate = {
  id: string;
  name: string;
  slug?: string;
  source?: string;
  /** Null for a built-in template. */
  org_id?: string | null;
  description: string | null;
  tasks: TemplateTask[];
  updated_at?: string;
  can_manage?: boolean;
};

export const MAX_TEMPLATE_TASKS = 200;
export const WHO_SEES_TEMPLATES = 'Everyone in the workspace except guests can see this template.';

export const isBuiltIn = (template: Pick<TaskTemplate, 'org_id' | 'source'>) => template.source === 'bundled' || template.source === 'marketplace';
export const templateOrigin = (template: Pick<TaskTemplate, 'org_id' | 'source'>) => (isBuiltIn(template) ? 'Built-in' : 'Your workspace');

/** Subtasks count: each becomes a task of its own. */
export const countTasks = (tasks: ReadonlyArray<TemplateTask> | null | undefined) =>
  (tasks ?? []).reduce((sum, task) => sum + 1 + (task.subtasks?.length ?? 0), 0);
export const taskCount = (count: number) => `${count} task${count === 1 ? '' : 's'}`;

const DATE = /^\d{4}-\d{2}-\d{2}$/;
/** The day a task is due when the template starts on `start`; null without a date. */
export function dueOn(start: string, offset: number | null | undefined): string | null {
  if (typeof offset !== 'number' || !DATE.test(start)) return null;
  const time = Date.parse(start);
  return Number.isNaN(time) ? null : new Date(time + offset * 86_400_000).toISOString().slice(0, 10);
}

/** What applying does, in one line: "4 tasks, due Jan 4 to Jan 9, 2027". */
export function applySummary(tasks: ReadonlyArray<TemplateTask>, start: string): string {
  const days = tasks.flatMap((task) => [task, ...(task.subtasks ?? [])]).map((task) => dueOn(start, task.due_offset_days))
    .filter((day): day is string => day !== null).sort();
  const count = taskCount(countTasks(tasks));
  if (!days.length) return `${count}, none with a due date`;
  const [first, last] = [days[0]!, days[days.length - 1]!];
  if (first === last) return `${count}, due ${formatDueDate(first)}`;
  return `${count}, due ${formatDueDate(first)} to ${formatDueDate(last)}`;
}

export type Applied = { count: number; labels_not_added?: string[] };
export const applyTemplate = (projectId: string, body: { template_id: string; start_date: string }, key: string): Promise<Answer<Applied>> =>
  read<Applied>(api.post(`/api/projects/${projectId}/apply-template`, body, { headers: { 'Idempotency-Key': key } }));

/** What to say once a template is applied. */
export function appliedMessage(template: string, { count, labels_not_added: left = [] }: Applied, project?: string): string {
  return `${taskCount(count)} created from “${template}”${project ? ` in ${project}` : ''}.${left.length ? ` Labels left out: ${left.join(', ')}.` : ''}`;
}
