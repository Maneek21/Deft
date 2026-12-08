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
 * The people `visible_user_ids` names, sorted, when it is absent or a list of
 * distinct strings: the only form this check compares. Null for any other
 * form (a string, an object, null, a list holding a non-string or a repeated
 * id), which the visibility rule's jsonb `?` may read differently.
 */
function namedViewers(value: unknown): string[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every((id) => typeof id === 'string')) return null;
  if (new Set(value).size !== value.length) return null;
  return [...value].sort();
}

function audienceOf(metadata: unknown) {
  const source = metadata && typeof metadata === 'object' && !Array.isArray(metadata)
    ? metadata as Record<string, unknown>
    : {};
  return {
    restricted: source.visibility === 'restricted',
    viewers: namedViewers(source.visible_user_ids),
  };
}

/**
 * True when going from metadata `before` to `after` may change who can see
 * the task: it becomes restricted or stops being so, or its named viewers
 * change (a named viewer also counts for a guest on an open task). Fails
 * closed: a `visible_user_ids` before or after in any form other than a list
 * of distinct strings counts as a change. The same list sent again (in any
 * order), or a change to other metadata, is no change.
 */
export function taskAudienceChanged(before: unknown, after: unknown): boolean {
  const from = audienceOf(before);
  const to = audienceOf(after);
  if (from.restricted !== to.restricted) return true;
  if (from.viewers === null || to.viewers === null) return true;
  // Compared element by element: joining the ids into one string would let
  // a single id that contains the separator pass for several people.
  const toViewers = to.viewers;
  return from.viewers.length !== toViewers.length || from.viewers.some((id, at) => id !== toViewers[at]);
}
