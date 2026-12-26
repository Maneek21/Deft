/** A task another one waits for, as the task lists send it. `open`: it is not finished yet. */
export type TaskBlocker = { id: string; key: string; open: boolean };

type Waiting = { id: string; status: string; blockers?: TaskBlocker[] };

/** What a card says of the tasks its own one waits for. Finished work waits for nothing. */
export function blockedMark(task: Waiting): { is_blocked: boolean; blocked_by_label?: string } {
  const open = task.status === 'done' || task.status === 'cancelled' ? [] : (task.blockers ?? []).filter((blocker) => blocker.open);
  if (open.length === 0) return { is_blocked: false };
  return { is_blocked: true, blocked_by_label: open.length === 1 ? `Blocked by ${open[0]!.key}` : `Blocked by ${open.length} tasks` };
}

/** The tasks of a list that wait, or waited, for one of `ids`. */
export function tasksWaitingFor(tasks: readonly Waiting[], ids: readonly string[]): string[] {
  if (ids.length === 0) return [];
  const changed = new Set(ids);
  return tasks.filter((task) => task.blockers?.some((blocker) => changed.has(blocker.id))).map((task) => task.id);
}
