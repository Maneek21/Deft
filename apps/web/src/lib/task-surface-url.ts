import type { Filters } from '../components/task-filters';
import { parseTaskSurfaceView } from './task-view-config';

type Search = Pick<URLSearchParams, 'get' | 'toString'>;

export function taskSurfaceHref(search: Search, patch: Record<string, string | null>, resolvedProjectId?: string | null) {
  const params = new URLSearchParams(search.toString());
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) params.delete(key);
    else params.set(key, value);
  }
  if (!params.has('project') && params.get('view') !== 'my' && resolvedProjectId
    && !Object.prototype.hasOwnProperty.call(patch, 'project')) params.set('project', resolvedProjectId);
  // Only the list across projects can be another person's.
  // The same for the way My Tasks is shown, which a project says in `view` itself.
  if (params.get('view') !== 'my') { params.delete('person'); params.delete('layout'); }
  return `/tasks${params.size ? `?${params}` : ''}`;
}

/** What shows the tasks another way and keeps whose they are: `view=my` stays, and `layout` says how. */
export function taskViewPatch(mine: boolean, view: string): Record<string, string | null> {
  return mine ? { layout: view === 'board' ? null : view } : { view };
}

export function taskProjectHref(search: Search, projectId: string) {
  return taskSurfaceHref(search, {
    project: projectId, view: parseTaskSurfaceView(search.get('view')),
    task: null, module_return: null, updates: null,
    ...(search.get('filterProject') !== projectId ? { filterProject: null } : {}),
  });
}

export function taskFiltersFromSearch(search: Search): Filters {
  const list = (key: string) => search.get(key)?.split(',').filter(Boolean) ?? [];
  const due = search.get('dueDate');
  return { assigneeIds: list('assignee'), priorities: list('priority'), status: list('status'), labels: list('labels'),
    dueDate: due === 'overdue' || due === 'today' || due === 'this_week' ? due : null,
    dateFrom: search.get('dateFrom'), dateTo: search.get('dateTo'), projectId: search.get('filterProject') };
}

export function isCurrentTaskRoute(requested: string, current: string) {
  return requested === current;
}

const ACTIVE = 'todo,in_progress,in_review';

/** The list behind a number on the Team card: that person's tasks, filtered to the ones it counts. The dates are the server's. */
export function personTasksHref(
  personId: string, count: 'active' | 'overdue' | 'due_this_week', days: { today: string; yesterday: string; week_end: string },
) {
  const params = new URLSearchParams({ view: 'my', person: personId, status: count === 'active' ? ACTIVE : `backlog,${ACTIVE}` });
  if (count === 'due_this_week') params.set('dateFrom', days.today);
  if (count !== 'active') params.set('dateTo', count === 'overdue' ? days.yesterday : days.week_end);
  return `/tasks?${params}`;
}
