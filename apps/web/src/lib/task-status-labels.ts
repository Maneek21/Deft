export const STATUS_LABELS = {
  backlog: 'Backlog',
  todo: 'To Do',
  in_progress: 'In Progress',
  in_review: 'In Review',
  done: 'Done',
  cancelled: 'Cancelled',
} as const;

export type TaskStatus = keyof typeof STATUS_LABELS;

/** Whether a new task may start in this status: not in one that ends it. */
export function startsTask(status: string): boolean {
  return !['done', 'cancelled', 'won', 'lost'].includes(status);
}

export function statusLabel(s: string): string {
  return STATUS_LABELS[s as TaskStatus] ?? s;
}
