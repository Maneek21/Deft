export type TaskPermissionUser = {
  id: string;
};

export type TaskPermissionTask = {
  created_by: string;
  assignee_id: string | null;
};

export type OrgRole = 'owner' | 'admin' | 'member' | 'guest' | null | undefined;

export function canDeleteTask(
  user: TaskPermissionUser,
  task: TaskPermissionTask,
  orgRole: OrgRole,
): boolean {
  if (task.created_by === user.id) return true;
  if (task.assignee_id && task.assignee_id === user.id) return true;
  if (orgRole === 'owner' || orgRole === 'admin') return true;
  return false;
}

/**
 * Who may change who sees a task (its `visibility` and `visible_user_ids`,
 * lib/task-visibility.ts): its creator, its project's lead, or a workspace
 * owner or admin. Being named on a task, or assigned to it, lets a person see
 * it, not decide who else does.
 */
export function canChangeTaskAudience(
  user: TaskPermissionUser,
  task: { created_by: string | null },
  projectLeadId: string | null | undefined,
  orgRole: OrgRole,
): boolean {
  if (task.created_by === user.id) return true;
  if (projectLeadId && projectLeadId === user.id) return true;
  return orgRole === 'owner' || orgRole === 'admin';
}

/**
 * The people `visible_user_ids` names, as the visibility rule reads it (jsonb
 * `?`): the strings of an array, the keys of an object, or a single string.
 */
function namedViewers(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.filter((id): id is string => typeof id === 'string');
  if (value && typeof value === 'object') return Object.keys(value);
  return [];
}

function audienceOf(metadata: unknown) {
  const source = metadata && typeof metadata === 'object' && !Array.isArray(metadata)
    ? metadata as Record<string, unknown>
    : {};
  return {
    restricted: source.visibility === 'restricted',
    viewers: [...new Set(namedViewers(source.visible_user_ids))].sort(),
  };
}

/**
 * True when going from metadata `before` to `after` changes who may see the
 * task: it becomes restricted or stops being so, or its named viewers change
 * (a named viewer also counts for a guest on an open task). A value sent again
 * unchanged, or a change to other metadata, is no change.
 */
export function taskAudienceChanged(before: unknown, after: unknown): boolean {
  const from = audienceOf(before);
  const to = audienceOf(after);
  return from.restricted !== to.restricted || from.viewers.join('\n') !== to.viewers.join('\n');
}
