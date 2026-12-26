import type { Filters } from '../components/task-filters';
import type { TaskViewConfigV1 } from './task-view-config';
import { getUserTimezone } from './time';

/** What the task table and its CSV export ask the server for: the same filters and order for both. */
export function taskTableParams({ mine, personId = null, projectId, filters, layout }: {
  mine: boolean;
  /** Whose tasks `mine` lists, when they are not the reader's own. */
  personId?: string | null;
  projectId: string | null;
  filters: Filters;
  layout: Pick<TaskViewConfigV1, 'sort' | 'groupBy'>;
}): URLSearchParams {
  const params = new URLSearchParams();
  if (mine) params.set('mine', 'true');
  if (mine && personId) params.set('person', personId);
  if (projectId) params.set('project_id', projectId);
  if (filters.assigneeIds.length) params.set('assignee', filters.assigneeIds.join(','));
  if (filters.priorities.length) params.set('priority', filters.priorities.join(','));
  if (filters.status.length) params.set('status', filters.status.join(','));
  if (filters.labels.length) params.set('labels', filters.labels.join(','));
  if (filters.dueDate) params.set('due', filters.dueDate);
  if (filters.dateFrom) params.set('date_from', filters.dateFrom);
  if (filters.dateTo) params.set('date_to', filters.dateTo);
  if (layout.sort.length) {
    params.set('sort', layout.sort.slice(0, 3).map((sort) => `${sort.field}:${sort.direction}:${sort.nulls}`).join(','));
  }
  if (layout.groupBy) params.set('group', `${layout.groupBy.field}:${layout.groupBy.direction}`);
  // Overdue / Today / Next 7 days are the viewer's days.
  params.set('tz', getUserTimezone());
  return params;
}

/** The order of a table that stands under each project: its groups come first in it, as the server groups by project. */
export function sortInProjects({ sort, groupBy }: Pick<TaskViewConfigV1, 'sort' | 'groupBy'>): TaskViewConfigV1['sort'] {
  if (!groupBy || groupBy.field === 'project') return sort;
  return [{ ...groupBy, nulls: groupBy.direction === 'desc' ? 'first' : 'last' }, ...sort.filter((clause) => clause.field !== groupBy.field)];
}
