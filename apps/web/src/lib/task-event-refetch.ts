/**
 * Task events from the org room carry identifiers only (task id, project id,
 * names of changed fields). Lists never apply them as task data: they decide
 * whether the event can concern the current list and, if so, read the changed
 * tasks (lib/task-list-changes.ts) or the whole list through the
 * audience-checked list endpoint. Reloads are coalesced so a bulk change or a
 * burst of agent writes causes one request, not one per task.
 */

export type TaskEventPayload = {
  id?: unknown;
  task_id?: unknown;
  task_ids?: unknown;
  project_id?: unknown;
  changed_fields?: unknown;
};

export type TaskListScope = {
  /** Project the list shows, or null when the list is not a single project. */
  projectId: string | null;
  /** True when a task comes into the list by whose it is, whatever its project (My Tasks). */
  dependsOnTaskFields: boolean;
  /** Ids currently shown. */
  shownIds: ReadonlySet<string>;
  /** A shown task counts subtasks. One of those, of any project, is not in the list but changes the row of its parent. */
  countsSubtasks: boolean;
};

export function taskEventIds(payload: TaskEventPayload | null | undefined): string[] {
  if (!payload || typeof payload !== 'object') return [];
  const ids: string[] = [];
  if (typeof payload.id === 'string') ids.push(payload.id);
  if (typeof payload.task_id === 'string') ids.push(payload.task_id);
  if (Array.isArray(payload.task_ids)) {
    for (const value of payload.task_ids) if (typeof value === 'string') ids.push(value);
  }
  return ids;
}

/** Whether one of `fields` may have changed. An event that names no fields may have changed any. */
export function taskEventTouches(payload: TaskEventPayload | null | undefined, fields: readonly string[]): boolean {
  const changed = payload?.changed_fields;
  return !Array.isArray(changed) || changed.length === 0 || changed.some((field) => fields.includes(field));
}

function changedOnly(payload: TaskEventPayload | null | undefined, fields: readonly string[]): boolean {
  const changed = payload?.changed_fields;
  return Array.isArray(changed) && changed.length > 0 && changed.every((field) => fields.includes(field));
}

/** Only the comments changed. */
export function taskOnlyCommented(payload: TaskEventPayload | null | undefined): boolean {
  return changedOnly(payload, ['comments']);
}

/** Only the place on the board changed, or the comments, which no other screen shows. */
export function taskOnlyMoved(payload: TaskEventPayload | null | undefined): boolean {
  return changedOnly(payload, ['sort_order', 'comments']);
}

/** Whether a task event may change what the list shows. Unknown shapes answer true. */
export function taskEventConcernsList(payload: TaskEventPayload | null | undefined, scope: TaskListScope): boolean {
  // Only the open task shows comments.
  if (taskOnlyCommented(payload)) return false;
  const ids = taskEventIds(payload);
  if (ids.some((id) => scope.shownIds.has(id))) return true;
  if (scope.dependsOnTaskFields) {
    // The metadata says who may see a task: a subtask hidden or shown since counts otherwise in its parent.
    return taskEventTouches(payload, ['assignee_id', 'parent_task_id', 'metadata', ...(scope.countsSubtasks ? ['status'] : [])]);
  }
  if (scope.projectId === null) return false;
  const projectId = payload && typeof payload.project_id === 'string' ? payload.project_id : null;
  return projectId === null || projectId === scope.projectId;
}

/**
 * Whether the rows of the tasks an event names are not enough. Another parent changes the rows of both parents, and the
 * event names neither. The metadata and the assignee say who may see a task: one that this person may not see any more
 * does not lead to its parent, which still counts it, and a guest is not told of it in a change of many.
 */
export function taskEventNeedsWholeList(payload: TaskEventPayload, scope: TaskListScope): boolean {
  const ids = taskEventIds(payload);
  const fields: unknown[] = Array.isArray(payload.changed_fields) ? payload.changed_fields : [];
  if (ids.length === 0 || fields.includes('parent_task_id')) return true;
  if (!fields.includes('metadata') && !fields.includes('assignee_id')) return false;
  return Array.isArray(payload.task_ids) || (scope.countsSubtasks && ids.some((id) => !scope.shownIds.has(id)));
}

/**
 * Trailing-edge coalescer: `run` fires once, `delayMs` after the last
 * `schedule()` of a burst. A burst that never pauses still runs every
 * `maxWaitMs`, so a steady stream of events cannot postpone it for ever.
 */
export function createCoalescedRefetch(run: () => void, delayMs = 250, maxWaitMs = 2000) {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let burstStartedAt = 0;
  return {
    schedule() {
      const now = Date.now();
      if (timer !== null) clearTimeout(timer);
      else burstStartedAt = now;
      // Wait `delayMs` after this event, but never past the burst's deadline.
      const wait = Math.min(delayMs, Math.max(0, burstStartedAt + maxWaitMs - now));
      timer = setTimeout(() => {
        timer = null;
        run();
      }, wait);
    },
    cancel() {
      if (timer !== null) clearTimeout(timer);
      timer = null;
    },
  };
}
