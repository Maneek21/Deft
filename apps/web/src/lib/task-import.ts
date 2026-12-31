/** What the server answers about a CSV of tasks (apps/api/src/lib/task-imports.ts), and the words for it. */
import type { TaskStatus } from './task-status-labels';

export type ImportField = 'key' | 'title' | 'description' | 'status' | 'priority' | 'assignee' | 'other_assignees'
  | 'start_date' | 'due_date' | 'estimate' | 'labels' | 'parent_key';
export type ImportPriority = 'p0' | 'p1' | 'p2' | 'p3';

export const IMPORT_FIELDS: ReadonlyArray<{ value: ImportField; label: string }> = [
  { value: 'title', label: 'Title' }, { value: 'description', label: 'Description' }, { value: 'status', label: 'Status' },
  { value: 'priority', label: 'Priority' }, { value: 'assignee', label: 'Assignee' }, { value: 'other_assignees', label: 'Other assignees' },
  { value: 'start_date', label: 'Start date' }, { value: 'due_date', label: 'Due date' }, { value: 'estimate', label: 'Estimate' },
  { value: 'labels', label: 'Labels' }, { value: 'key', label: 'Key' }, { value: 'parent_key', label: 'Parent key' },
];
/** Several columns can fill these together. */
const SHARED: ReadonlySet<ImportField> = new Set(['labels', 'other_assignees']);

export type ImportCheck = {
  own_export: boolean;
  columns: Array<{ name: string; field: ImportField | null; example: string }>;
  statuses: Array<{ value: string; count: number; to: TaskStatus | null }>;
  priorities: Array<{ value: string; count: number; to: ImportPriority; known: boolean }>;
  people: Array<{ value: string; count: number; to: string | null }>;
  members: Array<{ id: string; name: string }>;
  dates: { order: 'dmy' | 'mdy' | null; ask: string | null };
  missing: Array<'title' | 'statuses' | 'dates'>;
  counts: { rows: number; tasks: number; subtasks: number; assigned: number; existing: number; left_out: number; new_labels: number };
  preview: Array<{
    line: number; title: string; has_description: boolean; status: TaskStatus; priority: ImportPriority; assignee: string | null; other_assignees: string[];
    start_date: string | null; due_date: string | null; estimate: string | null; labels: string[]; parent: string | null;
  }>;
  existing: Array<{ line: number; title: string }>;
  problems: Array<{ line: number; title: string; messages: string[]; left_out: boolean }>;
  digest: string;
};

export type KeptTask = { key: string; title: string };

export type TaskImport = {
  id: string;
  project: { id: string; name: string; prefix: string };
  file_name: string;
  task_count: number;
  imported_at: string;
  undo_until: string;
  undone: { removed: number; kept: number; kept_tasks?: KeptTask[] } | null;
  /** Who imported it, when it was someone else. */
  importer?: string | null;
};

/** What was chosen for the file. A choice is kept while its value stays in the file. */
export type ImportChoices = {
  columns: Array<ImportField | null> | null;
  statuses: Record<string, TaskStatus>;
  priorities: Record<string, ImportPriority>;
  people: Record<string, string | null>;
  dateOrder: 'dmy' | 'mdy' | null;
  skipExisting: boolean;
};
export const NO_CHOICES: ImportChoices = { columns: null, statuses: {}, priorities: {}, people: {}, dateOrder: null, skipExisting: true };

export type ImportTarget = { project_id: string } | { new_project: { name: string; prefix: string } };

const list = <T>(chosen: Record<string, T>) => Object.entries(chosen).map(([value, to]) => ({ value, to }));

export function importOptions(target: ImportTarget, choices: ImportChoices) {
  return {
    ...target,
    ...(choices.columns ? { columns: choices.columns } : {}),
    statuses: list(choices.statuses), priorities: list(choices.priorities), people: list(choices.people),
    ...(choices.dateOrder ? { date_order: choices.dateOrder } : {}),
    skip_existing: choices.skipExisting,
  };
}

/** The columns with one changed: a field that only one column can have leaves the column it was on. */
export function withColumn(columns: ReadonlyArray<ImportField | null>, at: number, field: ImportField | null): Array<ImportField | null> {
  return columns.map((own, index) => (index === at ? field : field && own === field && !SHARED.has(field) ? null : own));
}

export const countOf = (count: number, one: string, many = `${one}s`) => `${count.toLocaleString('en-US')} ${count === 1 ? one : many}`;

/** What still has to be matched, in words, or null when the file can be checked. */
export function stillToMatch(check: ImportCheck, choices: ImportChoices): string | null {
  if (check.missing.includes('title')) return 'Choose the column that holds the title.';
  const open = check.statuses.filter(({ value, to }) => !(choices.statuses[value] ?? to)).length;
  if (open > 0) return `Choose a status for ${countOf(open, 'value')}.`;
  if (check.missing.includes('dates') && !choices.dateOrder) return 'Say how the dates are written.';
  return null;
}

/** "03/04/2026" read with the day first and with the month first, in words. */
export function bothReadings(example: string): Array<{ order: 'dmy' | 'mdy'; label: string }> {
  const [first = 1, second = 1, year = 2000] = example.split(/[^\d]+/).map(Number);
  const say = (day: number, month: number) => new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' })
    .format(new Date(Date.UTC(year < 100 ? 2000 + year : year, month - 1, day)));
  return [{ order: 'dmy', label: `${say(first, second)} (day first)` }, { order: 'mdy', label: `${say(second, first)} (month first)` }];
}

export function undoneText(undone: { removed: number; kept: number }): string {
  const kept = undone.kept === 0 ? '' : ` ${countOf(undone.kept, 'task')} changed since and ${undone.kept === 1 ? 'was' : 'were'} kept.`;
  return `Import undone. ${countOf(undone.removed, 'task')} deleted.${kept}`;
}
